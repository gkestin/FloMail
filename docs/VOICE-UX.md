# FloMail voice mode — focus design (draft 3, 2026-11-28)

Prototype: `docs/voice-ux/prototype.html` (`?sheet=phone`, `?d=desktop&s=focus|reading`).
History: draft 1 → self-review → draft 1.1 → critique round 1 (adversarial UX review: 22 findings; engineering/feasibility review: 8 answers + 16 edge cases) → draft 2 → critique round 2 (both reviewers again) → **draft 3 (build spec)**. §18 is the v1 scope; §19 the build plan. Where a line below and §18 disagree, §18 wins.

Server work: `docs/VOICE-V3.md` §9 is a *specification*, not built (only its types exist in `types.ts` and `contract.ts`). This document amends it (§16); the build implements both.

## 0. The idea

**The screen is the shared memory of the conversation; the voice sets its pace.** At any moment exactly one thing is in focus — the email being talked about, or the inbox when nothing is open. What the user hears about that email lands visibly inside it; everything else is still and quiet. Each change of state gets one cue per channel — a sound or a word, a movement or a label — at the moment it happens, and then the screen settles. The status line always says, in words, what is happening now.

## 1. Laws (each is testable)

| # | Law |
|---|---|
| L1 | **One center.** One container has primary emphasis; at most one emphasized button on screen (zero is allowed). |
| L2 | **Still periphery.** Outside the center nothing moves except a single onset announcing a change. No looping animation except the thinking sweep and the user's own voice bars. |
| L3 | **One change at a time.** A new transition completes the previous one instantly, never stacks it. |
| L4 | **Acknowledge in 100 ms** of end of turn: the caption locks, and for an exact command the matching button shows pressed. |
| L5 | **No spinner under 1 s.** "Thinking…" / "Archiving…" appear only after 1 s. |
| L6 | **Four outcome states, four forms** (label + shape, never colour alone): in progress "Archiving…", done "✓ Archived", undoable "✓ Archived · Undo", failed "Couldn't archive · Retry". |
| L7 | **Failures persist** until retried, dismissed or replaced — across navigation. |
| L8 | **Undo, not confirmation,** for reversible actions; confirmation only for sending. |
| L9 | **Receipts are calm:** one onset, full salience 1 s, then 70 % and still; gone after `RECEIPT_MS` (10 s). Voice "undo" outlives the receipt (§11). |
| L10 | **Motion tokens:** feedback 100 ms; exits 180 ms emphasized-accelerate; entrances 260 ms emphasized-decelerate; expansions 300 ms standard; nothing routine > 400 ms. |
| L11 | **Direction means something:** done (archive, snooze) leaves upward; skip leaves left; previous enters from the left; undo reverses the exit. |
| L12 | **Reduced motion:** every movement becomes a ≤ 150 ms cross-fade; no smooth scrolling. |
| L13 | **Cyan means "live now"** and nothing else: the live-mic dot, the user's voice bars, the sentence or answer being spoken. Everything else is neutral (the mic glyph, the desktop queue cursor, Read icons). Red only for failure and mic permission. No glows. |
| L14 | **Identity stays:** while an email is in focus its sender, subject and message count are on screen (compact while reading, never gone). |
| L15 | **Show the content, not a caption of it.** Spoken email text is highlighted in the email; spoken answers become notes in the card; the dock never repeats what the card already shows. |
| L16 | **Sentence highlight:** quiet tint + side bar; no word karaoke. |
| L17 | **Barge-in, duck then commit:** at voice onset (mic energy, 20 ms windows in the capture worklet, threshold relative to the floor measured during playback) TTS ducks to 25 % within 150 ms with no visual change; it stops within 200 ms of the first *admitted* words (≥ 2 words of interim text that are not fillers — "ok", "yeah", "mm", "alright" — or a control word); if nothing is admitted within 1.5 s (extended while interim text keeps arriving) the volume restores and nothing happened. |
| L18 | **Actions:** one predicted primary + ≤ 2 secondary + overflow, fixed slots, targets ≥ 44 × 44 px, ≥ 8 px apart. |
| L19 | **Earcons:** five outcome earcons ≤ 250 ms, quieter than speech, each paired with a visual; plus session open/close; plus an end-of-turn tick in audio-only mode, played only if no earcon or speech starts within 700 ms. Throttle only repeats of the same earcon (≥ 300 ms apart); a different earcon always plays. No other sounds. |
| L20 | **Picture follows sound:** a visual change tied to an audio boundary fires from the audio's *scheduled* start time corrected for output latency, landing within −45/+125 ms (bias late, never early). |

## 2. Focus model

Subjects: `inbox` → `email` (thread) → `draft` (inside an email); `inbox` → `batch` (bulk preview); `inbox` → `results` (search).

| Tier | What | Treatment |
|---|---|---|
| T0 center | The subject's card | Full contrast, the only elevated surface |
| T1 active detail | The ONE thing happening inside the card now: sentence being read · answer being spoken · draft being written · action in progress | Cyan 3 px side bar (70 %) and/or 16 % cyan tint. At most one T1. |
| T2 near periphery | Outcome slot (receipt / failure / pending send / preference saved) · the dock's caption · "Back to reading" | One onset, then still |
| T3 far periphery | Position, done count, attention toggle, End | Muted, never moves |
| hidden | Emails after their receipt expired; the transcript | Done list (✓ N), History |

**Displayed card ≠ app focus.** The app's focus (`navigate`/`focus` events) updates at once; the *displayed* card is swapped by the choreographer at the audio boundary (§7). Data for the new focus is ready before the swap.

## 3. Layout

### Phone (< 640 px)
```
┌ top strip 44 ────────────────────────────────────────┐ T3
│ ‹ 7 to go ›                       👁 Brief   ✓ 5   ✕  │
├ card (fills; 12 px side margin, radius 20) ──────────┤ T0
│ (M) Maya Chen                      9:14 AM · 2 msgs  │
│ December lab schedule + room change                  │
│ Thursday section moves to SC 304; writeups due 12th. │ gist (only if > 80 words)
│ ──────────────────────────────────────────────────── │
│ Hi all, a few updates before the last stretch …      │ body, elastic
│ ▶ Read · 1 min                          Earlier (1)  │
│ notes · draft (when present)                         │
│ ┌ outcome slot (overlay, 44) ─────────────────────┐  │ T2, only when present
│ │ ✓ Archived · Parth Nikumbh               Undo   │  │
│ └─────────────────────────────────────────────────┘  │
├ action bar 60 (card footer) ─────────────────────────┤
│ [ Archive ]  Reply   Snooze                      ⋯   │
├ dock 96 ─────────────────────────────────────────────┤
│ ⌨      • Listening                            ( 🎙 )  │ status line always; caption ≤ 2 lines appears under it
└──────────────────────────────────────────────────────┘
```
- **Top strip:** stepper (‹ previous, › skip) labelled with what is left in the queue ("7 to go" — never a number that can be confused with the done count); attention toggle labelled by its *effect* ("👁 Brief" / "🎧 Full", §10); "✓ 4" opens the Done list (this session's handled emails with Undo / Reopen, plus a Transcript tab); ✕ ends voice mode.
- **Outcome slot:** one 44 px row, flat (no shadow), sitting in a **constant 52 px inset** at the bottom of the card's scroll area just above the action bar (thumb reach; Gmail's convention) — the inset is always there, so nothing moves when the slot appears or expires. Holds one item by priority: **failure > pending send > receipt / saved preference**; a displaced item goes to the Done list. Dimming applies to its contents only (the surface stays opaque). A failure has Retry and ✕ (dismiss).
- **Dock:** fixed height. Left ⌨ (type), right the mic button, middle a text column: the **status line** (13/18, indicator + words, always present) and under it the **caption** (≤ 2 lines, 17/24: the tail of the user's live words, or an ephemeral agent line). The column is vertically centred; when a caption appears the status line rises with it (100 ms) — the only dock movement.
- No horizontal swipe on the card (OS back gesture).

### Desktop (≥ 1024 px)
- Left rail 264 px: "✓ 4 done" (collapsed list with Undo / Reopen), then **Queue**: the item in focus marked with a 2 px cyan bar, then upcoming (sender + subject, one line each); click focuses (fade-through 200 ms). Keyboard legend at the bottom.
- Center column max 720 px (body ≤ 66 ch): top strip, card, dock — same anatomy as phone.
- Desktop shows the done count only in the rail (not in the top strip).
- Keys: `E` archive · `R` reply · `S` snooze · `Space` read / pause · `J`/`K` next / previous · `Z` undo · `Esc` stop speaking · `/` type. A key or tap first completes any running transition, then acts on the card now displayed; every card action carries its explicit `threadId`.

### Tablet (640–1023): phone layout, card max 720 px, centered.

## 4. The email card (T0)

1. **Header:** avatar 36; sender 16/22 600; right "9:14 AM · 2 msgs" (13, muted); subject 20/28 600, ≤ 2 lines then ellipsis (tap expands); badges (unread dot, ★, 📎 n).
2. **Gist** (15/22 secondary): shown exactly when a gist is spoken — when the latest message is **> 60 words**. Source: `item.gist` (cached intro), else the brief's reason. While spoken it carries the T1 bar. For ≤ 60 words there is no gist line: the intro is "From <who> —" followed by the body read verbatim with the sentence tint in the card.
3. **Body (elastic):** the latest message as reader text (quotes and signature collapsed to chips). Takes all remaining space; shows the whole message when it fits (no fade); shrinks to ≥ 3 lines to make room for notes and a draft; fades at the bottom only when clipped. Tap = open the reading view and start reading (setting "Tap opens and reads aloud", default on).
4. **Read row:** "▶ Read · 25 s" (neutral icon; duration = words ÷ voice rate ÷ speed) and "Earlier (n)" (expands collapsed headers of earlier messages; tap one to show it inline). An images-only message shows "3 images · Original" instead of Read.
5. **Notes:** answers, explanations and summaries about this email, chronological: request line (13/18 muted, "You · who is Dana?") + answer (15/23 primary). More than 3 → older ones collapse ("2 earlier notes").
6. **Draft:** last block (nearest the action bar), T1 while being written. To + subject compact; body; status ("Draft · not sent" → "Sending…" → "✓ Sent"). Voice edits tint the changed words for 1 s.
7. **Inline states** for actions that keep the email in focus: "★ Starred" under the header for 1 s, then it becomes the badge. An archived email focused again (previous / reopen) shows "Archived · Move to inbox".

**Inbox card** (nothing open): "Inbox", counts ("4 need you · 9 FYI · 14 noise"), all needs-you rows (sender · one-line reason; tap = focus; each row takes the T1 bar while the agent speaks about it), primary **Start**, secondaries **Clean up noise**, **Waiting on (3)**.

**Batch card:** "Archive 14 newsletters?", rows, primary **Archive 14**, secondary **Cancel**; afterwards the receipt "✓ Archived 14 · Undo".

## 5. Actions (fixed slots: primary · secondary · secondary · ⋯)

| Context | Primary | Secondary | ⋯ |
|---|---|---|---|
| noise (has List-Unsubscribe) | Archive | Unsubscribe · Snooze | Reply, Star, Summary |
| needs you | Reply | Archive · Snooze | Star, Summary |
| FYI / unknown | Archive | Reply · Snooze | Star, Summary |
| not in inbox | Move to inbox | Reply · Snooze | Star, Summary |
| draft present | Send | Edit · Discard | Archive, Snooze, Star |
| agent offered something ("Archive the other 3 from Klarna?") | the offer ("Archive 3") | No thanks | — |
| inbox | Start | Clean up noise · Waiting on | Search |
| batch | Archive N | Cancel | — |

- Primary = tonal fill + 1.5 px light outline (≥ 3:1 against the card) + 600 weight; secondaries text-only. No prediction → nothing emphasized.
- An action triggered by voice shows on its button: pressed at once (L4), "Archiving…" only after 1 s.
- Read lives on the content; Skip lives in the stepper.
- **Tap while a turn is running:** the tap interrupts the turn (stops speech, drains the stream) and then runs; it never races it.

## 6. The dock

| State | Indicator | Status line | Caption | Right button |
|---|---|---|---|---|
| connecting | hollow ring | "Connecting…" (after 600 ms) | — | mic, disabled |
| listening | cyan dot, still | "Listening" (or a one-time hint, §13) | — | mic (cyan glyph) |
| hearing | 5 cyan bars from mic level | "Listening" | live words: interim muted, final primary | mic |
| thinking (> 1 s) | dot + sweep along the status line | "Thinking…" | the user's final words | ■ cancel |
| working (tool > 1 s) | dot + sweep | tool label, e.g. "Searching your mail…" | the user's final words | ■ cancel |
| speaking | static neutral speaker glyph | "Speaking" | ephemeral agent line only (§8.4) | ■ stop |
| reading | static neutral glyph | "Reading · 1:10 left" | — | mic |
| reading paused | hollow ring | "Paused · tap ▶ or say “go on”" | — | mic |
| muted | slashed mic, neutral | "Muted — tap to talk" | — | slashed mic |
| session paused | hollow ring | "Paused — tap to resume" | — | ▶ |
| reconnecting | hollow ring | "Reconnecting…" | — | mic, disabled |
| mic blocked | red slashed mic | "Microphone blocked · Fix" | — | red slashed mic |

- **Right button, one glyph = one meaning:** 🎙 = mic live, tap to mute; slashed = muted (mic only — audio and reading continue), tap to unmute; ■ = the agent is saying anything other than the email being read, or working — tap to stop/cancel; ▶ = the session is paused (idle auto-pause or End-of-session pause: mic and audio off), tap to resume; red slashed = permission problem.
- **Reading mode dock:** the text column is one line (status, or the tail of the caption while the user speaks) and a transport row replaces ⌨: `[1.0×] [⟲ sentence] [⏸/▶] [⟳ paragraph] … [mic]`. The card's action bar stays (Archive / Reply / Snooze remain tappable mid-read) **with no emphasized button** — ⏸ is the one emphasized control while reading. While the agent answers a question mid-read, the right button is ■ and the centre ▶ means "skip the answer and resume now".

## 7. Choreography

Tokens: `micro` 100 ms; `exit` 180 ms cubic-bezier(0.3,0,0.8,0.15); `enter` 260 ms cubic-bezier(0.05,0.7,0.1,1); `expand` 300 ms cubic-bezier(0.2,0,0,1); `fade` 150 ms. `ITEM_GAP` 450 ms of silence between emails.

### 7.1 "Archive it"
| t | Audio | Screen |
|---|---|---|
| end of turn | (audio-only: soft tick) | caption locks; Archive button pressed |
| ack segment starts (server `speak ack`, emitted right after the action is recorded) | earcon *done*; audio-only adds "Archived." | displayed card exits upward; receipt onset in the outcome slot; position → "5 of 12" |
| +120 ms | silence | next card enters with its header (from `item`; fallback: the client's list) and gist |
| ack end + 450 ms | next intro, always naming the sender ("From Maya Chen — …") because the screen may not be watched | gist (or body) takes the T1 bar while spoken |
| +1 s | | receipt → 70 % |
| +10 s | | receipt fades out (200 ms) |

- Intro not cached: the card enters with its header only; the intro fills the gist as spoken (first sentence; the rest becomes a note). No skeleton, no shimmer.
- **Rapid input** (keys, taps or voice in quick succession): each new action completes the running transition (L3); at most one earcon per 300 ms; intros wait for 800 ms without input.

### 7.2 Skip / previous
No earcon, no receipt. Skip: card exits left, next enters from the right, gap 300 ms. Previous: the reverse. If the previous email was archived it shows "Archived · Move to inbox".

### 7.3 Snooze
Earcon *snooze*; ack "Till Monday 8 AM." in both modes (the time is information). Exits upward. Receipt "Snoozed till Mon 8 AM · Undo".

### 7.4 Undo
Earcon *undo*. If the undone email is the one just left: the current card exits right and the undone one re-enters from the top; focus returns with its notes and reading place. Otherwise it goes back into the queue right after the current email, no focus change, receipt "Back in inbox · Parth Nikumbh". Spoken: Brief "Undone."; Full names it: "Undid the archive — Parth's email is back."

### 7.5 Read
| t | Screen | Audio |
|---|---|---|
| tap Read / body / "read it" | body expands in place into the reading view (300 ms); header compacts to a sticky line *outside* the scroll area: avatar 26 · "Maya Chen · 2 msgs" (13/18 600) / subject (14/18 secondary; tap shows it whole) · ⌄ collapse (leaves the reading view, stops audio, keeps the place as "Continue · 1:10 left"); a 2 px neutral progress line along its bottom edge; notes collapse into a "2 notes" chip | — |
| first audio (scheduled start − output latency) | sentence 1 tinted, paragraph side bar | reading starts at once — never "the gist or the whole thing?" |
| each sentence onset | tint moves (fade 150 ms); a class toggled on the DOM node, not React state | |
| follow | active sentence held at ~30 % of the visible area; scroll only when it passes 75 % or hides under the header (rAF, cancellable) | |
| user scrolls (touch / wheel / keys, not the `scroll` event) | following stops; audio continues; "Back to reading ↓/↑" pill appears only when the active sentence is off screen, arrow pointing to it | |
| tap a sentence while reading | a "▶ Read from here" chip appears at it; tap the chip to jump | |
| end | tint clears, "End of message" line; header expands back after 2 s; the agent says nothing | silence |

ElevenLabs: sentence tint from character alignment. Aura (no timestamps): paragraph tint + progress line in the paragraph's side bar (duration estimated from characters × calibrated rate, corrected once the audio has arrived).

### 7.6 Interrupting a read
1. Voice onset → duck (L17). Admitted words → stop. The interrupted sentence keeps a still grey tint + grey side bar (the **place marker**); the body dims to 75 %; the header stays sharp; status "Paused" ("Answering · paused" while the agent answers).
2. **Control words** (client-local, active only while the email in focus has a reading place **and** the reader is reading or paused): "wait / hold on / pause" → paused; "go on / continue / keep reading" → restart the marked sentence (the paragraph if paused > 5 min); "repeat that" → previous sentence; "skip this part" → next paragraph; "faster / slower" → speed preset; "stop" → end reading, marker kept; "start over".
3. **Question about the email** ("who's Dana?") → an **aside** opens *inside the body, right after the marked paragraph*: request line + answer revealed sentence by sentence (T1). The marked sentence stays at ~30 %. After the answer and 1 s with no voice activity at all (admitted or not; a filler adds 1.5 s): "Back to the email —" and the marked sentence restarts; the aside collapses to a one-line chip in place ("You asked: who's Dana? ›"), which is also saved as a note. No auto-resume if the answer asked the user something, led to an action, or the detour took > 2 turns / > 60 s → status "Paused · tap ▶ or say “go on”".
4. **Command that ends the read** (archive, snooze, skip, reply) → runs normally (§7.1); the reading place is kept and offered as "Continue · 1:10 left" if the email comes back.
5. **Discarded utterance / false barge-in** → resume silently from the marker.
6. Read audio never marks the agent's conversational turn as interrupted (no `interrupted.spokenText` from read audio).

### 7.7 Reply → draft → send
"Reply saying …" → (> 1 s) "Drafting…"; the draft block enters above the action bar (T1); action bar → **Send** · Edit · Discard · ⋯. Spoken: Brief "Send it to Parth?"; Full reads the draft, then "Send it to Parth?". Recipients are always spoken before a send, in both modes. (Model-added facts: v2, §18.)
"Send it" → earcon *sent*; the draft block dims to 70 %; the outcome slot is pinned to "Sending to Parth · Undo" (no countdown; a later receipt cannot displace it); while it is pending, "undo / stop / cancel / don't send" always cancel **the send** (never another action) and the draft returns with Send as primary; commit → "✓ Sent to Parth" (1 s, then the "Replied" badge); Archive returns as primary.

### 7.8 Question (not reading)
The final words become the note's request line at once; the answer reveals sentence by sentence as spoken (T1 bar, fading 200 ms after).

### 7.9 Failure
Outcome slot: "⚠ Couldn't archive Parth Nikumbh · Retry" (red icon + text, no fill). One automatic retry after 3 s. Persists across navigation until retried, dismissed or the email is handled. Spoken once, plainly: "Couldn't archive Parth's email — I'll try again." / "…still failing; it's on screen."

### 7.10 Focus by tap (queue, Done list, inbox rows)
Fade-through 200 ms; the server gets `focus_changed`; the intro follows after 450 ms.

## 8. Speech

### 8.1 What is said (supersedes VOICE-V3 §9.3 where different)
| Event | Brief (looking) | Full (audio only) |
|---|---|---|
| archive / skip / star the email in focus | earcon only | earcon + "Archived." (nothing for skip) |
| snooze | "Till Monday 8 AM." | same |
| undo | "Undone." | the real verb: "Undid the snooze — <who>'s email is back." (no re-introduction) |
| next email | "From <who> — <gist>." (> 60 words) or "From <who> —" + the body verbatim (≤ 60 words) | "Next, from <who> — …" same rule |
| send offer | "Send it to <who>?" | draft read aloud, then the same |
| after a voice revision | only the changed clause: "Now Wednesday 3–5. Send it?" | same |
| send confirmed | earcon *sent* only | earcon + "Sending to <who>." |
| failure | one sentence | "Couldn't archive Parth's email — I'll try once more." then, if still failing, "Still failing — say ‘retry’ later; it stays in your inbox." |
| action on an email *not* in focus | names it ("Archived the Klarna one.") | same |

User preferences (VOICE-V3 §9.7) override these ("don't say the title", "never say 'next'"), are saved, and are confirmed in the outcome slot ("Saved: no titles · Edit").

### 8.2 Earcons
*done* two short rising notes · *snooze* one soft low note · *undo* a quick downward glide · *sent* airy 200 ms · *error* low double tap. Session open/close: the existing connect/disconnect tones. End-of-turn tick: audio-only mode only. All scheduled through the same output path as speech (so they never collide with a sentence) at ~35 % of speech loudness.

### 8.3 Gaps
450 ms between emails after an ack; 300 ms after a skip; 1 s before "Back to the email —".

### 8.4 Where agent words appear
- **Persistent (in the card):** intros → gist; answers, explanations, summaries → notes; drafts → the draft block; read-aloud → the body itself.
- **Ephemeral (dock caption, fades 2 s after speech):** `speak` kinds `ack` and `canned`, and model text in a turn that ran an action (its outcome lives in the outcome slot).
- **Prompts awaiting an answer** ("Send it to Parth?") are spoken and appear as the primary button that answers them.
- Nothing already on screen is captioned again (failures, notes, gist).

### 8.5 Speed
Native vendor speed only (pitch-safe, VOICE-V3 §9.8). Presets 0.8 / 1.0 / 1.2 on every voice; 1.4 and 1.5 only on voices whose vendor supports them natively (Aura). An ElevenLabs speed change opens a new context from the current sentence rather than reconnecting. `playbackRate` is never used.

## 9. Reading model
1. One shared `read-plan` module (server + client): blocks (paragraph, list item, heading, table, image), sentences (one splitter, abbreviation fixes, cap ~200 characters) and a content hash. The server sends the plan when reading starts; the client owns playback (pause, resume, repeat, skip, speed, tap-to-jump) and reports its place in `voice.reading`.
2. Quoted history and signatures collapse to chips and are not read. Tables: "A table, 5 rows by 3 columns." Images: alt text or skipped; capped at 40 % of the viewport height. Links: their text.
3. "Read it" = the latest message. "Read the whole thread" = oldest to newest with "Message 3 of 20 — from Ana" separators; the header shows "3 of 20".
4. Long newsletters: ⟳ skips a paragraph; long-press ⟳ (or "next section") jumps to the next heading.
5. Resume after an interruption re-synthesizes from the marked sentence (220–400 ms). Optional later: keep the last ~8 s of audio + alignment for an instant resume.
6. Text source: the server's plan is authoritative (a list-opened card may hold only a snippet); if the client's text hash differs, the server copy wins.

## 10. Attention (supersedes VOICE-V3 §9.4)
- **Brief** (looking) only when the page is visible *and* there was a touch, scroll or key press in the last 30 s. Otherwise **Full** (audio only). At session start: Full, unless voice mode was opened by a tap in the last 30 s.
- Switches apply at the next item boundary, never mid-item.
- Interaction = touch, scroll, key press; on desktop also pointer movement and window focus.
- Manual override: the top-strip toggle, or by voice ("I'm looking", "I'm not looking"); it lasts until the page is hidden or 2 min pass without interaction.
- Safety does not depend on it: recipients are always spoken before a send; Full is the fallback when unsure.
- Headphones removed mid-read (where the platform reports it): pause reading with the marker.

## 11. Undo
- The server keeps a per-session **undo stack** (≤ 10 reversible actions, each ≤ 10 min old): archive, snooze, star, move, batch.
- Voice "undo" pops the latest (but while a send is pending, it cancels the send). Undo by name ("undo the Klarna one") is v2. Every undo is confirmed (§8.1); in audio-only it names the item.
- New constants (do **not** change `ACTION_UNDO_WINDOW_MS`, which text mode uses): `RECEIPT_MS` = 10 s (client), `UNDO_STACK_MAX` = 10, `UNDO_STACK_MAX_AGE_MS` = 10 min.
- The receipt shows for `RECEIPT_MS`; voice undo works beyond it within the stack's bounds. The receipt's Undo refused by the server → failure in the outcome slot (L7).
- "Undo" during a transition: complete the transition, then reverse it.
- Send undo stays `SEND_UNDO_WINDOW_MS` (5 s + speech grace); every spoken "five seconds" is built from the constant.

## 12. Tokens
- Colour (dark): `--bg-base #0d0d0d` app · card `#161616` · raised `#1d1d1d` · elevated `#252525` · text `#f2f2f2 / #c4c4c4 / #8e8e8e` · accent `#22d3ee` (dot/bars 100 %, side bar 70 %, tint 16 %) · failure `#f87171` · place marker: white 10 % tint, 38 % bar. No purple, green or amber in voice mode.
- Type (Sora): subject 20/28 600 · sender 16/22 600 · gist 15/22 · body 16/26 (desktop 17/28) · caption 17/24 500 · status 13/18 500.
- Radius 20 card, 12 blocks, 999 pills and buttons. 4-pt spacing. Targets ≥ 44 px.

## 13. Learning the commands
The status line carries one-time hints, each shown at most 3 times and only when idle: "Talk anytime — I'll keep your place" (first read); "Say “go on” to continue" (first pause); "Say “undo” to bring it back" (first archive); "You can say “snooze till Monday”". "What can I say?" answers with the commands for the current context.

## 14. Accessibility and implementation notes
- One `role="status"` (the status line); `aria-live="polite"` for finalized receipts, failures and notes; on focus change keyboard focus moves to the card heading (`preventScroll`).
- The sticky reading header lives outside the scroll container (Framer layout transforms break `position: sticky`).
- Elastic body measured in `useLayoutEffect`; no ResizeObserver → state → animation loops.
- Manual scroll anchoring when the header compacts (iOS Safari has no scroll anchoring).
- Rapid transitions use `useAnimate().complete()`, not stacked `AnimatePresence` exits.
- Dock above the iOS keyboard via `visualViewport`.
- `-webkit-box-decoration-break: clone` for the tint.

## 15. Edge cases
| # | Case | Rule |
|---|---|---|
| 1 | Three archives in a row | Each completes the previous transition; one receipt (the latest); "undo" pops the latest |
| 2 | Undo after moving two emails on | Stack; the undone email returns to the queue after the current one, no focus steal (§7.4) |
| 3 | Interrupt B's intro to archive B | Gist already on screen; intro stops; archive proceeds |
| 4 | Tap Archive while the agent speaks or a turn runs | Interrupt + drain the turn, then archive |
| 5 | New mail arrives while reading | Nothing moves; counts update silently |
| 6 | New message in *this* thread mid-read | Keep reading the pinned message; "2 msgs → 3" quietly; "New reply" chip at the end |
| 7 | Email archived elsewhere mid-read | Keep reading; actions answer "already archived"; badge |
| 8 | Images-only message | No Read; "3 images · Original"; the intro says "It's just three images." |
| 9 | Voice mode opened with a text-mode send pending | Carry it into the outcome slot ("Sending to Ana · Undo") instead of committing it silently |
| 10 | TTS falls back ElevenLabs → Aura mid-read | Restart the marked sentence on Aura, paragraph highlight from then on, one notice in the status line, speed kept (clamped to the new voice's range) |
| 11 | Desktop tab hidden mid-read | Keep reading; feed TTS from audio events, not timers (timers throttle to 1 s) |
| 12 | Two devices or tabs in voice mode | Per-user voice lease: the newer one takes it; the older pauses with "In use on another device" |
| 13 | "Go on" when nothing is being read | Local commands are off; the server is told "no read in progress" so the model does not restart a read |
| 14 | "Undo" during the 450 ms gap | Complete the transition, then reverse |
| 15 | Read tapped on a list-opened card (snippet only) | Wait for the server plan; "Loading…" only after 1 s |
| 16 | Long text without punctuation | Sentence cap ~200 characters |
| 17 | Phone call / Siri takes the audio | Pause with the marker; "Paused · tap ▶" |
| 18 | Very long subject or sender | 2 lines / 1 line then ellipsis; tap the header to expand |
| 19 | One-line email | No gist; the intro reads it whole |
| 20 | Thread of 20 messages | "Earlier (19)"; whole-thread read with separators |
| 21 | Draft already in Gmail before the session | Draft block on focus ("Unsent draft"), primary Send |
| 22 | Keyboard open on phone | The dock becomes the input row above the keyboard; the action bar hides |
| 23 | Inbox empty | "You're all caught up"; nothing emphasized |
| 24 | TTS socket lost mid-read | Marker kept; "▶ Continue" after reconnect |
| 25 | Noisy street | Duck-then-commit (L17); Settings "Interrupt by voice" off mutes the mic during reading (then only taps / AirPods stem control) |
| 26 | AirPods stem press | Media Session play/pause → pause/continue reading or stop speaking (verify on iOS web; native remote commands in the shell) |

## 16. Changes to VOICE-V3 §9 (server) and the client contract
1. **Build §9** (attribution, `speak ack` as its own segment, `item`, speech policy, VoiceStyle + `set_voice_preference`, card actions in `/api/agent/action`, native Aura speed). Event order for an action on the email in focus: `tool_started → action → speak{ack, earcon} → focus/navigate → item → tool_finished → intro`. The ack is emitted right after the action is recorded; `item` comes from the thread already fetched; the model's hint becomes "do not confirm the action".
2. `ItemHeader` gains `category?`, `hasUnsubscribe?`, `wordCount?` (latest message), `inInbox`, `hasDraft?`.
3. Undo stack (§11) and refocus rule (§7.4); `RECEIPT_MS` 10 s is client-side; strings built from constants.
4. Attention (§10): the client sends `voice.attention` with each turn, computed from interaction; server policy per §8.1.
5. Reading: `read_email_aloud` → "start reading": a `reading` event `{threadId, messageId, plan, hash, startAt}`; drop the 40-part window and `KEEP_READING_LINE`; turns carry `voice.reading {threadId, messageId, block, sentence, state}` and the model is told "the user is listening to paragraph N; answer briefly, the app resumes by itself"; the "keep reading" reflex resumes from the reported place.
6. Read audio never sets `pendingInterrupted`.
6a. **Card actions** (taps, keys) go through `/api/agent/turn` as a `card_action` event turn under the session lock (not `/api/agent/action`, which has no lock and cannot introduce the next email); `undo_send` keeps its fast path. Retry = the client re-sends with `retry: true`.
6b. **"It" = what Greg saw:** every turn carries `voice.displayedThreadId` captured at the start of speech; pronouns resolve to it, not to a focus the screen has not shown yet.
6c. **Voice queue is server-owned** (`queueSource: 'voice'`): handled emails are flagged, not removed, so previous/undo can find them; the client stops re-sending its own list each turn.
7. Ephemeral vs persistent by kind (§8.4), not by word count.
8. Earcons: five outcome earcons + open/close + audio-only tick; no other per-turn sound (remove tool-start and draft-ready sounds).
9. `ItemHeader` also needs `latestMessageId` and `gist?`; mute = `capture.mute` only (never `pause()`, which shuts TTS down).

## 17. Acceptance checks
1. Archive: ≥ 350 ms of silence between the ack/earcon and the next intro; the next card's sender and subject visible before its first word; the previous email visible only as a receipt; receipt at 70 % by ~1 s and gone at 10 s.
2. Every scenario screenshot: ≤ 1 emphasized button, ≤ 1 T1 element, cyan only on live things.
3. Reading: header identity always visible; highlight never ahead of audio (measured on desktop Chrome and iPhone Safari); following keeps the sentence in the 25–75 % band; manual scroll detaches; the pill appears only when the sentence is off screen.
4. Interrupt with a question → aside → "Back to the email —" → resumes at the marked sentence's start; the aside collapses to a chip; the note is saved.
5. False barge-in (recorded *nearby speech* and street noise) → duck and restore; no pause, no caption.
6. Idle frames 1 s apart are pixel-identical outside the dock indicator.
7. Reduced motion: no transforms.
8. Screenshots at 390×844 and 1280×800 pass review (no overlap, AA contrast, 44 px targets).

## 18. v1 scope (after round 2)

**In v1 (core):** everything in §§1–17 except the list below. In particular: item-centric card + dock + outcome slot + action bar; choreography with ack/gap/earcons; Brief/Full attention with hysteresis; undo stack + refocus; reading view with sentence highlight (ElevenLabs) or paragraph highlight (Aura), follow/detach, transport, control words, question aside, resume at the marked sentence; duck-then-commit; card actions as event turns; server-owned voice queue; voice preferences (free-text instructions + confirmation/intro modes, `set_voice_preference`) — Greg asked for this explicitly; native vendor speed (0.8 / 1.0 / 1.2).

**Deferred to v2:** model-added facts (underline + spoken clause); Media Session / AirPods stem control (iOS routes the stream-fed `<audio>` like a call — verify on a device first); headphone-removal detection beyond treating the `<audio>` element's `pause` / context `interrupted` as an interruption (that part is v1); speeds 1.4 / 1.5 and time-stretch; two-device lease; undo by name; whole-thread reading niceties ("Message 3 of 20" header; v1 reads with simple separators); long-press next section; tap-to-jump "Read from here"; rich read blocks (headings, tables, alt text — needs an HTML parser; v1 = paragraphs + "3 images"/attachment lines); instant resume from kept audio; carrying a text-mode pending send into voice mode (v1: voice mode opens after the send commits, showing "Sending…" first); batch card and "agent offered something" primary in voice mode (existing behaviour stays); mid-read vendor switch notice (v1 just restarts the marked sentence on the fallback voice).

## 19. Build plan

**C0 — contract commit (server engineer, first, before anything else):** `src/lib/agent/types.ts` (ItemHeader additions; `reading` event with `ReadPlan` + `startAt` + `reason`; `action.undo {id, expiresAt}`; `undone {undoId, threadIds, refocused}`; ack text may be empty when an earcon is set; `CardActionKind` + `'undo'`; `UNDO_STACK_MAX`, `UNDO_STACK_MAX_AGE_MS`), `src/lib/voice/contract.ts` (`VoiceTurnEvent` + `'card_action'`; `CardAction`; `ReadingReport`; `VoiceTurnExtras.reading`, `.cardAction`, `.displayedThreadId`; `RECEIPT_MS`), new isomorphic `src/lib/agent/read-plan.ts` (`buildReadPlan`, `planHash`, `step`, `wordsFrom`; paragraphs + attachment lines; sentence cap 200 chars) with golden tests, and `scripts/voice/fixtures/contract/*.json` event sequences (archive with intro cached / uncached / last email, skip, snooze, undo with and without refocus, read start + resume, tapped archive, failure + retry). Both workstreams test against these fixtures.

**Server (S1–S6):** S1 attribution + ack right after `recordAction` + `item` + intro as its own segment + "do not confirm" hint (update test-brain event-order assertions); S2 speech policy table + attention + constants-built strings + recipients in the send question + VoiceStyle / `set_voice_preference`; S3 `card_action` event turns with targeted tool variants; S4 undo stack + refocus + server-owned voice queue; S5 reading (`reading` event, `voice.reading` in the state block / read cursor / "keep reading" reflex, drop the 40-part window); S6 native Aura speed in grants.

**Client (C1–C6), new UI behind a flag until C4 is done:** C1 audio primitives (master gain + duck, reserved silence, scheduled earcons in the playback graph, utterance break on ack / thread change, boundary callbacks from scheduled start times, output-latency provider, read audio excluded from "heard", `playbackRate` pinned to 1); C2 item-centric reducer (cards by thread, ephemeral by kind, `RECEIPT_MS` timer, failures persist, slot priority); C3 choreographer + new screen (card, dock, outcome slot, action bar; card actions after interrupt-and-drain ≤ 1.5 s; pressed state from the pure `matchReflex`; attention tracker; `displayedThreadId`); C4 reading controller (plan rendering with sentence ids, class-toggle highlight, follow/detach, transport, control words, place reports, aside, resume by re-synthesis, ElevenLabs speed via new context); C5 duck-then-commit (worklet onset + engine); C6 polish (remove per-turn sounds, one-time hints, Done list, reduced motion, `visualViewport`).

**Gate:** both pass the shared fixtures → merge → full test suites → mock E2E with screenshots at 390×844 and 1280×800 → live E2E on real vendors → independent review.
