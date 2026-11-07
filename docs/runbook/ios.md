# iOS shell runbook

The iOS app is a thin Capacitor shell (`ios/`) that loads the deployed web app
(`capacitor.config.ts` → `server.url`) in a WKWebView. It exists for one
reason the home-screen PWA cannot deliver: **phone-in-pocket voice**. WebKit
mutes microphone capture for a backgrounded PWA; a native host that declares
`UIBackgroundModes: audio` keeps the WebRTC mic and playback alive when the
screen locks. Everything else (UI, agent, Gmail) is the same web code, so a
web deploy updates the app with no App Store release.

What the shell adds (see `docs/ARCHITECTURE-V2.md` → iOS):

| Concern | Where |
|---|---|
| Background audio, mic permission, `flomail://` scheme | `ios/App/App/Info.plist` |
| Native glue (`isNative`, `openExternal`, `onAppUrlOpen`, `keepAwake`) | `src/lib/native.ts` |
| Keep screen awake during a voice session | `src/hooks/useNativeVoiceSession.ts` |
| Google sign-in via the system browser + one-time handoff code | `src/app/api/auth/google/*`, `src/app/api/auth/exchange`, `src/contexts/AuthContext.tsx` |

## Prerequisites (Mac only)

- macOS with **Xcode 16+** (App Store) and its command-line tools (`xcode-select --install`).
- **Apple Developer Program** membership (US$99/yr) for device installs beyond 7 days, TestFlight and App Store.
- **Node 22+** (`@capacitor/cli` 8 requires it; the Dockerfile's Node 20 only warns).
- Dependencies are resolved with **Swift Package Manager** (Capacitor 8 default; `ios/App/CapApp-SPM`). CocoaPods is **not** needed. Xcode fetches `capacitor-swift-pm` on first open; plugin packages are referenced from `node_modules`, so run `npm install` before opening Xcode.

## Commands

```bash
npm install                 # installs @capacitor/* and the plugins (SPM links into node_modules)
npx cap sync ios            # copies capacitor.config.ts → ios/App/App/capacitor.config.json, updates Package.swift
npx cap open ios            # opens ios/App/App.xcodeproj in Xcode
```

Run `npx cap sync ios` after any change to `capacitor.config.ts`, after
adding/removing a Capacitor plugin, or after `npm install`. It never touches
`Info.plist`, `AppDelegate.swift` or the Xcode project settings.

`ios/` was generated on Linux with `npx cap add ios` and committed. If it is
ever regenerated, re-apply these `Info.plist` keys (the only hand edits):

| Key | Value |
|---|---|
| `NSMicrophoneUsageDescription` | `FloMail listens so you can talk to your email.` |
| `UIBackgroundModes` | `[audio]` |
| `CFBundleURLTypes` | one entry, `CFBundleURLSchemes = [flomail]`, `CFBundleURLName = com.flomail.app` |
| `UIViewControllerBasedStatusBarAppearance` | `true` (Capacitor default) |
| `ITSAppUsesNonExemptEncryption` | `false` (skips the export-compliance question on every TestFlight upload) |

## First run on a device

1. `npx cap open ios`. In Xcode select the **App** target → *Signing & Capabilities*:
   - *Team*: your Apple Developer team (Automatic signing).
   - *Bundle Identifier*: `com.flomail.app` (already set in the project; must be unique in your team — change it in `ios/App/App.xcodeproj` and `capacitor.config.ts` together if it is taken).
   - Confirm the **Background Modes → Audio, AirPlay, and Picture in Picture** capability shows (it is driven by `UIBackgroundModes` in Info.plist; if Xcode does not show it, add the capability, which writes the same key).
2. Plug in the iPhone, trust the computer, pick it as the run destination, press Run. The first launch asks to trust the developer certificate under *Settings → General → VPN & Device Management*.
3. The app loads `server.url`. If it shows a blank screen, check the Xcode console: a TLS or DNS error means the URL is wrong or unreachable; `Failed to load webpage` with cleartext means you pointed at `http://` without `cleartext` (see below).

## TestFlight (internal testing)

1. In [App Store Connect](https://appstoreconnect.apple.com) → *Apps* → **+** → New App: platform iOS, name FloMail, bundle id `com.flomail.app`, SKU `flomail`.
2. In Xcode bump `MARKETING_VERSION` / `CURRENT_PROJECT_VERSION` (App target → General → Identity: Version / Build). Every upload needs a new Build number.
3. *Product → Destination → Any iOS Device (arm64)*, then *Product → Archive*. In the Organizer: *Distribute App → App Store Connect → Upload* (defaults are fine; the export-compliance prompt is skipped because of `ITSAppUsesNonExemptEncryption=false`).
4. App Store Connect → TestFlight → the build appears after processing (5–15 min). Add an **Internal Testing** group (up to 100 users from your team; no App Review needed), add testers by Apple ID email. They get an invite in the TestFlight app.
5. Internal builds expire after 90 days; upload a new build before then. Because the UI is the deployed site, you only need a new build when the shell changes (plugins, plist, config).

External TestFlight groups and the App Store itself go through App Review; see *Known limitations* for the background-audio question.

## Pointing the shell at a local dev server

`capacitor.config.ts` reads `CAP_SERVER_URL`:

```bash
CAP_SERVER_URL=https://<your-tunnel>.trycloudflare.com npx cap sync ios   # then Run from Xcode
# back to production:
npx cap sync ios
```

- `cleartext` is enabled automatically when the URL starts with `http://`, so `CAP_SERVER_URL=http://192.168.1.20:3000` also works for UI work.
- **Sign-in needs https.** `/api/auth/google` computes the OAuth `redirect_uri` from the request host (`https://` for anything except `localhost`), and Google only redirects to registered https URIs. For a full-flow test on a device, expose `next dev` through an https tunnel (`cloudflared tunnel --url http://localhost:3000` or ngrok), add `https://<tunnel>/api/auth/google/callback` to the OAuth client's *Authorized redirect URIs* and `https://<tunnel>` to Firebase *Authorized domains*, and remove them afterwards.
- The value is baked into `ios/App/App/capacitor.config.json` at `cap sync` time (that file is git-ignored), so forgetting to re-sync is the usual reason a device "still" talks to the wrong server.

## How the OAuth handoff works

Google refuses to run its sign-in page inside an embedded web view
(`403 disallowed_useragent`), so the shell cannot use the web flow as-is.

```
app (WKWebView)  --Browser.open-->  SFSafariViewController
   GET /api/auth/google?platform=native&return=/?thread=…
        └─ state = base64url{ platform:'native', return, nonce }  (+ nonce cookie)
   accounts.google.com → consent → GET /api/auth/google/callback?code&state
        └─ exchanges the code, fetches userinfo, then (native only):
           authHandoffs/{code} = { authData, createdAt }   (admin SDK; clients denied by rules)
           200 page: location.replace('flomail://auth?code=…') + an "Open FloMail" button
iOS opens the app  --appUrlOpen-->  AuthContext
   POST /api/auth/exchange { code }  → { authData }   (single use, 2-minute TTL, rate-limited)
   consumeAuthData(authData): signInWithCredential + users/{uid}.{accessToken,refreshToken,…}
   Browser.close()
```

The web flow is unchanged: same `/api/auth/google` → callback → `flomail_auth`
cookie → `consumeAuthData`. The `state`/nonce is new for both, and the callback
now honours a same-origin `return` path (used by "reconnect").

**Google Cloud configuration: nothing new.** The `redirect_uri` is still
`https://flomail-n6a6ot4xyq-uc.a.run.app/api/auth/google/callback`; the custom
scheme is handled by iOS, not by Google. `SFSafariViewController` counts as
Safari for Google's user-agent policy. The consent screen stays in *Testing*
(test users only; 7-day refresh tokens — the in-app reconnect banner handles
that) until you choose to verify the app.

Failure paths: Google errors (`access_denied` when the user cancels) are
bounced to `flomail://auth?error=…` and surfaced by `AuthContext.error`; an
expired or reused handoff code gets 404/410 and the app shows "Sign-in could
not be completed".

## Verifying background audio

1. Build to a physical iPhone (the Simulator does not reproduce audio-session
   suspension). Sign in, open an email, start voice mode. Grant the microphone
   prompt (the text comes from `NSMicrophoneUsageDescription`).
2. While the agent is mid-sentence, **press the side button to lock the phone**.
   Expected: speech continues; a red/orange microphone indicator remains in the
   status bar / Dynamic Island when you wake the screen.
3. With the phone locked, say "next" or ask a question. Expected: the agent
   responds within the usual latency; the transcript has the turn when you
   unlock.
4. Press Home / swipe to another app and repeat step 3. Expected: same.
5. Pause or end the session, lock the phone, wait 60 s, unlock. Expected: no
   mic indicator while idle (iOS only keeps the app alive while audio is
   actually running; the ElevenLabs WebRTC session is what keeps it running).
6. Watch the Xcode console for `AVAudioSession` interruption messages when a
   phone call or Siri interrupts; the ElevenLabs session should reconnect via
   the existing Reconnect control after the interruption ends.

If step 2 fails (audio stops at lock): confirm *Background Modes → Audio* is
on in Signing & Capabilities, that you are running on-device, and that the
web app actually has an active audio session (voice connected). A PWA will
always fail this test; that is the reason for the shell.

Also on-device: `useNativeVoiceSession` keeps the screen awake while
connected; check the auto-lock does not fire during a long session and does
fire after the session ends.

## Known limitations

- **App Store review, guideline 2.5.4** — apps may only use the `audio`
  background mode for audible, user-initiated audio. FloMail qualifies
  (continuous two-way voice with spoken responses), but reviewers reject
  apps that keep the session alive silently. Do not use the audio session as
  a generic keep-alive; end it when the user ends the session (already the
  behaviour), and describe the voice feature in the review notes.
- **Locked phone cannot start a session.** iOS will not launch the web view's
  microphone from the lock screen; the user must unlock and tap (or use a
  Shortcut / Action button to open the app, which still lands on the lock
  screen until Face ID passes). Once a session is running it survives the
  lock.
- **No CarPlay.** CarPlay apps need an Apple-approved category (audio,
  communication, navigation…) with native UI templates; a web view does not
  qualify.
- **No Siri intents, no push notifications yet.** `@capacitor/push-notifications`
  can be added later; it needs APNs keys and a native build.
- **Google verification not done.** The consent screen is in Testing, so
  refresh tokens die every 7 days and only listed test users can sign in. The
  reconnect banner makes this a one-tap fix, not a solution.
- **Interruptions.** Phone calls, Siri and other apps taking the audio
  session pause the WebRTC session; iOS does not always resume it. Expect to
  tap Reconnect.
- **`cap add ios` was run on Linux** (works since Capacitor 8 uses SPM), so the
  project has never been opened in Xcode here; the first `cap open ios` on a
  Mac may update `project.pbxproj` (object versions, recommended settings).
  Commit those changes.
