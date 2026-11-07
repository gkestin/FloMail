# Speech (STT/TTS) and API route auth — runbook

Branch `v2/speech`. Replaces the deprecated OpenAI speech stack (`whisper-1` shuts
down 2027-02-26, `tts-1` on 2027-01-06) with ElevenLabs, unifies the voice
setting, and puts a Firebase ID-token check in front of every paid / mailbox route.

## Environment variables

| Variable | Required | Used by |
|---|---|---|
| `ELEVENLABS_API_KEY` | **Yes** for natural read-aloud, Scribe transcription and voice mode | `/api/ai/tts`, `/api/ai/transcribe`, `/api/voice/elevenlabs` |
| `ELEVENLABS_STT_MODEL` | No (default `scribe_v2`) | `/api/ai/transcribe` |
| `OPENAI_API_KEY` | No — transcription fallback only (and the OpenAI chat provider) | `/api/ai/transcribe` |
| `OPENAI_TRANSCRIBE_MODEL` | No (default `gpt-transcribe`) | `/api/ai/transcribe` fallback model |
| `TAVILY_API_KEY` | No | web search / browse |
| `FIREBASE_SERVICE_ACCOUNT_JSON` or ADC | **Yes** (server token verification) | `requireUser` in every protected route |
| `NEXT_PUBLIC_APP_URL` | No longer needed by the chat loop (it calls helpers directly, not its own routes) | — |

Without `ELEVENLABS_API_KEY`:
- `/api/ai/tts` answers `503 { error: 'tts_unavailable' }`; `TTSController` falls back to the
  browser's system voice silently (badge shows "System voice") and skips the API for 5 min.
- `/api/ai/transcribe` uses OpenAI `gpt-transcribe` if `OPENAI_API_KEY` is set, else `503 transcription_unavailable`.
- Voice mode cannot start (same as before).

## Providers, endpoints and model ids

| Function | Endpoint | Model | Verified on |
|---|---|---|---|
| Transcription (primary) | `POST https://api.elevenlabs.io/v1/speech-to-text` — multipart `file`, `model_id`, `language_code=en`, `tag_audio_events=false` → `{ text }` | `scribe_v2` (`scribe_v1` is deprecated) | https://elevenlabs.io/docs/api-reference/speech-to-text/convert , https://elevenlabs.io/docs/overview/models |
| Transcription (fallback) | OpenAI `audio.transcriptions.create` | `gpt-transcribe` (replacement for `whisper-1`) | https://developers.openai.com/api/docs/deprecations , https://developers.openai.com/api/docs/guides/speech-to-text |
| Read-aloud TTS | `POST https://api.elevenlabs.io/v1/text-to-speech/{voice_id}/stream?output_format=mp3_44100_128` — body `{ text, model_id, voice_settings: { stability, similarity_boost, speed } }` → streamed `audio/mpeg` | `eleven_flash_v2_5` | https://elevenlabs.io/docs/api-reference/text-to-speech/convert-as-stream |
| Voice mode | ElevenLabs Conversational AI agent (unchanged); now receives `speed` from the unified setting | `eleven_flash_v2` (agent TTS) | — |

Speed: ElevenLabs `voice_settings.speed` accepts **0.7–1.2** (all voices/models —
https://elevenlabs.io/docs/help-center/product/core-capabilities/text-to-speech/can-i-change-the-pace-of-the-voice).
The Settings slider is 0.5–2.0, so the server clamps to 0.7–1.2, echoes what it
applied in `X-TTS-Base-Speed`, and `TTSController` applies the remainder with
`audio.playbackRate = speed / baseSpeed`.

Code: `src/lib/server/transcribe.ts`, `src/app/api/ai/transcribe/route.ts`,
`src/app/api/ai/tts/route.ts`, `src/lib/voices.ts`.

## The one voice setting

`src/lib/voices.ts` — the catalogue used by Settings, `/api/ai/tts` and `/api/voice/elevenlabs`
(unknown ids are coerced to the default):

| Name | ElevenLabs voice id | |
|---|---|---|
| Rachel | `21m00Tcm4TlvDq8ikWAM` | default |
| Bella | `EXAVITQu4vr4xnSDxMaL` | |
| Antoni | `ErXwobaYiN019PkySvjV` | |
| Arnold | `VR6AewLTigWG4xSOukaG` | |
| Adam | `pNInz6obpgDQGcFmaJgB` | |
| Sam | `yoZ06aMxZJJ28mfd3POQ` | |
| Gigi | `jBpfuIE2acCO8z3wKNLl` | |
| Daniel | `onwK4e9ZLuTAKqWW03F9` | |

Settings shape (`src/lib/voice-settings.ts`), stored at
`users/{uid}/settings/preferences.voiceSettings` and mirrored to
`localStorage['flomail_voice_settings']` for `TTSController`:

```ts
interface VoiceSettings {
  voiceId: string;          // ElevenLabs voice id
  voiceLabel: string;       // display name
  speed: number;            // 0.5–2.0
  useNaturalVoice: boolean; // false → read-aloud uses the system voice (voice mode is always ElevenLabs)
}
```

Settings UI: one **Voice** section in the FloMailApp dropdown (Natural/System
toggle, Voice dropdown, Speed slider). The old "Text-to-Speech" and "Voice Mode"
sections are gone; the never-wired "stability" slider was dropped.

### Migration (one-time, idempotent)

`migrateStoredSettings(uid)` runs on load (FloMailApp) and upgrades a v1 doc:

| Old field | New field |
|---|---|
| `ttsSettings.voice` (OpenAI name: nova, alloy, …) | discarded → `voiceSettings.voiceId` = voice-mode voice if set, else Rachel |
| `ttsSettings.speed` | `voiceSettings.speed` (falls back to `voiceModeSettings.speed`) |
| `ttsSettings.useNaturalVoice` | `voiceSettings.useNaturalVoice` |
| `voiceModeSettings.voiceId` / `voiceLabel` | `voiceSettings.voiceId` / `voiceLabel` |
| `voiceModeSettings.stability` | dropped |
| — | `settingsVersion: 2` |

Legacy keys are deleted from the doc (`deleteField`). Reads of a not-yet-migrated
doc are also coerced in memory (`fromFirestore`), and `localStorage['flomail_tts_settings']`
is read once as a fallback and never written again.

## Route authentication

`requireUser(req)` (`src/lib/server/auth.ts`) verifies `Authorization: Bearer <Firebase ID token>`
and `errorResponse(e)` turns `HttpError` into `{ error }` JSON. Now required on:

| Route | Notes |
|---|---|
| `POST /api/ai/transcribe` | multipart `audio` |
| `POST /api/ai/tts` | |
| `POST /api/ai/chat` (legacy) | `GET` (model list) stays public — spends nothing |
| `POST /api/ai/chat/stream` | web search / browse now run in-process via `src/lib/server/{web-search,browse}.ts` (no self-HTTP) |
| `POST /api/voice/elevenlabs` | |
| `POST /api/search` | |
| `POST /api/browse` | SSRF guard: http(s) only; blocks localhost, `*.local/.internal`, 127/8, 10/8, 172.16/12, 192.168/16, 169.254/16, 100.64/10, 0/8, multicast, `::1`, `::`, `fc00::/7`, `fe80::/10`, IPv4-mapped/6to4; redirect hops re-checked; 1 MB / 10 s cap. Test: `node --no-warnings scripts/test-ssrf-guard.mjs` |
| `POST /api/unsubscribe` | also SSRF-guarded, HTTPS only |
| `POST /api/gmail/send` | also accepts `idToken` in the JSON body (sendBeacon path) |
| `POST /api/gmail/send-draft` | **breaking:** Gmail token moved from the `Authorization` header to body `accessToken` |
| `POST /api/gmail/search` | |
| `POST /api/snooze` | |

Still public: `/api/auth/*` (login flow). Untouched (other owners): `/api/cron/*`, `/api/agent/*`, `/api/gmail/push`.

### Client convention — `src/lib/api-client.ts`

```ts
import { authedFetch, authedBeacon, primeIdToken, getIdToken, NotSignedInError } from '@/lib/api-client';

const res = await authedFetch('/api/ai/tts', { method: 'POST', body: JSON.stringify({ text }) });
// throws NotSignedInError before any network call when nobody is signed in;
// retries once with a force-refreshed token on 401.

primeIdToken();                 // warm the cache (call when a pending send is created)
authedBeacon('/api/gmail/send', { accessToken, draftId }); // → body gets idToken; returns false if no cached token
```

Never call `fetch('/api/…')` directly from client code for a protected route.
`src/lib/gmail.ts` (shared with server routes) lazy-imports `api-client` to keep
Firebase client auth out of server bundles.

## Testing locally with curl

Get an ID token from a signed-in browser tab: DevTools → Application → IndexedDB →
`firebaseLocalStorageDb` → `firebaseLocalStorage` → the single entry's
`value.stsTokenManager.accessToken` (that is the Firebase ID token; valid ~1 h).
Or paste this in the console on the app page:

```js
(await new Promise(r => { const q = indexedDB.open('firebaseLocalStorageDb'); q.onsuccess = () => {
  const t = q.result.transaction('firebaseLocalStorage').objectStore('firebaseLocalStorage').getAll();
  t.onsuccess = () => r(t.result[0]?.value?.stsTokenManager?.accessToken); }; }))
```

Then:

```bash
TOKEN='eyJ…'

# Transcription (webm/mp3/wav; 25 MB max)
curl -s -X POST http://localhost:3000/api/ai/transcribe \
  -H "Authorization: Bearer $TOKEN" \
  -F "audio=@sample.webm" -i | sed -n '1,12p;$p'
# → 200 {"text":"…"}  with X-Transcribe-Provider: elevenlabs | openai

# TTS (streams MP3)
curl -s -X POST http://localhost:3000/api/ai/tts \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"text":"Hello from FloMail.","voice":"21m00Tcm4TlvDq8ikWAM","speed":1.5}' \
  -D - -o out.mp3 | grep -i -E "HTTP|X-TTS"
# → HTTP/1.1 200, X-TTS-Provider: elevenlabs, X-TTS-Base-Speed: 1.20 ; play out.mp3

# Without ELEVENLABS_API_KEY the same call returns 503 {"error":"tts_unavailable"}

# No/invalid token → 401
curl -s -X POST http://localhost:3000/api/ai/tts -H 'Content-Type: application/json' -d '{"text":"x"}'
# → {"error":"Missing bearer token"}

# Browse SSRF guard
curl -s -X POST http://localhost:3000/api/browse -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"url":"http://169.254.169.254/"}'
# → 400 {"error":"Private or local IPv4 address"}
```

Verification: `npx tsc --noEmit -p .`, `npx eslint <touched files>`, `node --no-warnings scripts/test-ssrf-guard.mjs`.
`npx next build` needs the `NEXT_PUBLIC_FIREBASE_*` vars (the client Firebase app initialises at module scope during prerender).
