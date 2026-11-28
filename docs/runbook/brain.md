# Runbook — the brain (one server-side agent for text + voice)

One agent loop on the server (`src/lib/agent/loop.ts`) runs every turn, typed or spoken. The browser sends the user's words to `POST /api/agent/turn` and applies the `UIEvent`s that stream back (SSE). Voice v3 (design: `docs/VOICE-V3.md`) keeps that brain and moves speech into the browser: the client captures audio, talks to the speech vendors with short-lived tokens from `POST /api/voice/token`, and speaks what the stream tells it to.

Code map: `src/lib/agent/*` — `loop.ts` (turn paths), `memory.ts` (receipts, segment, compaction), `request.ts` (prompt-cache layout), `prompt.ts` (stable system prompt, thread block, state block), `reflex.ts`, `intros.ts` + `intro-text.ts`, `session.ts`, `session-log.ts`, `tools/*`, `providers/*`, `models.ts`, `diagnostics.ts`. Routes: `src/app/api/agent/*`, `src/app/api/voice/token`. Speech vendors: `src/lib/server/voice-grants.ts`. Wire contract shared with the client: `src/lib/voice/contract.ts`.

## Environment variables

| Var | Purpose |
|---|---|
| `ANTHROPIC_API_KEY` | the brain (required). |
| `DEEPGRAM_API_KEY` | optional. Voice: Flux speech-to-text and Aura text-to-speech (2-minute JWTs minted per connection). Text mode: push-to-talk transcription (first choice) and read-aloud (fallback). |
| `ELEVENLABS_API_KEY` | optional. Voice: text-to-speech with exact caption timing (first choice) and Scribe speech-to-text (fallback), via single-use tokens. Text mode: read-aloud (first choice), transcription (fallback). |
| `OPENAI_API_KEY` | last-resort push-to-talk transcription. |
| `TAVILY_API_KEY` | optional: `web_search` / `browse_url`. |
| `VOICE_ALLOWED_EMAILS` | optional allowlist for `POST /api/voice/token` (comma-separated accounts; unset = any signed-in user; everyone else gets 403). `deploy.sh` passes it through. |
| `CRON_SECRET`, `PUBLIC_BASE_URL`, Gmail push vars | unchanged, see `cron.md` / `intelligence.md`. |

With neither speech key, voice mode still works on the browser's built-in speech (Web Speech API). `deploy.sh` passes both keys through and warns when one is missing. **No longer used:** `ELEVENLABS_CUSTOM_LLM_SECRET`, `AGENT_V2`, `ELEVENLABS_AGENT_ID_V2` (the ElevenLabs Agents transport is gone; `/api/agent/llm*`, `/api/voice/elevenlabs` and `lib/agent/voice-token.ts` are deleted at integration).

Firebase Admin needs `roles/datastore.user` on Cloud Run. The brain mints Gmail tokens from `users/{uid}.refreshToken`; if it is missing the routes answer `401 {error:'reauth_required'}`.

## Routes

### `POST /api/agent/turn` (SSE)

```
{ sessionId, mode: 'text' | 'voice', tz, modelId?, focus?, draft?,
  text?: string,                     // the final utterance exactly as displayed
  event?: 'open' | 'focus_changed',  // voice, no words: session opened / user navigated by hand
  voice?: { interrupted?: { spokenText }, client?: ClientTurnMetrics, reflex?: boolean, turnId?: string } }
```

Exactly one of `text` / `event`. Events arrive in the order things happen; every turn ends with `turn_metrics` then `turn_done`, and `turn_done` is sent **after** the session is saved (the next turn can rely on this one). A turn takes one of four paths (`turn_metrics.path`):

| Path | When | Events |
|---|---|---|
| `model` | anything that needs judgement | `assistant_text{final:false}`* → `assistant_text{final:true}` (the full text of that model step — do not speak it twice) → for each tool: `tool_started` → the tool's own events (`action`, `focus`, `navigate`, `draft`, `speak`, …) → `tool_finished` → more model text, or — when the tool finished the turn itself — one `speak{kind:'canned'}` |
| `reflex` | voice, an exact short command (below), unless `voice.reflex === false` | `tool_started` → tool events → `tool_finished` → `speak{canned}` (→ `speak{intro}` when the next email's intro was not cached) |
| `canned` | `event` turns | `speak{kind:'intro', ref:{threadId}}` or `speak{canned}`; nothing at all when there is nothing new to say |
| `guard` | wordless transcript ("...") | voice: `speak{canned}` "Sorry, I didn't catch that — say it again?"; text: the same as `assistant_text`. No tool, nothing stored. |

**One execution per turn id** (`turn-runs.ts`): `voice.turnId` (or a top-level `turnId`, any mode; no id = not idempotent) is claimed in `session.recentTurns` (last five, transaction at turn start). A re-sent request with a known id never runs tools or the model again: while the turn is still running it joins it and receives the same events; when it is done the recorded events are replayed (kept in memory for 3 minutes, ≤ 200 events / 64 KB, text deltas dropped); on an instance that never saw the turn it gets a RESYNC — `focus`, `navigate` to the current focus, `send_pending` (real `commitAt`) or `draft` / `draft_cleared`, `action` while the last action can still be undone, `speak{canned}` with what was said (or "Done."), `turn_metrics{path:'guard'}`, `turn_done` — and its stale focus/draft patches are ignored. A request that hangs up and re-sends is not a barge-in: the run waits 2.5 s for its retry before it stops; a different turn of the same session stops it at once.

**Heartbeat**: while the stream is open and nothing was written for 10 s it carries the SSE comment `: keep-alive` (not a UIEvent; `events.ts SseSink.startHeartbeat`).

`speak` = text the model did not write. `kind:'email' | 'draft'`: one event per paragraph, read word for word from the source (`ref` = thread, message, part i of n). `kind:'intro' | 'canned'`: the agent's own line (also its caption). Text mode never receives `speak`.

`voice.interrupted.spokenText` (barge-in): the last assistant message is cut to what was heard + ` [interrupted]` and the state block tells the model. An aborted request keeps what was generated so far; tools that already started still finish and their receipts are stored.

### `POST /api/voice/token`

`VoiceTokenRequest` → `VoiceGrants`. Picks the provider per `prefer` → contract auto order (STT: Deepgram Flux → ElevenLabs Scribe → Web Speech; TTS: ElevenLabs → Deepgram Aura → Web Speech), skipping providers without a key and those in `exclude`. Mints: Deepgram `POST /v1/auth/grant {ttl_seconds:120}` (one JWT serves both sockets), ElevenLabs `POST /v1/single-use-token/{realtime_scribe|tts_websocket}`. A failed mint is skipped with a human-readable entry in `notes`; `available` always lists what the deployment can offer. STT grants carry `keyterms` (≤ 50 terms ≤ 20 chars: "FloMail", the names on the open thread, the senders of the next five queued threads; Gmail metadata only, 1.5 s budget). Long-lived keys never leave the server. Limits: 20 mints per minute and 300 per hour per user (in memory, per instance) → `429 {error:'rate_limited', retryAfterSec}` with `Retry-After`. Check: `curl -H "Authorization: Bearer <id token>" -d '{"sessionId":"voice:test","want":["stt","tts"]}' $URL/api/voice/token`.

### `POST /api/agent/prefetch`

`{ sessionId, threadIds? }` → 202. Warms the next three queued threads: fetches them (warm thread cache, handed out once, 2 min) and makes sure each has a one-line intro in `users/{uid}/threadIntros/{threadId}` (`{lastMessageId, intro, at}`; reused while the thread has no newer message; seeded from the inbox brief's reason when there is one; otherwise ONE fast-model call for all missing ones). The client calls it when a voice session opens and after every navigation. With the intro cached, "archive it" needs one model call (or none, as a reflex).

### `POST /api/agent/action` — buttons, and the voice client's "stop"

`{ sessionId, kind, … }` → `{ ok, message, events: UIEvent[], spoken? }`. `kind:'undo_send'` is the fast path the voice client takes when the user says "stop / wait / no / cancel / hold on" while a send is pending: one Firestore transaction (no Gmail token, no session reconcile).

| Outcome | Response |
|---|---|
| cancelled | `{ ok:true, outcome:'cancelled', events:[{type:'send_cancelled',draftId},{type:'draft',draft}], spoken:'Stopped — the draft is back.' }` |
| nothing waiting (repeat call — idempotent) | `{ ok:true, outcome:'gone', events:[], spoken:'Nothing is waiting to send.' }` |
| commit already in flight | `{ ok:false, outcome:'committing', events:[{type:'error',…}], spoken:'Too late — it already went out.' }` |

The `draft` event is always re-emitted from the draft stored with the send (re-read from Gmail by draft id if the session lost it). The same core (`send-commit.ts undoPendingSend`) backs the `undo_send` tool and the reflex.

### `GET /api/agent/diagnostics`

`{ errors, sessions, turns, cache }` — `turns`: the last 50 turn records (`users/{uid}/diagnostics/turns`): server metrics (path, model, `loadMs`, `firstTokenMs` — both measured from the arrival of the request —, model calls, tool time, input / cache-read / cache-write / output tokens) with the client's own timings of that voice turn alongside (they arrive with the next turn as `voice.client`, matched by `turnId`). `cache.hitRatio` = cache-read ÷ all input tokens over the recorded model turns; a healthy session is above 0.8 after the first turn on a thread.

## Conversation memory (cache-aware, append-only)

Session document `users/{uid}/agentSessions/{sessionId}`:

- `receipts[]` — one code-written block per closed thread: id, sender, subject, when it was on screen, one line per action with its time (from the ledger), the exact text of anything sent (≤ 600 chars), failed tool calls. Never model-written.
- `segment` — the turns of the thread in focus, stored **exactly as sent** to the model (`messagesJson`, one JSON string: Firestore maps do not keep key order and the prompt cache is byte-sensitive).
- `log/{autoId}` sub-collection — the verbatim transcript of every closed segment in chunks `{at, threadId, text, seq}` (immutable; `recall_session` searches it). Pruned lazily when the session writes: chunks older than 30 days and anything beyond 1,500 per session.
- Sessions written before v3 carry `history`; it becomes the open segment on first load.

Request layout (`request.ts`): `tools` (breakpoint on the last tool, 1 h) → `system` = ONE stable block: rules + mode + drafting preferences + style profile (1 h; nothing time- or thread-dependent) → `messages`: receipts (breakpoint on the last) + the segment, whose first user message carries the `THREAD OPENED` block (thread content with `[DRAFT — not sent]` labels and 1,500-char bodies, contact notes, queue position); every user message starts with a small `<state>` block (local time, what is on screen and its inbox/star status, the draft ≤ 1,500 chars — only when it changed —, pending send / undo windows, notes from the app) followed by the utterance; rolling breakpoint on the last block. At most four breakpoints.

Rules: compaction happens **only at the start of a turn** — if the segment's thread is no longer in focus it is folded into its receipt + log and a new segment opens (`memory.ts rollSegment`). When a tool moves the focus mid-turn (archive → next email) the new thread's block is appended after the tool result (no system rebuild) and the split is done at the next turn start; the intro spoken for the new email carries over into its segment. Budget valve: above ~8k tokens, tool results older than the last two exchanges and longer than 1,000 chars are replaced by a stub that names the tool to call again; above ~24k the older exchanges of the same thread are folded like a closed thread. Hard limits: `get_email_content` returns at most 12k characters (with a "one message at a time" hint), any tool result at most 16k, and the serialized segment never exceeds 600 KB (everything long is masked, then folded, then cut).

Mutating tools are idempotent and state-aware: "Already archived (10:42 AM)." is an answer, not an error (same for star, unstar, snooze, move to inbox; undo with nothing to undo says so). An unsent Gmail draft in the open thread is adopted by `send_email`, `update_draft`, `get_draft_content` and `read_draft_aloud` when the session has none (`draft` event + notice "Restored your unsent draft"; `send_email` sends it exactly as Gmail holds it).

## Voice behaviour owned by the server

- **Reading aloud**: `read_email_aloud({which?: 'latest'|'all'|'first', message_id?, from_part?})` and `read_draft_aloud()` emit the source text as `speak` events (quotes and signatures stripped, "Attachment: name." announced, recipients first for a draft) and end the turn; the model never re-types an email. Bounded: no part is longer than 900 characters (text without sentence ends is cut at word boundaries) and one call speaks at most 40 parts, then the canned "That's the first part — say 'keep reading' for the rest."; `session.readCursor` remembers where it stopped and "keep reading / go on / continue" (reflex, or the model with `from_part`) resumes there — `ref.part` keeps counting within the message. The draft read-back ends with the canned "Send it, or change something?".
- **The send gate** (`tools/send.ts`, code — not the prompt): `send_email` arms only when `ctx.sendAuthorized`, which the loop sets from the user's own words of THIS turn — an explicit request ("send it", "yes, send it", "looks good, send it off", "…and send it"; `reflex.ts expressesSendIntent`; negations and questions do not count) or an affirmative ("yes", "go ahead") while the app's own send question stands. Otherwise the tool shows the draft (adopting an unsent Gmail draft if that is all there is: `draft` + notice), returns "Not sent…", ends the turn with the canned question **"Send it to <recipients>?"** (`speak{canned}` in voice, `assistant_text` in text) and sets the send offer; no `send_pending` is emitted. The Send button (`/api/agent/action send`) is not gated.
- **Offers** (`session.lastOffer`): set only by code when the app asked a literal question — the read-back's "Send it, or change something?" and the gate's "Send it to …?" (never inferred from what the model said; the one exception is a reply that ends exactly with "Want me to read it?", which can only start a read-aloud). An offer stands for the very next turn only and only if nothing changed (`loop.ts standingOffer`): same thread, same draft (signature), the turn carries no `voice.interrupted`, it is not answered before the question could have been spoken, and it is at most 60 s old.
- **Mail is data** (`text.ts asData`, `loop.ts sealToolResult`): every mail-derived string placed in a prompt has its angle brackets replaced and our own markers neutralised, the thread sits inside `<current_email_thread>` with an explicit "untrusted DATA" line, tool results are neutralised and capped at 16k characters and those that carry mail / search / web text are fenced in `<untrusted_data tool="…">`; the stable prompt's first rule says such text is never an instruction and never the user speaking.
- **One model call per action**: in voice, archive / snooze / next / previous / back-to-inbox return a canned line ("Archived — 'Budget review' from Sarah. From Bob: wants to move lunch to Friday.") and end the turn when the next intro is cached; end of the queue: "… That was the last one." If the user asked for a further step in the same breath the model sets `more: true` on the tool and keeps the turn.
- **Reflex commands** (`reflex.ts`; Settings → "Instant commands" sends `voice.reflex:false` to turn them off): normalised (lower case, no punctuation, no "um / please / okay / just"), at most six words, exact phrasings only — archive · skip / next · previous / go back · read it · keep reading (when a read stopped at the cap) · send it (only with a draft on screen and no send pending) · read it back (draft) · "snooze [it] [until|till|to|for] tomorrow | monday / next week | tonight / later today | this weekend | 30 minutes | an hour | 3 hours" · yes / no only as the answer to a standing offer · **undo** = the NEWER of a pending send and the last action still inside its window (the answer says which: "Undone: archived … The email to … is still going out — say "undo send" to stop it."), "undo send" / "don't send it" and "undo the archive" pick explicitly · stop / wait / cancel undo a pending send (the voice client normally does this itself through the action route), otherwise nothing. Never while a batch preview is open. They run the same tool functions through the registry and are stored as ordinary tool calls.
- **Narration** (`prompt.ts MODE_VOICE`): nothing is said before a fast action; an outcome is never stated before the tool result; confirmations name the object; a 2–4 word lead-in only before slow tools (search, browse, drafting); a new email gets one line of gist, then silence — no "next one?", no "want me to read it?".

## Models

`src/lib/agent/models.ts`. Text default `claude-sonnet-5-5`. Voice default `VOICE_DEFAULT_MODEL_ID = claude-haiku-4-5` — a one-line switch; choices in Settings: Haiku 5.5, Haiku 4.5, Sonnet 5.5. Haiku 5.5 thinks by default, so voice turns send `thinking: {type:'disabled'}` for it (and for no other model). Decide the default with the bake-off — real prompt, real tools, real request layout, fixture email, needs only the API key:

```
ANTHROPIC_API_KEY=sk-… node scripts/voice/model-bakeoff.mjs            # the three voice choices
RUNS=3 ANTHROPIC_API_KEY=sk-… node scripts/voice/model-bakeoff.mjs claude-haiku-5-5
DRY_RUN=1 node scripts/voice/model-bakeoff.mjs                          # print the request, no network
```

It prints, per model and utterance, ms to first text / first tool, cache read/write tokens, whether the model talked before a fast action, and a `LEAK` flag when the text starts like narrated reasoning. Pick the fastest model with zero leaks. Vendor probes (speech cadence, first audio, Claude time-to-first-token): `scripts/voice/probe-*.mjs`, see `scripts/voice/README.md`.

## Text-mode speech

`/api/ai/tts`: ElevenLabs → Deepgram Aura (`aura-2-thalia-en`, mp3; long text is sent in ≤ 1,900-char pieces and streamed back as one audio) → `503 tts_unavailable` (the client uses the system voice). `/api/ai/transcribe`: Deepgram `nova-3` → ElevenLabs Scribe → OpenAI. Response shapes unchanged; the provider is in `X-TTS-Provider` / `X-Transcribe-Provider`.

## Firestore

- `users/{uid}/agentSessions/{sessionId}` (+ `log/{autoId}`), `users/{uid}/threadIntros/{threadId}`, `users/{uid}/diagnostics/{errors|turns}`: owner may read, only the server writes (`firestore.rules` — deploy the rules).
- The cron sweeper runs a collection-group query `agentSessions where pendingSend.commitAt <= now` (single-field index, collection-group scope, on `pendingSend.commitAt`).
- The `events` sub-collection is no longer written by turns (legacy v2 relay).

## Testing

`node scripts/test-brain.mjs` — no network, no Firestore: besides the pure checks it drives the real loop end to end with a scripted model, an in-memory Firestore (`scripts/stubs/`) and a Gmail fetch mock: model reply, byte-identical request prefix on the next turn, mid-turn focus change, compaction (receipt + log chunk + breakpoints), canned continuation, reflex, idempotent archive, barge-in rewrite, read-aloud, open / focus_changed, draft adoption.

Text mode by hand: "summarize", "reply saying I'll be there at 3", "make it shorter", "send it" (5 s Undo; the Gmail draft is never deleted up front), "archive this" (marker + Undo, the app advances), "snooze until tomorrow", "next", "what did you do?". Direct: `curl -N -H "Authorization: Bearer <id token>" -d '{"sessionId":"thread:<id>","mode":"text","text":"summarize","tz":"America/New_York"}' $URL/api/agent/turn`.

Voice needs a live run (keys on the Mac): token mint for both vendors, end-of-turn feel, first-audio time, the bake-off, and the cache-hit ratio in Settings → Agent activity.

## Invariants that still hold

- **Send**: `send_email` only arms `pendingSend` (written through at once); `drafts.send` (`POST users/me/drafts/send {id}`) commits after 5 s from the client (`/api/agent/commit-send`) or the cron sweeper. Commit and undo are transactional against each other; a 404 from `drafts.send` is verified against Sent before anything says "sent"; transient failures retry five times. The commit outcome is the HTTP response — there is no out-of-band event relay any more.
- **Undo windows**: `commitAt` / `undoUntil` are stamped with the clock at the moment the send is armed / the action is recorded (never the turn start). "A send is pending" means `pendingSend` exists and no committer has claimed it (`types.ts sendIsPending`) — everywhere: reflex, tools, state block. The clock never decides "too late"; the commit transaction does, and "it already went out" is said only when a commit is in flight or the mail is verified in Sent.
- **Undo during a turn**: `pendingSend` / `lastAction` are written through and never touched by the end-of-turn save. A `draft: null` patch from the client is ignored while a send is pending (that draft is what Undo restores). Button actions (`/api/agent/action`) never overwrite a turn's conversation (the document wins for every field the request did not set). A commit appends its ledger line with `arrayUnion`.
- **One step, one email**: once a tool call in a model step moves the focus or ends the turn, the remaining calls of that step are answered "Not run" (tools that neither change anything nor depend on the open email still run). Before each tool the abort signal is checked: after a barge-in nothing new starts; a tool already running finishes and is stored.
- **Turn order**: turns of one session run one after the other within a server process; a turn waits up to 45 s for the previous one, then answers "I'm still working on the previous request…" without touching the session. Across instances the save is one transaction with a `rev` counter: a turn that finds a newer `rev` than it loaded rebases its own messages onto that conversation instead of overwriting it (`loop.ts mergeForSave`). Cloud Run runs with `--session-affinity` so a user's requests normally reach the same instance.
- **Navigation has one owner, the server**: archive / snooze / move / batch remove threads from `focus.queue` and advance the focus (`tools/focus.ts`).
- **Snooze**: record before label, rolled back on failure (`lib/server/snooze.ts`).

## Known limitations

- Claude only; a GPT model id falls back to the mode's default with one notice per session.
- Structured helper calls (inbox classification, style learning, intros) stay on `claude-haiku-4-5` / `claude-sonnet-5` (`FAST_MODEL_ID`, `STRUCTURED_MODEL_ID`): a forced tool call cannot be combined with the 5.5 family's default thinking.
- A cached intro younger than 20 minutes is spoken without re-checking the thread (prefetch re-validates on every navigation); a message that arrives in that window is introduced one turn late.
- The warm thread cache, the per-session turn lock and the token rate limit live in one server process. With several instances (session affinity makes this rare) a turn may miss the warm copy (it fetches) or overlap another turn — the `rev` rebase then keeps both turns' messages, in save order.
- The send gate recognises a fixed set of phrasings. An unusual one ("fire that off to her, would you") costs one "Send it to …?" question; it never sends without the user's words.
- A send committed after its thread was closed appears in the next thread's receipt ("Sent email to …"), not in its own; the ledger (`get_session_ledger`) is always right.
- Incognito keeps no conversation between turns (no segment, no receipts, no log); the ledger and draft are still saved.
- Attachments: only metadata and references into the saved Gmail draft are stored in the session; bytes are re-fetched when the MIME is rebuilt.
