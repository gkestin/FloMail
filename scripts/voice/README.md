# Voice probes (run on a machine that has the real keys)

Live protocol checks against the speech vendors and Claude. They read keys from the
environment (`set -a; source .env.local; set +a`) and print timings. Nothing here is
imported by the app. Results from 2026-11-27 are recorded in docs/VOICE-V3.md.

| Script | What it proves |
|---|---|
| `probe-stt-deepgram.mjs [flux\|nova3] [fixture.pcm] [eot]` | Deepgram token grant, `['bearer', jwt]` socket, Flux `TurnInfo` cadence and end-of-turn delay |
| `probe-tts-deepgram.mjs [v1\|v2]` | Aura-2 first-audio latency, socket reuse, `Clear` (barge-in) |
| `probe-tts-deepgram-flush.mjs` | Aura flush rate limit (`EXCESSIVE_FLUSH` after ~20 flushes/min) |
| `probe-stt-scribe.mjs <model> <vad\|turn_prediction> [keyterms 0\|1]` | ElevenLabs single-use token, Scribe partial cadence, commit delay |
| `probe-tts-elevenlabs.mjs [single\|multi]` | ElevenLabs TTS WebSocket (needs a paid plan; free plan closes 1008) |
| `probe-claude.mjs <model> [off\|default] [effort]` | Claude time-to-first-token, cache hits, text-before-tool ordering |
| `probe-speed-pitch.mjs` | Native speed controls (Aura `speed` query param 0.7–1.5, ElevenLabs `voice_settings.speed` 0.7–1.2): duration ratio and median F0 per speed, versus resampling (`playbackRate`), which raises pitch |
| `gen-audio.mjs` | Regenerates the PCM fixtures with OpenAI TTS |

Fixtures are 16 kHz mono PCM16: `cmd16k.pcm` (8.1 s, three commands), `short16k.pcm` ("Archive it."), `stop16k.pcm` ("Stop. Skip this one.").

## Tool sets and the deploy gate (the bake-off runs before every bring-up deploy)

Two switches pick the tools the model is offered:

| Variable | Mode | Default |
|---|---|---|
| `TOOLSET_VOICE=v1\|v2` | voice | **v2** in code; a deploy sets it explicitly — the gate's decision, else v1 |
| `TOOLS_STRICT=on` | both | off — strict tool schemas measured +300 ms p50 on Haiku 5.5 (Nov 28); the tools validate their arguments |
| `TOOLSET_TEXT=v1\|v2` | text (the thread / compose chat) | **v1** — only `TOOLSET_TEXT=v2` moves it |
| `TOOLSET=v1\|v2` | fallback for voice when `TOOLSET_VOICE` is unset (never for text) | — |

v2 is the consolidated set of docs/VOICE-TOOLS.md §13.21 (15 tools, `strict: true` on the 7
that change mail). Voice defaults to v2 because the voice client renders what v2 brings
(results cards, the page card, web sources, pending rows); the text client renders none of
it, so text stays on v1 (unsubscribe is voice-only either way; a text "Undo" on an action
marker undoes that action only — the send banner has its own Undo).

**The deploy gate does this for you:** `scripts/v2-bringup.sh` runs
`scripts/voice/bakeoff-gate.mjs` before the app deploy — v1 vs v2 on the whole corpus, one
run, 6 calls in flight, on the voice default model; it prints the estimate first (≈ 376
calls, ≈ $0.80 at Haiku-class prices, ≈ 2 min; caps $1 and 300 s) and decides: the bar
passes → the deploy gets `TOOLSET_VOICE=v2`; it fails, or cannot run (no key, over a cap, out
of time, API errors) → `TOOLSET_VOICE=v1`, with the reason printed. The value reaches Cloud
Run through deploy.sh (`FLOMAIL_TOOLSET_VOICE`, else `TOOLSET_VOICE` from .env.local, else
v1) and cloudbuild.yaml; .env.local is never edited. The verdict is kept in
`.flomail-bakeoff.json` (log: `.flomail-bakeoff.log`); `--skip-bakeoff` reuses it on a
re-run. Fall back any time without a code change: `FLOMAIL_TOOLSET_VOICE=v1 ./deploy.sh`.
`ANTHROPIC_BASE_URL` points the bake-off at a stand-in API for a dry run.

By hand (more runs, other models):

```sh
set -a; source .env.local; set +a
node scripts/voice/model-bakeoff.mjs --corpus scripts/voice/corpus --toolsets v1,v2 --runs 3 claude-haiku-5-5
```

It sends what production sends (the real system prompt per set, the real tools, the real
request layout and cache breakpoints) for every case of `scripts/voice/corpus/*.jsonl`
(187 cases in 13 categories: triage, navigation, reading, drafting, search, web, inbox,
contacts, ambiguous, noisy STT, negation, two requests in one sentence, injected
instructions), scores the FIRST call against the case's intent (translated per set by
`scripts/voice/corpus.mjs`), and prints PASS/FAIL against the bar: v2 accuracy ≥ v1 overall
and in every category (at most one case worse), **zero wrong mutations**, p50 to the first
tool block ≤ v1 + 50 ms, tool definitions ≤ 3.5k tokens (measured with `count_tokens`).
About 187 × 3 × 2 ≈ 1,100 calls (~$1–2 on Haiku). Options: `--only search,web`, `--limit 20`,
several models as positional arguments. `DRY_RUN=1` (no key, no network) validates the corpus
and prints one request per set; `node scripts/test-brain.mjs` runs that check too.

Adding cases: one JSON object per line, `{"id","category","utterance","context","expect":{"intent", "alsoOk"?, "args"?, "v1Args"?, "v2Args"?}}`
(contexts and intents are listed in `corpus.mjs`). Real utterances exported from session logs
(names replaced) belong here — the current corpus is hand-written.

**Day-1 question for the same run:** does the API accept history `tool_use` blocks naming tools
that are no longer in the `tools` list? The server does not depend on it (a stored segment is
rewritten on load: renamed through the alias table, or turned into text), but if the API
refuses, the rewrite is the only thing between a tool-set switch and a failed turn. Check: one
request with `--toolsets v2` whose history contains an `archive_email` tool_use.

## Client engine checks (no keys needed)

| Command | What it proves |
|---|---|
| `node scripts/test-voice.mjs [suite]` | Pure logic of `src/lib/voice/*` (suites in `tests/`): sentence chunker, end-of-turn holds / merge, barge-in + echo filter, stop words, garbage guard, caption pacing never ahead of audio (with and without alignment), truncation to what was heard, provider fallback order, every adapter's wire messages against the recorded shapes, and the capture worklet DSP (the shipped `public/voice/capture-worklet.js` evaluated in Node) |
| `node scripts/voice/e2e.mjs` | **MOCK mode.** Real Chromium (Playwright) with a fake microphone that plays the fixtures, against the dev harness page `/dev/voice-harness` (real engine + real transcript UI, scripted brain). Vendor sockets are emulated with `page.routeWebSocket` (`e2e-mocks.mjs`: Flux, Scribe, ElevenLabs TTS, Aura — recorded message shapes, measured cadence; the STT mocks run an energy detector on the PCM the page actually sends). Asserts the sync contract (`e2e-checks.mjs`) and prints a PASS/FAIL table |
| `VOICE_E2E_GRANTS='<json VoiceGrants>' node scripts/voice/e2e.mjs` | **LIVE mode.** Same page and assertions against the real vendors with short-lived tokens. Tokens are single-use, so one `VoiceGrants` object runs the first scenario (`sync`, or the one named in `VOICE_E2E_ONLY`); an array runs one scenario per element (`sync`, then `barge`). Mint the tokens where the keys live (Deepgram: `ttl_seconds` ≥ 300 — the dev server needs time to compile, or point `VOICE_E2E_URL` at one that is already up); they are passed to the page as `?grants=`. Uses `HTTPS_PROXY` when set |

Mock-only scenarios reproduce the review findings: `barge-scribe` (Scribe commits "Stop." and "Skip this one." separately), `echo` (the agent's own long reply leaks into the recogniser through `createEcho` — it must never interrupt itself, and "Archive it." right after "Archived…" is sent verbatim), `undo` ("Stop!" while a send is pending → undo on interim text; the harness answers the action through `window.__mockAction`), `idle` (auto-pause when idle and in a hidden tab closes sockets and mic; one tap resumes; voice mode started on the inbox) and `inbox` (the brain's `navigate {inbox}` keeps the session; a no-op navigation does not swallow the next one by hand). A scenario can make the "user" speak at a chosen moment with `flux.say(text, ms)` instead of the fake microphone.

Options: `VOICE_E2E_ONLY=sync|barge|barge-scribe|echo|undo|idle|inbox|controls|tts-fallback|stt-fallback`, `VOICE_E2E_KEEP=1` (keep traces), `VOICE_E2E_SHOTS=<dir>` (screenshots every 2 s), `VOICE_E2E_URL=http://localhost:3000` (reuse a running dev server), `VOICE_E2E_HEADED=1`.
The script starts `next dev` on a free port with placeholder `NEXT_PUBLIC_FIREBASE_*` values (with `--webpack` when `node_modules` is a symlink — Turbopack refuses that). The harness page is not served in production unless `NEXT_PUBLIC_VOICE_HARNESS=1`.
