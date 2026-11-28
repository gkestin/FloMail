# FloMail voice mode v2 — documents and the conversation lane (draft 1, 2026-11-28)

Amends `docs/VOICE-UX.md` (and the UI parts of `docs/VOICE-TOOLS.md`). Prototype: `docs/voice-ux/prototype-v2.html` (`?sheet=phone`, `?sheet=phone&only=drafting,draftready,draftedit,draftread,sending,sent`, `?d=desktop&s=answer|reading|draft`). **Where this file and VOICE-UX/VOICE-TOOLS disagree, this file wins.** Laws L1–L20 of VOICE-UX still hold unless changed here.

## 0. Why v2 (Greg's review of the built v1, 2026-11-28)
The v1 screen put three voices in one container with one look: the sender's email, the assistant's words (summary between the subject and the body; answers appended under the body) and Greg's words (at the bottom dock). Result: he could not tell what was AI-generated, whether the summary was part of the email, or where to look; only read-aloud was highlighted (the summary and answers had a one-line bar); and the whole email stayed equally bright while others talked. What he liked and keeps: the queue on the side, tap-to-open with an automatic intro, item containers, the highlight idea.

## 1. Principles (new, ranked above the v1 laws)
- **P1 Provenance.** Every piece of text on screen has one visible author: the **sender** (the email), **you** (your words, your draft) or the **assistant**. Authors never share a surface without a label. AI text never sits inside or between parts of an email.
- **P2 Documents are shown once.** Content — an email, a draft, a web page, a list of search results — appears exactly once, as a document in the document area. The conversation never repeats it; it refers to it in one line ("Drafted a reply", "Read Maya's email").
- **P3 The conversation has one place.** Everything said — your words, the assistant's summary and answers, one-line notes of what was done — lives in the **lane**, in time order, newest nearest the mic. Your words appear where the reply will appear, so the eye stays put.
- **P4 One highlight for "being spoken".** Whatever is being spoken — a summary, an answer, an email or a draft read aloud — carries the same sentence tint (cyan 16 %) wherever it lives. Nothing spoken is un-highlighted; nothing un-spoken is highlighted.
- **P5 Focus follows the sound.** While someone is talking (you, or the assistant in the lane), the lane is the bright surface and the document body steps back (≈ 42 % opacity; the document's identity line stays full contrast). While a document is being read aloud, or nobody is talking, the document is bright and the lane is quiet.
- **P6 Calm.** One accent (cyan = live), no glows, one onset per change, nothing moves that does not need to (VOICE-UX L2, L3, L10–L13).

## 2. Layout
### Phone (< 640 px)
Top to bottom: status bar · **top strip** (‹ N to go ›, Brief/Full, ✓ N, ✕) · **document card** (flex; email, draft, results or page; its own action bar at its foot) · **lane** (8 px gap; collapsed 48 px one line, expanded content-sized up to 45 % of the screen, internally scrollable) · **dock** (76 px: ⌨, status line, mic; while reading: the transport) · home indicator.
### Desktop (≥ 1024 px)
Three columns: **queue rail** 240 px (✓ N done, Queue, key legend) · **document column** (top strip, document card, max body width 66 ch) · **lane column** 380 px (the lane fills the height, turns anchored to the bottom; the dock sits at the bottom of this column, under the lane). The lane never collapses on desktop; it is quiet (no live border, older turns muted) when nobody is talking.
### Tablet: phone layout, document max 720 px.

## 3. The document area
- **Email document:** identity line (avatar, sender, time · N msgs, recipients summary "to you + 23 others"), subject, body (rendered by the email renderer — owned by the rendering workstream; this design only places it), Read row ("▶ Read · 1 min", "Earlier (n)"), action bar. **No AI text inside.** The v1 gist line is removed from the card.
- **Draft document** ("Your reply · draft", To/Cc/Subject, body, its own action bar Send · Edit · Discard · ⋯). While a draft is open, the email folds to a one-line header above it: "Replying to Maya Chen · December lab… · Show email" (tap expands the email in place; the draft stays). Voice edits mark the changed words for 1 s (white 14 % tint, not cyan — cyan is "being spoken"). Sending: the draft dims to 45 %, its footer becomes "Sending to Maya… · [Undo]" (44 px button, no countdown); commit → the draft folds away, the email returns with a "Replied" mark.
- **Results document** (search, catch-up): as in VOICE-TOOLS §3.5 / §14.8, but the row being spoken uses P4's tint (not only a bar).
- **Page document** (a web page): as VOICE-TOOLS §4.3, shown in the document area; "back" returns to the email.
- **Inbox document** (nothing open): as VOICE-UX §4.
- **Reading mode** (any document read aloud): identity compacts to the one-line header with a progress line; sentence tint + paragraph bar; follow/detach; place marker on interruption (VOICE-UX §7.5–7.6 unchanged except where the aside was — see §5).

## 4. The lane
### 4.1 Items (in time order; newest at the bottom)
| Item | Look | Spoken? |
|---|---|---|
| **Assistant turn** | small waveform mark + label "Assistant" (or "Assistant · summary" for the intro of an email); text 15/23 primary; muted once older | yes — tinted sentence by sentence while spoken |
| **Your turn** | right-aligned bubble (#262a2e), label "You"; while you speak: live words (interim muted), 1.5 px cyan inner outline, 4 cyan level bars beside "You" | — |
| **Note** (one line, muted, waveform mark) | what was done to a document, never its content: "Drafted a reply · above", "Updated the draft · Tuesday → Wednesday", "Read Maya's email", "Opened weather.gov", "Found 3 from Maya · above" | no (Full mode may speak a short form — VOICE-UX §8.1 decides) |
| **Receipt line** | "✓ Archived · Parth's email · Undo" — full for 1 s, then 70 %; Undo until RECEIPT_MS (VOICE-UX L9, §11) | earcon (+ Full words) |
| **Failure line** | "⚠ Couldn't archive Parth's email · Retry · ✕" — pinned at the top of the lane until resolved (L7) | one sentence |
| **Pending line** | "Unsubscribing from Klarna · Undo" (pinned at the top of the lane until it commits); a pending *send* shows its Undo on the draft and a note in the lane | — |
| **Sources row** (under a web answer) | "w1 weather.gov · today  w2 weather.com · 2 h" (tap opens the page document) | no |
| **Email divider** | when the email in focus changes: a thin divider with the new email's sender + subject (one line); everything above it belongs to earlier emails and is muted | — |
| **"Thinking" sweep** | 1 px sweep where the next assistant turn will appear (after 1 s) | — |

The lane header "About this email" from the prototype is the first email divider.

### 4.2 States
- **Live** (you speaking, assistant thinking or speaking): lane border #2b3437, document body dims (P5).
- **Quiet** (nobody talking): document bright again 1.5 s after speech ends; the lane keeps showing the last exchange (not live) so you can still read the answer.
- **Collapsed** (phone only): one line showing the latest assistant line or note, with a chevron. The lane collapses when reading starts, when you tap the document, or when you scroll the document; it expands when anyone starts talking, when an email's summary starts, or when you tap it. Expanded, it shows the current email's turns (older emails collapse behind "Earlier ›").
- **Reading:** collapsed to "Reading Maya's email · 1:10 left" (phone); desktop lane quiet with that line as its newest note.

### 4.3 What goes where (replaces VOICE-UX §8.4)
- Email intro / gist → **assistant turn "Assistant · summary"** in the lane (never in the email). Short emails (≤ 60 words): the intro is "From Maya —" then the **email itself is read** (document tinted); the lane gets a note "Read Maya's email".
- Answers, explanations, summaries asked for → assistant turns.
- Acks ("Archived.") → receipt lines; no separate assistant turn.
- Model text in a turn that ran an action → the note/receipt for that action (not a turn), unless it asks a question (then a turn).
- Prompts awaiting an answer ("Send it to Maya?") → an assistant turn, and the matching primary button in the document's action bar.
- Read-aloud of a document → the document is tinted; the lane gets one note.
- The dock no longer shows captions; its status line still names the state (Listening · Thinking… · Speaking · Reading · 1:10 left · Muted …).

## 5. Interruptions
- **Mid-read question:** the document keeps the grey place marker and dims; the lane expands (phone) and shows your words and the answer; after the answer and 1 s of quiet, "Back to the email —" is the last tinted words, the lane collapses, and the document resumes at the marker. (Replaces the v1 aside inside the email body — the email stays the sender's.)
- **Barge-in on an assistant turn:** the cut turn ends with "—" and stays (muted); your words begin the next turn.

## 6. Choreography deltas (VOICE-UX §7)
- **Next email (archive):** card exit/enter as before; the lane gets a receipt line ("✓ Archived Parth's email · Undo") then an email divider for the new email, then the "Assistant · summary" turn, tinted as spoken; the document body is dimmed while the summary plays and brightens when it ends.
- **Draft:** while writing, the email stays (dimmed), your words are in the lane with the sweep; when the draft exists, the email folds to its header line (exit 180 ms) and the draft card enters (260 ms); note "Drafted a reply · above"; then the question turn.
- **Web answer:** the answer is an assistant turn with a sources row — the v1 answer sheet is removed; "open the first one" → page document.

## 7. Removed from v1
The gist line inside the card · notes appended inside the card · the reading aside inside the email body · the answer sheet · the dock caption · the outcome-slot overlay inside the card (its contents move to lane lines; a pending send's Undo moves to the draft footer).

## 8. Accessibility
The lane is an `aria-live="polite"` log (`role="log"`); turns carry their author in text ("Assistant:", "You:") for screen readers; the document keeps `role="article"`. Keyboard: `L` focuses the lane, `D` the document; existing shortcuts unchanged.

## 9. Acceptance checks (add to VOICE-UX §17)
1. No AI-authored text inside any document in any state (DOM check: nothing from `speak`/`assistant_text` lands inside the document element).
2. Every spoken string has a tinted sentence on screen at the moment it is heard (summary, answer, read-aloud), never ahead of the audio.
3. While a turn is live, the document body's opacity is ≤ 0.5 and the identity line's is 1.
4. Your live words appear in the lane, never in the dock; the reply renders below them in the same lane.
5. A draft's text appears once on screen (not in the lane).
6. Phone 390×844 and desktop 1280×800 screenshots for: intro, quiet, hearing, thinking, answer, reading, interrupt, drafting, draft ready, draft edit, draft read, sending, sent, results, web answer + sources, page, catch-up, receipt + undo, failure, pending unsubscribe.
