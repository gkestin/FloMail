# FloMail v2 — bring-up runbook (do these in order)

Branch `v2-overhaul` contains the whole v2 build: forced speech-stack swap, authenticated API routes, server-side snooze wake, Capacitor iOS shell with system-browser OAuth, the single server-side agent brain (text + voice), and the inbox-intelligence layer. Everything type-checks and builds; **nothing has been run against live Gmail / Firestore / ElevenLabs yet**. This file is the ordered checklist for the first live run. Each step links to the detailed runbook.

## Fast path: one script

Steps 1–7 below (push, APIs, IAM, rules + indexes, deploy, Cloud Scheduler, verify) are automated in `./scripts/v2-bringup.sh`; add `--with-push` to also set up Gmail Pub/Sub (step 8). It needs `gcloud` installed and will open the Google / Firebase login flows if they are not signed in. The secrets in step 5 are already in `.env.local`.

## 0. On your Mac (5 min)

```bash
cd ~/Dropbox/Mac/Documents/FloMail25
git checkout v2-overhaul
npm install            # new deps: firebase-admin, @capacitor/*, server-only
npx tsc --noEmit       # should be clean
npm run dev
```

Everything v1 keeps working with the **Agent v2** toggle off (settings → "Agent v2"). The voice/TTS settings are merged into one "Voice" section; your old settings migrate automatically on first load.

## 1. Required now: deprecated OpenAI speech models (deadline Jan 6 / Feb 26, 2027)

Read-aloud and push-to-talk now use ElevenLabs (Scribe v2 for transcription, `eleven_flash_v2_5` for TTS) with OpenAI `gpt-transcribe` as the transcription fallback. Nothing to configure beyond `ELEVENLABS_API_KEY`, which you already have. Details and curl tests: `docs/runbook/speech-and-auth.md`.

## 2. Required now: server access to Firestore (firebase-admin)

The server now uses the Firebase Admin SDK (snooze wake, pending sends, agent sessions, native OAuth handoff).

- Cloud Run: grant the service's service account `roles/datastore.user` (one `gcloud` command in `docs/runbook/cron.md` §2).
- Local dev: put a service-account key JSON in `FIREBASE_SERVICE_ACCOUNT_JSON` in `.env.local` (`docs/runbook/cron.md` §6).
- Deploy the updated rules and indexes: `firebase deploy --only firestore:rules,firestore:indexes` (`docs/runbook/cron.md` §3). The rules add `agentSessions`, `inboxBrief`, `contacts`, `events`, `authHandoffs`.

## 3. Required now: API routes are authenticated

Every paid or mail-touching route now requires a Firebase ID token; the client sends it automatically via `authedFetch`. If you have any external scripts hitting `/api/*`, they need a token (`docs/runbook/speech-and-auth.md` §"Route authentication").

## 4. Server-side snooze wake + pending sends (10 min)

```bash
openssl rand -hex 32   # → CRON_SECRET in .env.local
```

Create the Cloud Scheduler job that POSTs `/api/cron/process` every minute with header `x-cron-secret` (`docs/runbook/cron.md` §4). After this, snoozes wake on time with the app closed and undo-send windows commit even if you close the tab.

## 5. New env vars (add to `.env.local`; `deploy.sh` passes them through)

| Var | Needed for | Where |
|---|---|---|
| `CRON_SECRET` | step 4 | cron.md |
| `DEEPGRAM_API_KEY` | voice v3: Flux speech-to-text, Aura text-to-speech; also push-to-talk transcription and read-aloud fallback (optional) | brain.md |
| `ELEVENLABS_API_KEY` | voice v3: text-to-speech with exact captions, Scribe speech-to-text fallback (optional; already used for read-aloud) | brain.md |
| `PUBLIC_BASE_URL` | callbacks that need the public URL (Gmail push) | cron.md |
| `GCP_PROJECT`, `GMAIL_PUBSUB_TOPIC`, `PUBSUB_VERIFICATION_TOKEN` | new-mail push (optional) | intelligence.md |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | local dev only | cron.md |

Then `./deploy.sh`.

## 6. Turn on the v2 brain (text mode first)

Settings → **Agent v2** → on. Text/push-to-talk chat now runs through `/api/agent/turn` (one server-side Claude loop, tools executed on the server, 5 s undo for send **and** for archive/snooze/star). Test list in `docs/runbook/brain.md` §"Testing". Try: "summarize", "reply saying I'll be there", "send it", "undo", "archive", "next", "what's in my inbox?", "archive all the newsletters" (batch preview → confirm → undo).

## 7. Voice mode (voice v3 — the browser owns the audio, the server owns the brain)

Design and measurements: `docs/VOICE-V3.md`. Server reference: `docs/runbook/brain.md`. Nothing has to be configured at a vendor: no ElevenLabs agent, no custom-LLM callback, no `ELEVENLABS_CUSTOM_LLM_SECRET`, no `AGENT_V2` — delete them from `.env.local` and from the Cloud Run service if they are still there.

- **Keys**: put `DEEPGRAM_API_KEY` and/or `ELEVENLABS_API_KEY` in `.env.local` and run `./deploy.sh` (it passes both through and says what each one enables). With both, speech-to-text is Deepgram Flux (ElevenLabs Scribe as fallback) and text-to-speech is ElevenLabs (Deepgram Aura as fallback); with neither, voice mode runs on the browser's built-in speech. The browser never sees the keys: `POST /api/voice/token` mints a 2-minute Deepgram token or ElevenLabs single-use tokens for each connection.
- **Token check**: `curl -H "Authorization: Bearer <firebase id token>" -d '{"sessionId":"voice:test","want":["stt","tts"]}' $URL/api/voice/token` → `stt` / `tts` grants plus `available`; a vendor that refused shows up in `notes` (e.g. out of credits) and the next provider is granted instead.
- **Prefetch**: the app calls `POST /api/agent/prefetch` when a voice session opens and after every navigation; it prepares the one-line intro of the next three emails so "archive it" is answered at once ("Archived — … From Bob: …"). Intros live in `users/{uid}/threadIntros`.
- **Who may use voice** (optional): `VOICE_ALLOWED_EMAILS="you@example.com,other@example.com"` in `.env.local` restricts speech-token minting to those accounts (403 for everyone else); without it any signed-in user can, at most 20 tokens a minute / 300 an hour each.
- **Sending by voice is gated in code**: the agent can only arm a send in a turn where you said so yourself ("send it", "yes, send it") or answered its literal question ("Send it to Sarah?" → "yes"). Text inside an email can never trigger a send, a forward or any other action.
- **Instant commands** (Settings): "archive it", "skip", "undo", "read it", "send it", "snooze until tomorrow"… run without a model call. Turn the setting off if a command is ever taken too literally; everything then goes through the model.
- **Voice agent model** (Settings → Voice): default **Claude Haiku 5.5** (thinking off — measured 2026-11-28 on your key: median 366 ms to first output, 10/10 prompt-cache hits, never narrated its reasoning; Haiku 4.5 579 ms, Sonnet 5.5 495 ms); also Haiku 4.5 and Sonnet 5.5. To decide the default on your key: `ANTHROPIC_API_KEY=… node scripts/voice/model-bakeoff.mjs` (real prompt and tools; prints time to first text / first tool, cache hits, and flags a model that speaks its reasoning) — then change the one line `VOICE_DEFAULT_MODEL_ID` in `src/lib/agent/models.ts`. Vendor probes: `scripts/voice/probe-*.mjs` (`scripts/voice/README.md`).
- **Agent activity** (Settings): last sessions with their ledger, the last 50 errors, and now the last 50 **turn timings** — path (reflex / model / canned / guard), server load and first-token time, tool time, token counts and the prompt-cache hit ratio, with the browser's own numbers (end of speech → request → first audio) next to them. "Copy diagnostics" puts the JSON on the clipboard — paste it when reporting a slow or wrong turn.
- **Deploy the Firestore rules** (`firestore.rules`): two new server-written, owner-readable places — `agentSessions/{id}/log` and `threadIntros`.
- Cloud Run keeps **`--min-instances 1 --cpu-boost`** (~$7/month idle): a cold start is still the single largest latency hit. `cloudbuild.yaml` also sets **`--session-affinity`**: turns of one voice session are ordered by a lock inside the server process, so a user's requests should land on the same instance (if they do not, the session's `rev` counter still keeps both turns).

### 7a. Focus screen and tools (Nov 28 build)

Design: `docs/VOICE-UX.md` (the focus screen) and `docs/VOICE-TOOLS.md` (search, web, tools). Nothing new to configure; what the bring-up does differently:

- **Tool-set gate:** before deploying the app, `./scripts/v2-bringup.sh` runs the bake-off (old vs consolidated tool set on 187 recorded phrasings; prints its cost estimate first, ≈ $0.80, ≈ 2 min) and deploys voice with the new set only if it scores at least as well with zero wrong mail actions; otherwise it deploys the old set and says why. Re-run without it: `--skip-bakeoff`. Force the old set any time: `FLOMAIL_TOOLSET_VOICE=v1 ./deploy.sh`. Text chat stays on the old set. Details: `scripts/voice/README.md`.
- **Firestore indexes:** new collection-group indexes (pending unsubscribes, follow-up reminders) are deployed before the app; the script waits until they are READY. The existing every-minute cron also commits pending unsubscribes and checks follow-up reminders — no new Scheduler job.
- **Web search** uses Tavily `fast` (the key you have). Optional: put `EXA_API_KEY` in `.env.local` and it is used first (faster and more accurate in Nov 2026 benchmarks).
- **To try:** "find the email from Maya about the lab" → "open the second one" → "back"; "what's new since this morning?"; "will it rain tomorrow?" → "open the first one"; "file this under …"; "remind me if he doesn't reply by Thursday"; "unsubscribe" (10 s to undo); while an email is being read, "who's Dana?" (it answers beside the text and resumes).
- **To check soon:** Google's reported rule that from 2027-02-01 AI agents must reach Gmail through Workspace MCP servers or the Workspace CLI (Workspace AI Tools Addendum, modified 2026-11-24 — not yet confirmed by us). Mail access for the agent goes through one `MailBackend` seam, so a switch is local.

### 7b. Rendering merged into voice (Nov 29 build)

One mail pipeline (`src/lib/mail/*`, docs/RENDERING.md) for the thread view, the voice stage, the read and the summaries. Nothing to configure. After this deploy:

- **Summaries rebuild once:** `INTRO_VERSION` is 3, so the first brief re-summarizes the queue from the new reader text (a few fast-model calls; older summaries could quote stylesheet text or miss their passage).
- **To try in voice:** an Uber or Amazon receipt (no CSS or URLs heard or shown; "Arriving Tuesday" kept; the order table shown as a table, its header lit while "A table, …" is heard), a newsletter (buttons as "Label ↗" chips), an invitation (the card; the subject without "@ time"), "Original ›" under any email.
- **Tests:** `node scripts/test-render.mjs`, `scripts/render/*.mjs`, and the tour in `node scripts/voice/e2e-focus.mjs` (`VOICE_E2E_ONLY=v2-tour`).

## 8. Inbox intelligence (optional pieces)

- The **Brief** card (needs you / FYI / noise, waiting-on) appears at the top of the inbox automatically; "Start triage" walks the priority queue.
- **Learn my style**: Settings → Drafting Preferences → "Learn my style from sent mail" (reads ~40 sent messages once; editable profile).
- **New-mail push** (optional): create the Pub/Sub topic + push subscription (`docs/runbook/intelligence.md` §"Gmail push setup"); the app registers the watch on sign-in.

## 9. iPhone in your pocket (Capacitor shell)

Needs Xcode and an Apple Developer account ($99/yr for TestFlight). `npx cap sync ios && npx cap open ios`, sign, run on device, then TestFlight internal (`docs/runbook/ios.md`). Background audio keeps the mic alive with the screen locked; Google sign-in opens in Safari and hands back via `flomail://`. Nothing new to configure in Google Cloud.

## 10. Weekly re-login

Google issues 7-day refresh tokens while the OAuth app is in Testing status. v2 keeps you signed in and shows a one-tap **"Gmail session expired — tap to reconnect"** banner instead of logging you out; the server marks the account when it notices first. Removing the limit means Google verification + CASA (see the strategic review).

## Known gaps / what to watch on first live run

- Firestore transactions (undo-send claim), Gmail attachment round-trip through drafts, and sent-verification after a drafts.send 404 (`verifySentSince`) are implemented from the API docs, not exercised live.
- Voice v3 server side is verified by `node scripts/test-brain.mjs` (the real loop against a scripted model and in-memory Firestore) but not live: the token mints, the intro model call, prompt-cache hit rates with the 1-hour prefix, and the 5.5 models inside a tool loop need a run on real keys (start with the bake-off and Settings → Agent activity).
- Gmail `drafts.send` is `POST /drafts/send { id }`; the earlier `/drafts/{id}/send` call 404'd for every draft (so v1 undo-send and the first v2 run never actually sent). A 404 is now verified against the thread/Sent before anything says "Sent".
- Eight ElevenLabs voice ids were carried over from v1 unverified (`src/lib/voices.ts`).
- Snoozes that fail to wake 5× are pushed +24 h and flagged `deadLetter` (visible in Firestore) rather than retried every minute.
- The brain is Claude-only; choosing a GPT model shows a notice and uses Claude.
- Lint: 118 pre-existing v1 errors remain (none in new code); `npm run lint` is not a gate yet.
