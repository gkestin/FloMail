# Runbook — inbox intelligence (v2)

Modules under `src/lib/intelligence/` (server-only) give the agent and the screen inbox-level understanding: the **brief** (needs you / FYI / noise), **waiting-on**, **batch** preview → confirm → undo, **style profile** learned from sent mail, **contact memory**, and **new-mail awareness** via Gmail push. See `docs/ARCHITECTURE-V2.md` and `docs/UX-INTENT.md` for the contract.

## Environment variables

| Variable | Used by | Notes |
|---|---|---|
| `ANTHROPIC_API_KEY` | brief classification (Haiku), style profile (Sonnet) | already required by v1 |
| `GCP_PROJECT` | `src/lib/server/gmail-watch.ts` | project that owns the Pub/Sub topic (falls back to `GOOGLE_CLOUD_PROJECT`, then `NEXT_PUBLIC_FIREBASE_PROJECT_ID`) |
| `GMAIL_PUBSUB_TOPIC` | gmail-watch | topic **name** (not full path); default `gmail-push` |
| `PUBSUB_VERIFICATION_TOKEN` | `POST /api/gmail/push?token=…` | random secret; the push subscription URL must carry it |
| `FIREBASE_SERVICE_ACCOUNT_JSON` / ADC | all Firestore writes | see `firebase-admin.ts` |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | token minting for background work | already required |

Models: `claude-haiku-4-5` for thread classification, `claude-sonnet-5` for the style profile (`src/lib/intelligence/llm.ts`; re-point to `src/lib/agent/models.ts` once merged).

## Gmail push setup (one time per project)

```bash
PROJECT=flomail25            # your GCP project id
TOPIC=gmail-push
RUN_URL=https://<cloud-run-url>
TOKEN=$(openssl rand -hex 24) # becomes PUBSUB_VERIFICATION_TOKEN

gcloud config set project $PROJECT
gcloud services enable pubsub.googleapis.com gmail.googleapis.com

# 1. Topic
gcloud pubsub topics create $TOPIC

# 2. Gmail must be allowed to publish to it
gcloud pubsub topics add-iam-policy-binding $TOPIC \
  --member="serviceAccount:gmail-api-push@system.gserviceaccount.com" \
  --role="roles/pubsub.publisher"

# 3. Push subscription → our endpoint (token in the query string)
gcloud pubsub subscriptions create ${TOPIC}-push \
  --topic=$TOPIC \
  --push-endpoint="${RUN_URL}/api/gmail/push?token=${TOKEN}" \
  --ack-deadline=30 \
  --message-retention-duration=1h \
  --expiration-period=never

# 4. Cloud Run env
gcloud run services update flomail --region us-central1 \
  --update-env-vars GCP_PROJECT=$PROJECT,GMAIL_PUBSUB_TOPIC=$TOPIC,PUBSUB_VERIFICATION_TOKEN=$TOKEN
```

The OAuth client must request `https://www.googleapis.com/auth/gmail.modify` (or `gmail.readonly` at minimum) — `users.watch` needs it; the existing scopes already cover this.

### Registering a watch

- Client: `POST /api/gmail/watch` with the Firebase ID token (do this once after sign-in; idempotent). It stores `users/{uid}.gmailWatch = { historyId, expiration, topic, registeredAt }`.
- Server: `registerWatch(uid)` from `src/lib/server/gmail-watch.ts`.
- Watches expire after ≤ 7 days. `runWatchRenewalJob()` in `src/lib/server/jobs/watch-renewal.ts` re-registers any expiring within 2 days — **register it in the `/api/cron/process` job list** (safe to run every tick; it is a single Firestore range query when nothing is due).

### What a push does (`handlePushNotification`)

1. Finds the user by `users.email == emailAddress`.
2. `history.list` from the stored `historyId` (`historyTypes=messageAdded`, `labelId=INBOX`). A 404 means the stored id is too old: we resync to the notified id (gap lost, nothing breaks).
3. For new INBOX messages not from the user: writes `users/{uid}/events/{messageId}` `{ type:'new_mail', threadId, messageId, from, fromEmail, subject, snippet, at }` (doc id = message id → idempotent across duplicate pushes).
4. Invalidates the brief cache; appends "New mail from X about …" to `pendingContext` of any voice session (`users/{uid}/agentSessions`, `mode == 'voice'`) updated in the last 10 minutes.
5. Advances the stored `historyId`. The route always returns 204 so Pub/Sub never retries forever; failures are logged under `[gmail/push]`.

Local testing without Pub/Sub:

```bash
DATA=$(printf '{"emailAddress":"you@gmail.com","historyId":"123456"}' | base64)
curl -X POST "http://localhost:3000/api/gmail/push?token=$PUBSUB_VERIFICATION_TOKEN" \
  -H 'Content-Type: application/json' -d "{\"message\":{\"data\":\"$DATA\"}}"
```

## Firestore

Collections written by this layer (all admin-SDK; rules already deny client writes):

| Path | Purpose |
|---|---|
| `users/{uid}/inboxBrief/current` | cached brief + per-thread classification memo (`generatedAt`, `newestThreadId`, `threadIds`, `brief`, `classifications`) |
| `users/{uid}/batches/{batchId}` | batch preview / result, `expiresAt` = +10 min, `status` pending/executed/cancelled |
| `users/{uid}/settings/styleProfile` | learned style profile incl. `promptText` |
| `users/{uid}/contacts/{emailLower}` | contact memory (notes, relationship, interaction stats) |
| `users/{uid}/events/{messageId}` | new-mail events for the client toast |
| `users/{uid}.gmailWatch` | watch state |
| `users/{uid}/snoozedEmails/{threadId}` | batch snooze writes the same record the client uses |

Indexes:

- `users` where `email == …` — single-field (automatic).
- `users` where `gmailWatch.expiration < …` — single-field on a nested field (automatic).
- `users/{uid}/events` where `at > …` order by `at` — single-field (automatic).
- `users/{uid}/agentSessions` where `updatedAt > …` — single-field (automatic); the `mode` filter is applied in code to avoid a composite index.
- `users/{uid}/batches` order by `createdAt` — single-field; status filtered in code.
- `users/{uid}/contacts` order by `updatedAt` — single-field.

No composite indexes are required. If you later add `where('mode','==','voice')` to the sessions query, create `(mode ASC, updatedAt ASC)` on `agentSessions`.

Rules: `firestore.rules` already exposes `inboxBrief`, `contacts` and `events` read-only to the owner. `batches` is server-only (not readable by the client; the API returns what the UI needs).

## Brief: how it works and what it costs

`buildInboxBrief({ uid, accessToken, userEmail, maxThreads = 60, force })`:

1. `threads.list` INBOX (newest first). If the cache is < 10 min old and the newest thread id is unchanged → return cached (1 Gmail call, 1 Firestore read).
2. `threads.get?format=metadata` for each id, 5 in parallel every 200 ms (≈ 250 quota units/s, under the per-user limit). Headers requested: From/To/Cc/Subject/Date/Reply-To/List-Unsubscribe/List-Unsubscribe-Post/List-Id/Precedence/Auto-Submitted.
3. Heuristics (`heuristics.ts`): newsletters/promotions/social → noise; you sent the latest → FYI; automated sender with a routine subject → FYI. These never hit the model.
4. The rest go to Claude Haiku, 20 threads per call, calls in parallel, forced tool `classify_threads`. Failures fall back to the heuristic guess.
5. Classifications are memoised per thread by last message id, so a refresh only sends genuinely new threads.
6. Waiting-on is computed from `in:sent newer_than:14d` (≤ 40 threads) unless `includeWaitingOn: false`.

Typical cold brief on a 60-thread inbox: ~3 s of paced Gmail calls + one or two Haiku calls (~2 s). Warm: < 300 ms.

## Learn my style

- UI: Settings → Drafting Preferences → **Learn my style** (`StyleProfileSettings`). Shows tone / sign-off / sample count and an editable prompt block (≤ 900 chars) saved with `POST /api/intelligence/style`.
- API: `POST /api/intelligence/style/learn { sampleSize? }` (10–80, default 40). Needs ≥ 3 usable sent messages (422 otherwise).
- Agent: `learn_my_style` tool.
- The brain should inject `getStylePromptText(uid)` (or `getStyleProfile(uid)?.promptText`) into the drafting section of the system prompt. Hand edits set `promptTextEdited: true`; re-learning overwrites them.

## API summary

| Route | Auth | Body / query |
|---|---|---|
| `GET /api/intelligence/brief?refresh=1` | user | → `{ brief, spoken }` |
| `GET /api/intelligence/waiting-on?days=14` | user | → `{ items, spoken }` |
| `GET /api/intelligence/style` · `POST { promptText }` | user | → `{ profile }` |
| `POST /api/intelligence/style/learn { sampleSize? }` | user | → `{ profile }` |
| `GET /api/intelligence/contacts[?email=&history=1]` · `POST { email, note, name?, relationship? }` | user | → `{ contacts }` / `{ contact, history? }` |
| `POST /api/intelligence/batch/preview { action, filter, snoozeOption?, customDate? }` | user | → `{ batchId, action, filterLabel, items, skipped, expiresAt }` |
| `POST /api/intelligence/batch/confirm { batchId, selectedThreadIds? }` | user | → `{ count, threadIds, skipped, failed, label, undoData?, undoUntil? }` |
| `POST /api/intelligence/batch/undo { undoData }` or `{ batchId }` | user | → `{ count, failed, label }` |
| `POST /api/gmail/watch` | user | registers the push watch |
| `POST /api/gmail/push?token=` | Pub/Sub token | Pub/Sub envelope; always 204 |

## Limitations

- **Classification is per thread, metadata only** (headers + Gmail snippet). Long threads whose latest snippet hides the ask can be mis-ranked; the model never sees bodies. Reasons are one line and may be generic for terse snippets.
- **Brief cache invalidation is coarse**: newest-thread-id + 10 min, plus explicit invalidation after batches and pushes. Archiving from the list without the batch path leaves the brief stale until the next refresh (the card's refresh button forces one).
- **Waiting-on** only looks at the last 14 days of sent mail (≤ 40 threads) and cannot tell "no reply expected" from "no reply yet"; mass mail (> 8 recipients), notes-to-self, newsletters and automated recipients are excluded.
- **Unsubscribe batches** act only on RFC 8058 one-click (`List-Unsubscribe-Post`) senders; HTTP-GET and `mailto:` variants are listed as skipped. Unsubscribe is not undoable.
- **Batch snooze** writes the same Firestore record the client uses; undo removes the snooze label and the record without adding the "Unsnoozed" marker.
- **Gmail push** needs the Cloud Run URL to be reachable by Pub/Sub and the watch to be registered per user (client call after sign-in); `history.list` gaps > ~1 week resync silently. Pushes for users whose refresh token is revoked are dropped until they reconnect. Everything is at-least-once; event docs are keyed by message id to stay idempotent.
- **Style profile** samples the user's own text after stripping quotes/signatures with `stripQuotedAndSignature`; HTML-only sent mail is converted to text first, so formatting habits (bullets, bold) are not captured.
- **Contact memory** is passive only when the brain calls `touchContactFromThread(uid, thread, userEmail)` on thread open; the v1 client does not call it.
- Quota: a cold brief ≈ 600 quota units; style learning ≈ 60 × `messages.get` (full format). Both are paced; nothing here runs on a timer except watch renewal.
