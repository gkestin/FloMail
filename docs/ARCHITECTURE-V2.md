# FloMail v2 architecture — one brain, two faces

> **Voice transport SUPERSEDED (2026-11-28):** the sections "Voice transport", "Events" (Firestore relay) and the diagram's ElevenLabs custom-LLM box describe v2. Voice now follows `docs/VOICE-V3.md`: the browser talks to the speech vendors directly and both modes use `POST /api/agent/turn`. Sessions, undo-send, jobs, iOS and auth below still apply.

Status: foundation (2026-11-07). Read `docs/UX-INTENT.md` alongside this; the UX contract wins over any implementation convenience.

## Why

v1 has two agents (ElevenLabs-hosted agent for voice, Claude-on-server for text), two prompts, and tool execution in the browser. Voice state lives inside ElevenLabs per session (hence the dual-session hot-swap). Inbox-level context and memory have nowhere to live, and nothing can run when the browser is closed (snooze wake, pending sends, new-mail alerts).

v2 moves the brain and the hands to the server. The browser (and the iOS shell) becomes **ears, mouth and screen**.

## Shape

```
                ┌──────────────────────────────────────────────────┐
  voice ──────► │ ElevenLabs Agent (STT/TTS/turn-taking)           │
  (ears/mouth)  │   custom LLM → POST /api/agent/llm (OpenAI-compat)│
                └───────────────┬──────────────────────────────────┘
                                │ messages[] + {uid, sessionId}
  text/PTT ───► POST /api/agent/turn (SSE)                          
                                ▼
                ┌──────────────────────────────────────────────────┐
                │ src/lib/agent/   ONE loop (Claude; OpenAI optional)│
                │   prompt.ts   — one prompt, mode section voice|text│
                │   loop.ts     — model call → tool exec → repeat    │
                │   tools/*.ts  — AgentTool registry (server-side)   │
                │   session.ts  — AgentSession in Firestore (admin)  │
                │   events.ts   — UIEvent fan-out (SSE + Firestore)  │
                └───────────────┬──────────────────────────────────┘
                                │ Gmail API (user's token, minted server-side)
                                ▼
  screen ◄───── Firestore users/{uid}/agentSessions/{id}/events (onSnapshot)
  (and the SSE stream for text turns)
```

### Modules (server)

- `src/lib/server/firebase-admin.ts` — admin SDK (ADC on Cloud Run; `FIREBASE_SERVICE_ACCOUNT_JSON` locally). **Never use the client Firebase SDK in API routes** (that is why v1 `snooze-server.ts` could not work: no auth context → rules deny).
- `src/lib/server/google-tokens.ts` — `getAccessTokenForUser(uid)`: refresh-token → access token, cached; marks `users/{uid}.gmailAuthStatus = 'reauth_required'` on `invalid_grant`.
- `src/lib/server/auth.ts` — `requireUser(req)` (Firebase ID token in `Authorization: Bearer`), `requireCronSecret(req)`, `requireCustomLlmSecret(req)`. **Every v2 route authenticates.** v1 AI routes did not.
- `src/lib/gmail.ts` — already server-safe (plain fetch + token). Use it from the server; do not duplicate.
- `src/lib/agent/types.ts` — `AgentTool`, `AgentContext`, `AgentSession`, `UIEvent`. The contract between the brain (Phase 2) and the intelligence tools (Phase 3).

### Sessions

`users/{uid}/agentSessions/{sessionId}`:
- text mode: `sessionId = thread:{threadId}` or `compose:{uuid}` — keeps v1's per-thread history ("fresh context wins").
- voice mode: `sessionId = voice:{uuid}` — one continuous conversation across threads with a **ledger** of actions ("earlier you archived X"), replacing the hot-swap.
- `focus` = `{ folder, threadId?, queue: threadId[], index }`. The client sets `queue` when it opens a thread from a list; Phase 3 may replace it with the priority queue. Navigation tools compute the target from `focus` and emit `navigate` — the client never guesses.
- `draft` is server-owned. The DraftCard renders from `draft` events; user edits are PATCHed back (debounced) so `send_email` sends what is on screen.
- `pendingSend` implements undo-send in **both** modes: `send_email` writes `{draftId, commitAt: now+5s}` and emits `send_pending`; the client commits after 5 s (`/api/agent/commit-send`, `sendBeacon` on unload) and the cron sweeper (`/api/cron/process`) commits anything overdue. `undo_send` cancels. Worst case an email stays a Gmail draft — never lost.
- `lastAction` enables `undo_last_action` for archive / star / snooze / move / batch. **Design change from v1:** agent-initiated snooze executes immediately and is undoable (5 s banner) instead of a confirmation card; send keeps the 5 s pending window. Both satisfy "undoable or confirmed".

### Events

Server → screen. Text turns get them over the SSE response; voice turns (ElevenLabs calls us, not the browser) get them through Firestore `events` subcollection with the client subscribed via `onSnapshot`. The same `UIEvent` union feeds both; the client reducer is shared. Every tool emits `tool_started` / `tool_finished` so the screen always shows what the agent is doing (receipts stay in the transcript).

### Voice transport

ElevenLabs Agents, **Custom LLM** mode: the agent's LLM is our `POST /api/agent/llm`, an OpenAI-chat-completions-compatible SSE endpoint. ElevenLabs sends the transcript `messages[]` each turn plus `elevenlabs_extra_body` (dynamic variables: `uid`, `sessionId`, `clientToken`). We run the full tool loop server-side and stream back only the **spoken** text. No ElevenLabs client tools remain except pure UI effects. Navigation/draft/action feedback reaches the screen via Firestore events. Switching email = patching `focus` + injecting a short context note; no session restart.

Alternative transport (same brain): OpenAI GPT-Live-1 client-delegation. Not built in Phase 2; keep the loop transport-agnostic.

### Background work

`/api/cron/process` (Cloud Scheduler, every minute, `x-cron-secret`): expired snoozes → unsnooze; overdue `pendingSend` → commit; Gmail `watch` renewal (daily). Jobs live in `src/lib/server/jobs/*.ts` and are registered in one list.

### iOS

Capacitor shell loading the deployed site (`server.url`), `UIBackgroundModes: [audio]`, `NSMicrophoneUsageDescription`, custom scheme `flomail://`. Google OAuth cannot run in a WebView → system browser (`@capacitor/browser`) → callback stores a one-time code in `authHandoffs/{code}` (admin-only, 2 min TTL) → redirects to `flomail://auth?code=…` → app exchanges at `/api/auth/exchange`. Web flow unchanged.

### Models

Use the existing constants (`claude-sonnet-5` default; `claude-haiku-4-5` for classification/brief where latency and cost matter). Do not invent model ids; bump centrally in `src/lib/agent/models.ts`.

### Speech (text/PTT mode)

OpenAI `whisper-1` shuts down 2027-02-26 and `tts-1` on 2027-01-06. Transcription → ElevenLabs Scribe (`/v1/speech-to-text`), fallback OpenAI `gpt-transcribe`. Read-aloud TTS → ElevenLabs (`eleven_flash_v2_5`), fallback browser voice. One voice setting shared by read-aloud and voice mode.

## Phasing and flags

- v2 brain ships behind a user setting `agentV2` (default on once merged and type-checked; v1 paths remain until Greg has run both). Voice mode v2 = `VoiceModeInterfaceV2` (slim); v1 component stays for fallback.
- Branch: `v2-overhaul`. Workstreams build in worktrees off the foundation commit and merge back.

## Non-goals (now)

Framework/UI rewrite; multi-provider mail; Google verification; CallKit; wake-word; GPT-Live transport.
