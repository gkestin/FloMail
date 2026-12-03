# FloMail voice mode v2 — documents and the conversation lane (draft 2, 2026-11-28)

Amends `docs/VOICE-UX.md` (and the UI parts of `docs/VOICE-TOOLS.md`). Prototype: `docs/voice-ux/prototype-v2.html` (`?sheet=phone`, `?sheet=phone&only=drafting,draftready,draftedit,draftread,sending,sent`, `?d=desktop&s=answer|reading|draft`). **Where this file and VOICE-UX/VOICE-TOOLS disagree, this file wins; §10 (critique round 1) overrides §§1–9.** The prototype predates §10. Laws L1–L20 of VOICE-UX still hold unless changed here.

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

## 10. Draft 2 decisions (critique round 1: UX + engineering; override §§1–9)

**Geometry (phone) — nothing jumps**
1. Fixed rows: top strip · **document card** (fills; never resizes) · **action bar** (fixed row of the document in focus, directly above the dock) · **dock**. The **lane is an overlay** anchored to the bottom edge of the document card: collapsed = one 48 px line (the card keeps 56 px of bottom padding so nothing is hidden); expanded = grows *upward* over the (dimmed) document body, max 50 % of the card's height, internally scrollable. The action bar and the dock never move.
2. While the lane is expanded, a tap on the document body brings the document forward (lane collapses, dim lifts). **Reading starts only from the Read control** ("▶ Read · 4 min", now in the document's identity line) or by voice; the body itself is not a read button.

**Provenance**
3. Label every AI line **"AI"** ("AI summary" for intros, "AI · web" for web answers), including the collapsed line. Your lines are labelled **"You"**. No bubbles: all lines left-aligned, label above text; your live line carries the cyan level bars and a 1.5 px cyan left rule while you speak.
4. The draft is labelled **"Draft reply · by AI from your words"** until you edit it by hand or send it (then "Your reply"). (Marking AI-added phrases: later, needs server support.)
5. Answers built from other emails show **mail source chips** under the answer ("Dana Ortiz · Sep 4 ›"), derived from the read-only tools that ran in that turn (threads other than the focus); tap opens that email.

**One outcome row**
6. Receipts, failures and pending items (unsubscribe; a pending send once its draft is off screen) live in **one outcome row pinned at the top of the lane**, rendered even when the lane is collapsed (collapsed lane = outcome row + latest line). Priority as VOICE-UX: failure > pending > receipt. The lane log keeps a muted one-line record of each. A pending send's Undo stays on the draft footer while the draft is on screen.
7. Fast triage merges receipts: "✓ Archived 3 · Undo last".

**Collapse rules (phone)**
8. An intro summary collapses 1.5 s after it is spoken. An **answer to your question stays expanded until you act** (tap, speak, or the focus changes). The current email's turns never fold (the lane scrolls and follows the sentence being spoken). Older emails' groups fold behind "Earlier ›" on phone; muted on desktop.
9. While reading, the collapsed line shows the **last AI line**; the reading status ("Reading · 1:10 left") is in the dock.

**Dimming (P5)**
10. Phone: document body to **0.6**; desktop: **0.85**. Never dimmed: the identity line, the place marker, any highlighted sentence. Dim only for admitted user words (≥ 250 ms debounce) or an AI lane item audibly speaking; "thinking" dims only after 1 s; an earcon-only reflex never dims; a discarded utterance restores at once; brighten 1.5 s after the last audible lane item (one timer). **Sending is shown by the draft footer only — no dim.** When the lane overlays the body mid-read, the document scrolls so the place marker stays visible above the lane.

**Everything spoken is on screen (P4, tightened)**
11. Every spoken string is either document text (tinted where it is) or a lane line (tinted while spoken): Full-mode acks tint their receipt line ("Archived" in it); fillers ("One sec — searching the web.") are short-lived AI status lines, tinted, then muted; model text is always an AI turn (never silently converted into a note). **Notes are for unspoken events only** (what was done to a document in Brief mode).
12. **Short emails (≤ 60 words):** the server speaks "From Maya —" as the intro, then starts a normal read (`reading`, reason `'intro'`) so the email is read **in the document with sentence tint** (reading mode), and the lane gets the note "Read Maya's email". (Server change.)

**Dividers and subjects**
13. A divider shows the subject it opens: avatar + sender + subject for an email; "Search · Maya · lab"; "Web · weather"; created when that subject gets its first lane item; an email that got no audio (fast triage) gets no divider. Returning to a subject adds a "back to …" divider and unfolds its earlier group (phone).
14. Unrelated questions while an email is open are labelled on the turn: "AI · web" / "AI · side question" — never filed as "about this email".

**Desktop**
15. Unspoken summaries (rapid input) appear muted and untinted; nothing animates in the lane except the newest line's onset. The dock's reading status does not wrap (ellipsis).

**Smaller**
16. Notes are tappable (they jump to what they refer to) — no layout words like "above". Draft-read mode: no emphasized button except ⏸. "Sending…" uses a clock icon, not a check. Voice edits keep their marks until the next edit or the send. The folded email header keeps the message count.
17. Screen readers: the lane is `role="log"`; only finished lines are announced (`aria-busy` while streaming).
18. Acceptance check 2 allows the Aura (estimated) path a turn-level tint instead of sentence-level.

**Server additions (small, additive)**
19. `assistant_text.purpose?: 'intro'` on the model step that introduces a newly focused email (replaces the client's guess); `tool_finished.note?` — a short lane line for an action on a document ("Updated the draft · Tuesday → Wednesday", "Found 3 from Maya"); short-email intros per 12.

**Build (one engineer, riskiest first, behind a `voiceUiV2` setting until M9; e2e-focus keeps running on v1 meanwhile)**
M1 `voice.lane` model + selectors alongside the old fields (new `14-lane` tests replaying the contract fixtures) · M2 `activeRange` + lane line component (tint from the reveal store; turn-level on Aura) · M3 the live signal + dimming (pure timeline tests: earcon-only reflex, barge-in, quiet) · M4 the v2 layout (document area with an `EmailBody` seam for the rendering workstream, overlay lane, fixed action bar + dock; desktop three columns) · M5 interruptions (no aside; answers in the lane; marker visible) · M6 draft document (`voice.sending` kept in the reducer, `card.replied`, standalone new-email draft) · M7 outcome row + merged receipts · M8 web answers + sources + mail source chips; remove the sheet · M9 flip the default, migrate e2e assertions (`vf-lane-*`, `vf-pin`, `vf-draft-footer`), delete gist/notes/sheet/ephemeral, screenshots of every state in §9.6.

## 11. Draft 3 decisions (critique round 2; override §10) — build spec
1. **Outcome row position:** fixed at the lane's **bottom edge, directly above the action bar**, in both collapsed and expanded states; the lane's content grows above it, so Undo never moves. A failure and a pending item can show together (two rows max); receipts never displace either.
2. **Short-email intro read:** the email is highlighted **in place** — no header compaction, no transport (the dock shows ■ as when speaking); the document body switches to the read plan's text (same words, sentence spans) for the read. "From Maya —" counts as part of the read: no dim, no separate AI turn; the lane gets the note "Read Maya's email".
3. **Source chips** only for threads whose content entered the model's context in that turn (get_email / passages of a thread other than the focus) — not every search row; at most 3.
4. **One record per action:** keep the server's "do not confirm the action" hint; if model text still arrives in a turn that produced a receipt and it is a short ack (≤ 6 words, no "?"), tint the receipt line while it is spoken and do not add an AI turn. Anything longer or with a question stays an AI turn.
5. **AI-added phrases in drafts (do it if the build allows, last milestone M10):** `prepare_draft`/`update_draft` take `added?: string[]` (phrases the user did not say); the server keeps only exact substrings of the body; the draft shows them dotted-underlined until the user edits or sends; Full mode speaks them in one clause before "Send it?".
6. The collapsed lane plus an outcome row is ~92 px over the faded body bottom; accepted (no reflowing padding).
7. For the rendering workstream (not this build): in voice mode, dark-adapt light HTML newsletters so a dimmed body is not a grey slab.

## 12. The flow model — what is shown, heard and kept, step by step (draft 4; overrides §§1–11 where they differ)

Greg, after reviewing the direction: many equally prominent things on screen confuse; if the summary is being heard, the full email shown beside it (even in grey) competes with it; context like who sent it and the subject should stay; the rest should be one step away, shown when asked for by voice or tap. Decide from the psychology of someone moving through email: what they have just decided to look at, what is already in short-term memory, what each step needs to be enough for.

### 12.1 Fundamentals this follows
- **One entry point.** The eye needs a single most-prominent thing to land on; equal prominence forces a search (visual hierarchy). At any moment exactly one block is prominent: the thing being spoken, or the thing the user chose to look at.
- **Hear one text, see that text.** When narration and on-screen text are the same, highlighting the narrated words helps (signalling); showing *different* text while narrating — the full email under a spoken summary — competes for the same verbal channel and lowers comprehension (redundancy / split-attention). While the summary plays, the only body text on screen is the summary.
- **Gist first, depth on demand (progressive disclosure, information scent).** Triage decisions are made from who + what + the ask; most emails never need a full read. Identity (sender, subject, thread size, recipients) is the strongest scent and always stays; the summary is the second layer; the body is the third, one tap or one phrase away.
- **Short-term memory is short.** Something just heard is held for seconds; after that, a recognition cue beats recall. So the summary stays (muted) as the user's external memory until they move to something else; then it contracts to one line, still one tap away — never deleted, never re-spoken unless asked.
- **User-initiated change may be big; system-initiated change must be small.** Opening the email, starting a reply, or showing results may transform the stage; things the system does on its own (a summary arriving, a receipt) are one onset in a known place.
- **Each step must be enough.** After the summary, everything needed to decide is in reach without looking for it: the actions for this email, "Show email", "Read it", and the mic.

### 12.2 Structure: identity card + one stage
Every email view has an **identity card** (always visible: avatar, sender, time, "N msgs", "to you + 23 others", category chip when known) and **one stage** under it. The stage shows exactly one of:
- **the conversation** (the lane: AI summary, your words, answers, notes) — the default for an email that has a summary;
- **a document** (the email body, a draft, a page, results) — when the user asks to see or hear it, or when the email is short enough to be its own summary.
When a document holds the stage, the conversation becomes the overlay lane (phone, §10–11) or the side column (desktop). The action bar and dock stay fixed (§10.1).

### 12.3 States of one email visit
| State | Stage | Visible besides the identity card | Heard | Kept afterwards |
|---|---|---|---|---|
| **A. Arrival** (first visit, email > ~60 words) | conversation | "AI summary" block — large, the only body text, tinted sentence by sentence as spoken; under it two quiet affordances: "Show email · 2 min" and "▶ Read it"; action bar with the predicted primary | "From Maya — <summary>" | the summary stays, untinted (external memory) |
| **B. Short email** (≤ ~60 words) | document | the email body itself (it is as short as a summary), read in place with the tint (§11.2); no AI summary | "From Parth —" + the email | the email |
| **C. Show email** (tap or "show me / let me see it") | document | the body (sender's text, full contrast); the summary contracts to a one-line chip at the top of the stage: "AI summary · Maya's update for the lab… ›" | nothing | chip |
| **D. Read it** | document, reading mode | as C, with the reading highlight and the transport; identity compacts only on scroll (sticky) | the email | the place (marker) |
| **E. Ask** (a question in A) | conversation | your words, then the answer (tinted while spoken) appear under the summary; the summary contracts to its one-line chip above them | the answer | answer stays until you act |
| **E′. Ask** (a question in C/D) | document | lane overlay (phone) / side column (desktop) with your words + answer; body dims (§10.10); place kept | the answer | answer in the lane |
| **F. Reply** | draft document | identity becomes "Replying to Maya · subject · N msgs · Show email"; summary chip available; lane for the exchange (§10, D-states) | "Send it to Maya?" | draft |
| **G. Revisit** (previous, undo, reopen, queue click on a seen email) | as last left | if the body had been shown → C; else the summary contracted to one line + "Show email"; earlier exchanges behind "Earlier ›" | nothing in Brief; "Back to Maya's lab update." in Full | — |
| **H. Noise / newsletter** | conversation | one-line summary + the predicted action (Archive / Unsubscribe) | "From Klarna — a sale; nothing for you." | — |

Lists (inbox brief, catch-up, search results) are documents; their rows already carry one-line gists; the row being spoken is tinted.

### 12.4 Desktop
Same model: the main column holds the identity card and the stage. In A/B/E/G/H the stage is centred (max 66 ch). When a document takes the stage **and** a conversation exists, the conversation moves to a 380 px side column (user-initiated change); when there is no conversation yet, no side column is shown. The queue rail stays on the left.

### 12.5 What changes from §10–11
- The email body is **not shown by default** for emails with a summary (A, H); it is one tap/phrase away ("Show email", "Read it"). The Read control moves from the identity line to the affordance row under the summary (and stays in the document view's header once the body is shown).
- The lane is the stage in A/E/H/G, so on phone it is not an overlay there — it sits directly under the identity card (the eye path is identity → summary). It becomes the overlay only when a document holds the stage.
- Dimming applies only when a document holds the stage and the conversation is live (E′, D-interrupt).
- "Show email" is the label of the expand affordance (not a chevron) — it says what you get.

### 12.6 Details from the prototype pass
- The conversation stage is **content-sized** (no large empty bordered box); the space under it stays plain background; the action bar stays fixed.
- **Shown once applies to the summary too:** on desktop, when the conversation is in the side column, the summary lives there and the document shows **no** summary chip; the chip appears only where the conversation is not visible (phone with the lane collapsed).
- The desktop lane follows §10.3 (labelled lines, no bubbles); the dock's reading status never wraps.
- Prototype states for this section: `?sheet=phone&only=fa,fa2,fe,fc,fb,fg`, `?d=desktop&s=fa|fc`.

### 12.7 Draft 5 decisions (critique of §12; override §12 where different) — build spec
1. **One-tap verification (automation bias).** Every summary sentence carries a pointer to the passage it rests on (the summarizer returns, per sentence, an exact quote from the email; pointers whose quote is not an exact substring are dropped). Tapping a summary sentence — or saying "where does it say that?" — shows the email scrolled to that passage, marked with a white 14 % tint (not cyan, which means "being spoken"); on desktop, hovering a sentence marks the passage. Numbers, dates and names in summaries are copied from the email verbatim.
2. **Summaries built for triage.** Lead with what is asked of Greg and by when ("She needs two demo-day volunteers by the 14th — you?"), then the facts. A thread summary covers only what is new since Greg last read it ("2 new since Tuesday: …"); an email he has already read gets a one-line intro. The collapsed summary chip shows the ask, not the opening words.
3. **Threads.** "Show email" opens the latest message with "7 earlier ›" above it (tap expands earlier messages, newest first); the identity card keeps "8 msgs".
4. **One emphasized control.** The primary follows the category (needs you → Reply; FYI/noise → Archive). "Show email" and "Read it · 2 min" are plain text affordances (the time sits on Read). The category is an AI judgement: it appears inside the summary block's label ("AI summary · needs you"), not in the identity card.
5. **Memory-aware.** On revisit (undo, previous, reopen) after more than ~30 s, the full summary shows again (untinted, not re-spoken in Brief). In E (asking), the summary shrinks to two lines that keep its ask, not one.
6. **"From Maya —"** tints the sender name in the identity card while it is spoken.
7. Desktop: no summary chip when the side column holds the summary; dividers name the subject; no bubbles; the summary block aligns with the identity card.
8. Build split: **server** — intro purpose, `tool_finished.note`, short-email intro as a read (§11.2), summary sentences with quotes, triage-first summary prompt, new-since-last-read thread summaries, one-line intros for read emails, draft `added` phrases (§11.5); **client** — everything else in §10–12.

### 12.8 With the mail pipeline (render/v1 merged, 2026-11-29) — what the stage shows of real mail
The stage's email is the read plan as the reader shows it (`EmailBody` → `ReaderBlocks`, docs/RENDERING.md §7.7): one parse for what is shown, read and summarized. Rules that keep it one document, shown once, quiet (P2, P4, P6):
1. **Heard forms are not shown as text.** A table's spoken shape ("A table, 6 rows by 3 columns: Item, Qty, Price.") is not a line above the table: it lights the header row while heard (the whole table when it has none). A designed button ("Button: Shop new arrivals." when heard) shows as its label in a link chip, to where it goes. An invitation's spoken note is the invitation card (its sentences stay unseen for the highlight).
2. **A link warning stands out** ("Careful: the link that says … goes to …"): amber, like the suspicious link chip — not a grey aside.
3. **"Original ›"** — the email as designed, full screen — is a quiet text control after the body (T3, like "1 earlier ›"), never a bordered button and never the eye icon (that is the Brief / Full toggle). "Signature ›" sits beside it when the plan left one out; "Earlier messages ›" only when the thread does not already hold them ("N earlier ›" above shows those in place).
4. **Subjects say what, not when.** Invitation subjects drop their "@ Tue Dec 1, 2026 3pm – 3:30pm (EST) (you@…)" tail in the identity card, the desktop queue and spoken subjects (the card and the note say when).
5. **Summaries are made from the reader text** (`intro-text.ts readerText` = the pipeline's, so no stylesheet text, tracking URLs or agent markup); an images-only promo gives the summarizer its pictures' alt text. `INTRO_VERSION` 3 rebuilds summaries made from the old text (their quotes may not be found in the reader the stage now shows).
6. **A shown picture is not captioned:** its "Image: …" line is heard, not shown under it; while heard (or marked) the picture is outlined; a picture that fails to load gives its line back. Footnote marks (`<sup>1</sup>`, "$50<sup>**</sup>", a leading ¶ / † / ‡ / §) are neither read nor shown.
7. **Pointers point into what is shown.** The summarizer's text drops a first line that repeats the subject (the shown email does too); passage matching folds "|" (the summarizer's table cells) and "…" / "..." so quoted table rows and truncated lines mark the shown ones; spoken summaries never carry an email address or a link (a slip keeps the domain / site).
8. Real mail without Gmail: `VOICE_E2E_CORPUS=.render-corpus node scripts/voice/e2e-focus.mjs` runs the label corpus through A/B, C, Original, D and E′ (mocked brain and voices; screenshots into the git-ignored corpus folder) — readability, fit, the quotes' pointers, the highlight's timing, dimming of every block kind.
9. Checked in a real browser by `scripts/voice/e2e-v2-tour.mjs` (part of `e2e-focus.mjs`): nine render fixtures — receipt table, newsletter, invitation, images only, sign-in code, link mismatch, forward, plain promo with tracking URLs, bounce — through A, C and D on phone and desktop: no markup / URL / heard-form leaks, nothing wider than the document, ≤ 1 emphasized control, no AI text in a document, every summary quote marks its passage in the rendered email, the sentence heard tinted in the reader layout.

### 12.9 Greg's review of the built v2 (2026-12-02) — overrides §12.2–12.8 where different
Eight issues from using it on iPhone and desktop; causes found in the code, decisions by Greg.
1. **The email as designed, everywhere it is shown.** The stage's email (B/C, desktop always) is the thread view's own renderer (`mail/EmailBody` → `EmailFrame`: quotes behind "•••", designed mail on paper, conversational mail dark) — the reader layout (§12.8's `ReaderBlocks`) looked "nothing like Gmail". Earlier messages are Gmail's rows, oldest first (who · when · first words; tap = that message as designed); more than three fold to first · "N more" · last; the latest message last and open. (They used to open newest-first above the latest.) "Original ›" is gone where the email already is the original. Passages (§12.7.1) are found and marked inside the frame (amber marker on paper, `passage.ts`); the reader layout stays for the folded email a draft replies to and for a short email's intro read in place (B).
2. **Reading (D) stays the reader layout** — exactly the words being read, each lit as it is heard (revised 2026-12-03). Reading over the email as designed was tried and withdrawn: the designed email shows what is never read (preheaders, footers, pictures, a button's box) and the voice says what it does not show ("Image: …", "Button: …"), so lines seemed skipped and the light stalled on the last sentence it could find.
3. **Desktop: one place for each thing.** The email always holds the middle; the conversation — the summary at its top, then the talk — is always the right column. (The A/E conversation stage drew the summary and answers under the email's card, so they read as part of the email, and the talk jumped between the stage and the column.) The phone keeps §12.3.
4. **Phone lane = a raised sheet:** a lighter surface than the email (it was a shade darker), a shadow cast up onto the email, a grabber; the email behind is dimmed while the lane is open.
5. **Drafts are read from the top.** A new draft is read aloud (its body) and then "Send it to …?" — in Brief too (looking was no reason to skip it, and a bare "Send it?" left no time to read). After a voice edit: "Changed:" and only the changed words, then the question. "Read it" with the draft on screen reads the whole draft (recipients first).
6. **Pause:** ⏸ in the top strip (P on desktop) closes the mic and every voice connection (nothing billed); the WHOLE screen then says Paused (tap anywhere to resume, End below). Auto-pause after **1 minute** without speech or reading (Settings: 1 / 2 / 5 / 15 min / never; the old stored 5-minute default migrates). ElevenLabs bills per character spoken, not per idle minute; streaming recognition bills per minute while the voice is open — what pausing saves.
7. **Recognition:** Auto = ElevenLabs Scribe v3 Live first (≈ 2.3 % word errors vs Flux's 5.7 % on independent streaming benchmarks, Oct–Nov 2026; about half the price), Deepgram Flux the fallback with Deepgram's default end-of-turn threshold 0.7 (0.6 cut turns at pauses). "archive", "snooze", "unsubscribe" are taught as keyterms with the names.
8. **iPhone:** ending voice mode closes its AudioContext and stops the `<audio>` element that carries its output on iOS (left running after the mic closed, it ticked).
9. **The voice's own echo never mutes a read (2026-12-03).** Energy at the mic while the agent plays ducks it to 25 % until words decide (L17); every recogniser transcript used to extend that duck — including transcripts of the agent's own voice coming back through the speaker, so a read could play at 25 % for its whole length (with Scribe, which transcribes quiet echo eagerly: "it skips lines"). Now a transcript judged echo brings the voice back at once. The echo filter also tolerates what a recogniser does to echo: a misheard last few words (if they are words the agent said in the last 8 s) and a lag of up to 9 s for a run of six or more of its words — a real question over the read still interrupts it. Checked by `scripts/voice/e2e-read-sync.mjs` (in `e2e-focus.mjs`): every sentence given to the voice, heard and lit in order, the light never ahead and ≤ 450 ms behind — ElevenLabs at 0.8 / 1.0 / 1.2 (and 1.5 asked), Aura at 1.0 / 1.5, echo transcribed by Flux and by Scribe (also with 20 % slips), an iPhone (`<audio>` route), a newsletter, a speed change mid-read, a question over the read, the system voice (browser speech) at 0.8 / 1.0 / 1.5 with and without word events — and the state stays "speaking" from a read's first sound to its last.
10. **The system voice no longer flickers between sentences (2026-12-03).** Settings → "System voice" speaks each sentence as its own browser utterance; in the few ms between one's end and the next one's start the adapter reported the voice as stopped, so the state flipped to "thinking" and back between every two sentences (and the mic / echo filter took the gap for silence). It now counts as playing while the browser has sentences queued; an `error` + `end` pair or an error before start counts once; queued utterances are held until they finish (Chrome can collect one and never fire its `end`).
