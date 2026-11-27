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
| `gen-audio.mjs` | Regenerates the PCM fixtures with OpenAI TTS |

Fixtures are 16 kHz mono PCM16: `cmd16k.pcm` (8.1 s, three commands), `short16k.pcm` ("Archive it."), `stop16k.pcm` ("Stop. Skip this one.").
