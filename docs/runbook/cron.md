# Runbook — background jobs (`/api/cron/process`)

FloMail v2 runs its background work (expired-snooze wake, overdue pending sends,
Gmail watch renewal) from one endpoint that Cloud Scheduler calls every minute.
Code: `src/app/api/cron/process/route.ts` → `runAllJobs()` in
`src/lib/server/jobs/index.ts`. Each job lives in `src/lib/server/jobs/<name>.ts`.

Everything below is for the `flomail25` project, Cloud Run service `flomail`
in `us-central1`. Adjust if those change.

```bash
PROJECT=flomail25
REGION=us-central1
SERVICE=flomail
```

## 0. What the endpoint does

- `POST /api/cron/process` (GET also works for manual checks)
- Auth: header `x-cron-secret: $CRON_SECRET`. Missing/wrong secret → 401. If
  `CRON_SECRET` is unset on the server every call is rejected (fail closed).
- Runs every job in `JOBS` concurrently, isolating failures:

```json
{
  "ok": true,
  "ranAt": "2026-11-07T15:04:00.000Z",
  "durationMs": 812,
  "jobs": {
    "expired-snoozes": { "scanned": 2, "unsnoozed": 2, "failed": 0, "exhausted": 0,
                         "usersReauthRequired": 0, "usersTokenError": 0, "skippedBadPath": 0, "errors": [] },
    "pending-sends":   { "scanned": 1, "sent": 1, "alreadyGone": 0, "retrying": 0, "failed": 0, "skipped": 0, "errors": [] }
  }
}
```

`maxDuration = 60` s. Jobs page their work (expired snoozes: 200 records per
run) so the next minute picks up the remainder.

### expired-snoozes job

Query `collectionGroup('snoozedEmails') where snoozeUntil <= now limit 200`,
group by user, mint one Gmail token per user (`getAccessTokenForUser`), then per
thread: Gmail label change (remove `FloMail/Snoozed`, add `INBOX` +
`FloMail/Unsnoozed`) → delete `users/{uid}/snoozedEmails/{threadId}` → write
`users/{uid}/recentlyUnsnoozed/{threadId}` (drives the orange "Unsnoozed" badge).

- A user whose refresh token is gone (`ReauthRequiredError`) is skipped; their
  records stay due and are retried once they sign in again (the app shows the
  reconnect banner because `users/{uid}.gmailAuthStatus = 'reauth_required'`).
- A Gmail failure leaves the record and bumps `attempts` / `lastError` on it.
  After 5 failed attempts in a row the record is **dead-lettered**: the job
  pushes its `snoozeUntil` one day out, resets `attempts` to 0 and sets
  `deadLetter: true` / `deadLetterCount` / `deadLetteredAt` (counted as
  `exhausted` in that run's result). This is done by moving the due time rather
  than filtering on `attempts`, because `where('snoozeUntil','<=',now)` plus a
  second range on `attempts` would need a composite collection-group index; a
  deferred record simply leaves the 200-row due window instead of occupying it
  forever. The thread stays in the Snoozed folder with the (truthful) new wake
  time and is retried once a day; the user can unsnooze it by hand at any time.
  Delete the record or set `snoozeUntil` back to make the job retry sooner.
- The browser keeps a 5-minute fallback check (`FloMailApp.tsx`), idempotent
  against the server's work.

## 1. Generate `CRON_SECRET`

```bash
openssl rand -hex 32
```

Put it in `.env.local` as `CRON_SECRET=...`. `deploy.sh` passes it through to
Cloud Run (as it does `ELEVENLABS_CUSTOM_LLM_SECRET`, `PUBSUB_VERIFICATION_TOKEN`,
`PUBLIC_BASE_URL`, `GCP_PROJECT`, `GMAIL_PUBSUB_TOPIC`; all optional, missing ones
print a warning). Avoid commas in any of these values: `gcloud run deploy
--set-env-vars` splits on commas.

To rotate: change the value, redeploy, then update the Scheduler job's header
(step 4, `update` instead of `create`).

## 2. Firestore access for the server (firebase-admin)

On Cloud Run `firebase-admin` uses **Application Default Credentials**: the
service account the revision runs as. It needs Firestore access.

```bash
# Which service account does the service run as?
SA=$(gcloud run services describe $SERVICE --region $REGION --project $PROJECT \
  --format='value(spec.template.spec.serviceAccountName)')
# Empty means the default compute SA:
[ -z "$SA" ] && SA="$(gcloud projects describe $PROJECT --format='value(projectNumber)')-compute@developer.gserviceaccount.com"
echo "$SA"

gcloud projects add-iam-policy-binding $PROJECT \
  --member="serviceAccount:$SA" \
  --role="roles/datastore.user"
```

`roles/datastore.user` covers Firestore reads/writes (it is the Firestore
role despite the name). The token-minting code also reads
`users/{uid}.refreshToken`, so nothing else is needed for the snooze job.
(`requireUser` → `verifyIdToken` needs no extra role; if you ever use
`createCustomToken` add `roles/iam.serviceAccountTokenCreator` on the SA itself.)

## 3. Firestore rules and indexes

The snooze job runs a **collection-group** query on `snoozedEmails`, which
needs a single-field index with `COLLECTION_GROUP` scope on `snoozeUntil`. That
is declared in `firestore.indexes.json` (as a `fieldOverrides` entry — a
single-field exemption, not a composite index) and wired through `firebase.json`.

```bash
npm i -g firebase-tools          # once
firebase login
firebase use $PROJECT
firebase deploy --only firestore:rules,firestore:indexes
```

Without the Firebase CLI, the same index via the REST API:

```bash
curl -sS -X PATCH \
  -H "Authorization: Bearer $(gcloud auth print-access-token)" \
  -H "Content-Type: application/json" \
  "https://firestore.googleapis.com/v1/projects/$PROJECT/databases/(default)/collectionGroups/snoozedEmails/fields/snoozeUntil?updateMask.fieldPaths=indexConfig" \
  -d '{"indexConfig":{"indexes":[
        {"order":"ASCENDING","queryScope":"COLLECTION"},
        {"order":"DESCENDING","queryScope":"COLLECTION"},
        {"arrayConfig":"CONTAINS","queryScope":"COLLECTION"},
        {"order":"ASCENDING","queryScope":"COLLECTION_GROUP"}]}}'
```

(`gcloud firestore indexes fields update` cannot set `COLLECTION_GROUP` scope,
and `gcloud firestore indexes composite create` is for multi-field indexes.)
The three `COLLECTION`-scope entries keep the automatic single-field behaviour
for the per-user queries the client already runs (`orderBy('snoozeUntil')`,
`where('snoozeUntil', '<=', now)`).

If the job runs before the index exists, the run's `jobs["expired-snoozes"].error`
is a `FAILED_PRECONDITION` message containing a console URL that creates exactly
the missing index — opening that link is a valid shortcut. Index builds take a
few minutes; the job keeps failing (harmlessly) until then.

The **pending-sends** job (undo-send backstop, `src/lib/server/jobs/pending-sends.ts`)
runs the same kind of collection-group query on `agentSessions` ordered by
`pendingSend.commitAt`. `firestore.indexes.json` carries a second `fieldOverrides`
entry for `agentSessions` / `pendingSend.commitAt` with `COLLECTION_GROUP`
ASCENDING scope; the `firebase deploy --only firestore:indexes` above creates
both. For the REST route, repeat the `curl` with
`collectionGroups/agentSessions/fields/pendingSend.commitAt`. Until the index
exists `jobs["pending-sends"].error` reports the same `FAILED_PRECONDITION`
(with its own console link); the client-side 5 s commit still sends the mail.

Commit semantics (`src/lib/agent/send-commit.ts`): a commit first *claims* the
pending send in a Firestore transaction (`pendingSend.committing = true`), then
calls `drafts.send`. `undo_send` runs its own transaction and refuses once the
claim exists, so a late "undo" can never race a send that already left. A
transient failure (network, 429, token mint) keeps the record — undo still
works — bumps `pendingSend.attempts`, sets `lastError`, releases the claim and
moves `commitAt` 15 s out; the next run retries, up to 5 attempts, after which
the send is abandoned: `pendingSend` is deleted, the draft is put back on
screen and the user gets an `error` event ("still saved as a draft"). The run
result shows these as `retrying` / `failed`. A claim older than 2 min is
treated as abandoned (process died mid-send) and may be re-claimed; `drafts.send`
on an already-sent draft returns 404, which counts as sent.

Rules: `firestore.rules` is unchanged by the cron work — the admin SDK bypasses
rules, and the client's own writes to `snoozedEmails` / `recentlyUnsnoozed`
are already allowed for the owner.

## 4. Cloud Scheduler job (every minute)

```bash
URL=$(gcloud run services describe $SERVICE --region $REGION --project $PROJECT --format='value(status.url)')
source .env.local   # for CRON_SECRET

gcloud services enable cloudscheduler.googleapis.com --project $PROJECT

gcloud scheduler jobs create http flomail-cron-process \
  --project $PROJECT --location $REGION \
  --schedule="* * * * *" \
  --time-zone="Etc/UTC" \
  --uri="$URL/api/cron/process" \
  --http-method=POST \
  --headers="x-cron-secret=$CRON_SECRET,Content-Type=application/json" \
  --message-body='{}' \
  --attempt-deadline=60s \
  --description="FloMail background jobs: snooze wake, pending sends, watch renewal"
```

The service is `--allow-unauthenticated`, so the shared secret is the only
guard; keep it out of logs. (If the service is ever made private, add
`--oidc-service-account-email` to the Scheduler job and keep the header.)

Later changes:

```bash
gcloud scheduler jobs update http flomail-cron-process --project $PROJECT --location $REGION \
  --headers="x-cron-secret=$NEW_SECRET,Content-Type=application/json"
gcloud scheduler jobs pause  flomail-cron-process --project $PROJECT --location $REGION
gcloud scheduler jobs resume flomail-cron-process --project $PROJECT --location $REGION
gcloud scheduler jobs run    flomail-cron-process --project $PROJECT --location $REGION   # fire once now
```

## 5. Verify

```bash
# Expect 401
curl -sS -i -X POST "$URL/api/cron/process" | head -1

# Expect 200 + JSON summary
curl -sS -X POST "$URL/api/cron/process" -H "x-cron-secret: $CRON_SECRET" | jq .

# Logs (each job logs with a [cron:<name>] prefix)
gcloud logging read 'resource.type="cloud_run_revision" AND resource.labels.service_name="'$SERVICE'" AND textPayload:"[cron:"' \
  --project $PROJECT --limit 50 --format='value(timestamp,textPayload)'

# Scheduler run history
gcloud scheduler jobs describe flomail-cron-process --project $PROJECT --location $REGION
```

End-to-end: snooze an email for "30 min" in the app (or write a
`users/{uid}/snoozedEmails/{threadId}` doc with `snoozeUntil` in the past), close
the tab, wait a minute, and check Gmail: the thread is back in the inbox with
the `FloMail/Unsnoozed` label; in Firestore the record is gone and
`users/{uid}/recentlyUnsnoozed/{threadId}` exists.

## 6. Local development

`firebase-admin` needs a credential locally:

1. Firebase console → Project settings → Service accounts → *Generate new
   private key* (or `gcloud iam service-accounts keys create key.json
   --iam-account=$SA`). Keep it out of git (`*.json` keys are not ignored by
   default — store it outside the repo).
2. Either `FIREBASE_SERVICE_ACCOUNT_JSON='{"type":"service_account",...}'` (the
   file's contents as one line) in `.env.local`, or
   `GOOGLE_APPLICATION_CREDENTIALS=/path/to/key.json`.
3. `CRON_SECRET=dev-secret` in `.env.local`, then:

```bash
npm run dev
curl -sS -X POST http://localhost:3000/api/cron/process -H "x-cron-secret: dev-secret" | jq .
```

`gcloud auth application-default login` also works as ADC for local runs if
your user has Firestore access on the project.

## 7. Adding a job

1. `src/lib/server/jobs/<name>.ts` exporting
   `run<Name>Job(ctx: JobContext): Promise<Record<string, unknown>>`.
   Use `ctx.now` (not `Date.now()`) for "is it due" comparisons and `ctx.log`
   for output. Page work with a `limit`; stay well under 60 s.
2. Register it in `JOBS` in `src/lib/server/jobs/index.ts`.
3. Jobs must be idempotent: Scheduler can double-fire and the client may do the
   same work in parallel.
