# Runbook — v2 brain (one server-side agent for text + voice)

Status: built on branch `v2/brain`, behind the user setting **Agent v2** (Settings → "Agent v2 (one brain, server-side) — beta", default off). With the toggle off every v1 path runs unchanged.

Code map: `src/lib/agent/*` (prompt, loop, session, events, tools, providers), `src/app/api/agent/*` (routes), `src/lib/server/jobs/pending-sends.ts` (cron backstop), `src/lib/agent-client.ts` + `src/hooks/useAgentTurn.ts` (browser), `src/components/VoiceModeInterfaceV2.tsx`.

## Environment variables to add

| Var | Where | Purpose |
|---|---|---|
| `ANTHROPIC_API_KEY` | server | already used by v1; the brain runs Claude (`claude-sonnet-5`, fallback `claude-sonnet-4-6`). |
| `PUBLIC_BASE_URL` | server | public https origin of the deployment, e.g. `https://flomail-n6a6ot4xyq-uc.a.run.app`. Used to build the Custom LLM URL `${PUBLIC_BASE_URL}/api/agent/llm`. Locally use an ngrok/cloudflared tunnel URL — ElevenLabs must reach it. |
| `ELEVENLABS_CUSTOM_LLM_SECRET` | server | random 32+ chars. Sent by ElevenLabs as header `x-flomail-llm-secret`; also the HMAC key for the per-session voice token. |
| `AGENT_V2` | server, optional | `1` makes `/api/voice/elevenlabs` always create the v2 (custom-LLM) agent. Not needed when the client passes `v2: true` (it does when the user setting is on). |
| `ELEVENLABS_AGENT_ID_V2` | server, optional | pin a pre-created v2 agent id instead of creating one per instance/voice (24 h cache). |
| `TAVILY_API_KEY` | server, optional | `web_search` / `browse_url` (already used by v1). Without it web_search returns a "not configured" tool error and browse_url falls back to a plain fetch. |
| `ELEVENLABS_API_KEY`, `GOOGLE_CLIENT_ID/SECRET`, `FIREBASE_SERVICE_ACCOUNT_JSON` (local) | server | as before (foundation). |

Firebase Admin needs `roles/datastore.user` on Cloud Run (foundation). The brain mints Gmail tokens from `users/{uid}.refreshToken`; if it is missing the routes answer `401 {error:'reauth_required'}`.

## ElevenLabs agent configuration (exact)

`POST /api/voice/elevenlabs` with `{ action:'get_agent', v2:true, sessionId:'voice:<uuid>', voiceId? }` (Firebase bearer token required) creates the agent via `buildAgentConfig({ v2 })` in `src/lib/voice-agent.ts`. If you create it by hand in the ElevenLabs dashboard instead (and pin it with `ELEVENLABS_AGENT_ID_V2`), it must match:

- **LLM**: `Custom LLM`. **Server URL**: `${PUBLIC_BASE_URL}/api/agent/llm`. **Model ID**: `flomail-brain` (any string; ignored). Both `/api/agent/llm` and `/api/agent/llm/chat/completions` are served, so it does not matter whether ElevenLabs appends the OpenAI path.
- **Request headers**: `x-flomail-llm-secret: <ELEVENLABS_CUSTOM_LLM_SECRET>` (API model: `conversation_config.agent.prompt.custom_llm.request_headers`). No API key / auth connection.
- **Tools**: none (no client tools, no system tools). The brain owns all tools.
- **System prompt**: a one-line stub (the brain builds the real prompt). It references the dynamic variables `{{uid}}`, `{{sessionId}}`, `{{tz}}` — they are always provided at session start.
- **Security / overrides** (`platform_settings.overrides`): `custom_llm_extra_body: true` (**required** — otherwise `elevenlabs_extra_body` never reaches us and every turn is rejected with 400), `conversation_config_override.agent.first_message: true`, `tts.voice_id/speed/stability: true`.
- **Turn-taking**: `speculative_turn: false` on purpose — a speculative LLM call would execute tools on a half-finished sentence.
- Client events: `audio, agent_response, agent_response_correction, user_transcript, tentative_user_transcript, interruption, conversation_initiation_metadata, ping, vad_score`.

The browser starts the session (`VoiceModeInterfaceV2.startSession`) with:

```ts
conversation.startSession({
  agentId, connectionType: 'webrtc',
  dynamicVariables: { uid, sessionId, tz },
  customLlmExtraBody: { uid, sessionId, tz, sessionToken },   // → body.elevenlabs_extra_body
  overrides: { agent: { firstMessage }, tts: { voiceId, speed, stability } },
});
```

`sessionToken` is minted by `/api/voice/elevenlabs` (HMAC of `uid + sessionId`, 12 h) and verified by `/api/agent/llm`, so a forged `uid` in extra body cannot run the brain as someone else. Fallback identity headers (`x-flomail-uid`, `x-flomail-session`, `x-flomail-tz`, `x-flomail-token`) are read if the extra body is absent; they can be filled from dynamic variables through `request_headers: { 'x-flomail-uid': { variable_name: 'uid' } }` if you ever disable the extra body.

Request contract `/api/agent/llm` (OpenAI chat-completions): we read **only the last `user` message** (the session already holds the history), run the full tool loop with a Firestore event sink, and stream back `data: {"choices":[{"delta":{"content":"…"}}]}` chunks then `data: [DONE]`. `tools` in the request are ignored. Non-streaming requests get a plain `chat.completion` JSON.

## Firestore

- `users/{uid}/agentSessions/{sessionId}` (+ `events/{autoId}` with `{event, at, seq}`) — rules from the foundation already allow the owner to read; only the server writes. No change needed.
- The cron sweeper runs a **collection-group** query `agentSessions where pendingSend.commitAt <= now`. Firestore needs a single-field index with collection-group scope on `pendingSend.commitAt` — the first run logs an error with a one-click link; or add it under Firestore → Indexes → Single field exemptions (collection `agentSessions`, field `pendingSend.commitAt`, collection group scope).
- Events older than 2 h are deleted lazily (at most once per 10 min per session) when new events are written.

## Testing v2 text mode

1. Deploy/run with the env above, sign in, open Settings → turn on **Agent v2**.
2. Open a thread and type: "summarize", "reply saying I'll be there at 3", "make it shorter", "send it" → the card collapses to *Sent • recipient* with a 5 s Undo; click Undo → the card comes back (the Gmail draft was never deleted). Let it run out → `drafts.send` commits; check Sent in Gmail.
3. "archive this" → marker + 5 s Undo banner, the app advances to the next thread (same as v1's archive flow). "snooze until tomorrow" executes immediately (no confirmation card any more), marker shows the resolved time; Undo brings it back.
4. "next" / "previous" / "go to inbox" navigate through FloMailApp's handlers. "what did you do?" lists the ledger.
5. Close the tab inside the 5 s window → `pagehide` beacons `/api/agent/commit-send` with the ID token in the body; if even that is lost, `/api/cron/process` (once the cron workstream registers `runPendingSendsJob`) commits it within a minute.
6. Direct API check: `curl -H "Authorization: Bearer <firebase id token>" -d '{"sessionId":"thread:<id>","mode":"text","text":"summarize","tz":"America/New_York"}' $PUBLIC_BASE_URL/api/agent/turn` streams `data:` lines ending with `{"type":"turn_done"}`.

## Testing v2 voice mode

1. Env + ElevenLabs config above; `PUBLIC_BASE_URL` must be reachable by ElevenLabs (tunnel locally).
2. Toggle Agent v2 on, open a thread, tap the voice icon. Expected: greeting ("Next up, you have a message from X about … Want me to read it?"), status dot, transcript. Say "read it" → `get_email_content` receipt shows in the transcript and the text is read verbatim (quotes/signatures stripped).
3. "reply saying thanks, I'll review it tomorrow" → draft card docks (≤50 % height), the agent reads it back and asks "Send it, or change something?". Say "send it" → "Sent — say undo within five seconds…" + undo banner; "undo" cancels.
4. "archive it" → marker + undo banner, the app auto-advances, a "Now viewing: …" divider appears and the agent gets the context note for its next turn. "next" → the brain navigates from the queue and introduces the next email in the same turn.
5. Pause ends the ElevenLabs session (no billing); Resume starts a new one on the same brain session (history intact). Keyboard: when connected the typed text goes through ElevenLabs (`sendUserMessage`) so the reply is spoken; when paused/disconnected it goes to `/api/agent/turn` (mode `voice`) and the reply shows with a read-aloud control.
6. Curl the LLM endpoint directly to debug: `curl -H "x-flomail-llm-secret: $SECRET" -d '{"messages":[{"role":"user","content":"what did you do?"}],"stream":true,"elevenlabs_extra_body":{"uid":"<uid>","sessionId":"voice:test","tz":"UTC","sessionToken":"<from /api/voice/elevenlabs>"}}' $PUBLIC_BASE_URL/api/agent/llm`.

Pure-logic checks (no network): `node scripts/test-brain.mjs` (reply-all computation, forward quoting, snooze preset table in the user's timezone incl. DST, history cap, prompt sections, SSRF guard).

## After the first live run (2026-11-27)

- **drafts.send**: Gmail's endpoint is `POST users/me/drafts/send` with body `{ id }`; `/drafts/{id}/send` does not exist and 404s. `src/lib/gmail.ts draftsSendRequest` is the single source of the URL/body (used by `sendGmailDraft`, `/api/gmail/send`, `/api/gmail/send-draft`, the mail driver). In `send-commit.ts` a 404 is never "sent": `verifySentSince` looks for a message from the user newer than the arming time in the thread (or in Sent for a new email); if none, the pending send is abandoned, the draft restored, an `error` event emitted and a `pendingContext` note makes the agent tell the user on the next turn.
- **One owner for navigation (the server)**: archive / snooze / move / batch remove the thread ids from `focus.queue` (`tools/focus.ts removeFromQueue`); if the open thread was among them the focus advances to the thread that followed and `focus` + `navigate` events open it (inbox when the list is empty). Voice: the loop rebuilds the prompt around the new thread and the tool result says "Now viewing Y … introduce it and offer to read it". Text: the turn ends and the screen opens the next thread's chat. The client (`FloMailApp.handleAgentAction`) only trims lists and caches; `VoiceModeInterfaceV2` PATCHes focus only for user-initiated navigation (server-driven `navigate` events are echo-suppressed by thread id). The prompt no longer asks "Next one?" — the next email is already open.
- **Wordless turns**: ElevenLabs sometimes delivers "..." for a full sentence. `/api/agent/llm` and `/api/agent/turn` answer "Sorry, I didn't catch that — say it again?" without running the loop or writing history (`isMeaningfulUtterance`); the client drops such user transcripts. The v2 agent uses `turn_eagerness: 'normal'` (eager + custom-LLM latency cut users off). Tentative transcripts: the SDK routes `tentative_user_transcript` to `onDebug` (verified in `@elevenlabs/client` BaseConversation; typed via `@elevenlabs/types`).
- **Latency**: prompt caching (`buildSystemPromptParts` → stable block with `cache_control`, last tool cached; the dynamic suffix carries date, thread, ledger, notes), parallel session/token/focus-thread loads, voice default model Haiku 4.5 (`VOICE_DEFAULT_MODEL_ID`, Settings → Voice agent model, sent as `customLlmExtraBody.modelId`, validated by `resolveModel`), the "lead with 2–4 words before any tool" rule, 1,500-char per-message cap in the thread context, Cloud Run `--min-instances 1 --cpu-boost`.
- **Diagnostics**: every failure in the LLM route, the turn route and `runTurn` is written to `users/{uid}/diagnostics/errors` (ring buffer of 50: at, where, message, stack, sessionId, turnText) and emitted as an `error` event; the voice agent still speaks an apology before `[DONE]`. `GET /api/agent/diagnostics` + Settings → Agent activity (`AgentDiagnostics.tsx`, "Copy diagnostics").
- **Drafts inside threads**: messages carrying Gmail's `DRAFT` label are rendered as `[DRAFT — not sent]` in the thread context and never count as replies; the prompt tells the agent to believe the user when they say something did not happen, check the ledger / pending send / thread, and never insist.

## Known limitations

- Claude only. A GPT model in the model picker runs the default Claude model and the UI shows one notice per session ("GPT support coming"). The provider seam is `src/lib/agent/providers/`.
- Voice transcript text comes from ElevenLabs' `agent_response`; interrupted answers show the full brain text, not the truncated one.
- `pendingSend` timing is server time; a client with a skewed clock shows a slightly off countdown (commit is still correct).
- Incognito (voice): the brain still needs history within a turn, so incognito only stops history persistence between turns; the ledger/draft are still saved.
- Undo vs. the turn that armed it: `pendingSend` and `lastAction` are written through to Firestore the moment they change (armSend, recordAction, confirm_batch, cancel, undo) and the end-of-turn save never touches those two fields, so an Undo tap at T+1 s is honoured even while the voice turn is still running. Commit and `undo_send` are transactional against each other (`committing` claim): a spoken "undo" that lands after the claim is told the email already went out. The voice client also holds its own commit ~3 s whenever the user starts talking inside the window so a spoken "undo" wins the race.
- The rest of the session document (history, draft, focus, pendingContext, ledger) is saved at the end of each turn with the live document reconciled in (`draft`/`focus` only if this turn did not set them; `pendingContext` = others' notes minus the ones shown this turn, plus this request's notes; ledger union). A turn and a PATCH that both change the *same* field still race last-writer-wins. A persist failure is reported as an `error` event, never swallowed; the write-through fields are unaffected.
- Attachments: only metadata (name, type, size) and references into the saved Gmail draft are stored in the session; the bytes live in the Gmail draft and are re-fetched when the MIME is rebuilt. An attachment added in the DraftCard is uploaded when the user hits Send or Save (the debounced PATCH keeps only its metadata), so an agent `update_draft` in between rebuilds the Gmail draft without it until then; the final send always carries what is on screen.
- A commit that fails transiently is retried by the sweeper (up to 5 attempts, 15 s apart; undo still works meanwhile); only then is the draft put back with an error. If the client's own commit call comes back 'none' (handled elsewhere), it reads the live session: no draft = sent, same draft = cancelled, unreadable = "check Sent in Gmail" — it never shows "Sent" without evidence.
- Text mode keeps v1's per-thread chat persistence (`threadChats`) for the visible transcript; the brain's own history lives in `agentSessions`. They are not deduplicated.
- Batch actions / inbox brief / waiting-on events are consumed by the reducer but no tools emit them yet (Phase 3).
- `/api/agent/llm` is `nodejs` runtime; Cloud Run must allow the request to stay open for the whole tool loop (max 8 model steps).
