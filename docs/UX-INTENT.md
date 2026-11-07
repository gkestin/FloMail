# FloMail UX intent — what the user wants to see, hear, and do at each moment

This is the contract for any rebuild. Specific widgets may change; the intent may not. Users are often **looking while listening**: the voice carries the headline, the screen carries the detail, and at every moment the most relevant thing is already visible without a tap.

## Principles (inferred from v1 and confirmed by Greg)

1. **Voice speaks the headline; the screen shows the verbatim.** Spoken replies are 1–3 sentences, no markdown. Anything the user must trust (a draft, an email body, a list of things about to be archived) is shown exactly, and read verbatim when asked.
2. **Ask "what would they want right now?"** before rendering. New message → show it open. Long thread → show the latest, offer the back-story. Draft ready → show it editable. Action done → show the receipt and the next thing.
3. **Every send/remove is undoable or confirmed.** 5 s undo for send, archive, snooze, star, batch; confirm for clear-chat and batch execution. Voice mode gets the same undo window as text (v1 gap).
4. **Keep the flow going.** After send/archive/snooze, move on (text: auto-advance; voice: a light "next one?"). Never dead-end.
5. **Nothing gets lost.** Drafts stay in Gmail until actually sent; unsent drafts are restored; cancelled drafts stay visible; tab close still sends; failures say exactly what state things are in ("still in your inbox").
6. **The screen shows what the agent is doing.** Tool status by name while running; receipts afterwards; every action leaves a labeled marker in the transcript; "what did you do?" is always answerable (session ledger).
7. **Fresh context wins.** Only the latest message expanded; quoted text collapsed; new mail hides old chat behind "load previous"; a thread's chat is its own.
8. **Unread means "read me now".** Unread opens fully expanded (and voice offers to read); read threads follow the remembered layout.
9. **One active draft, one voice at a time.** New draft cancels the old (visibly). Mic, navigation and mode switches stop read-aloud.
10. **Gestures fit the device.** Swipe on mobile, hover on desktop, buttons on tablet; horizontal swipe navigates except inside the email body.
11. **Show what settings do.** Preference tooltips show the exact prompt text added.
12. **Interruptible.** The user can talk over the agent; mic stays live while it speaks.

## Moment model — see / hear / do

| Moment | Screen shows | Voice says | User can |
|---|---|---|---|
| **Open app, no thread** | Brief card: *needs you / FYI / noise* with counts and the top 3 "needs you" items; the inbox list under it, priority-ordered in triage mode; folder tabs; "Important" chip; floating compose | "3 need you: X about …, Y about …, and Z. Want to start with X?" (returning later: just "How can I help?") | Start triage, open any row, search, "clean up the noise", "what am I waiting on?" |
| **Open an unread, single message** | Message expanded verbatim (quotes collapsed, attachments as chips, To/Cc, TLS, unsubscribe), chat below with starters *Summarize* / *Draft reply* | One-sentence headline (who, about what), then "Want me to read it?"; reads verbatim without quotes/signatures. If long (> ~1,200 chars): "It's long — summary or the whole thing?" | Read, summarize, reply, archive, snooze, star, next, "who is this?" |
| **Open a multi-message thread** | Latest message expanded; "N older messages" pill; summary offered | "This is a 6-message thread; latest from X says … Want the back-story?" → summary spoken, screen shows a summary card with jump-to-message links | Expand older, summarize, reply |
| **"Summarize"** (click or say) | Summary card in the transcript with the source messages referenced (Gmail Live-style source cards) | Spoken 2–4 sentence summary | "Read the part about…", reply |
| **Drafting** | Draft card: type (Reply / Reply All / Forward / New), To/Cc/Bcc/Subject inline-editable, body streaming, attachments, Discard / Save / Send; user edits survive agent updates | "Here's the draft:" reads it verbatim, then "Send it, or change something?" | Edit any field by typing or by voice ("make it shorter"), send, discard |
| **Sending** | Card collapses to "Sent • recipient" with a 5 s Undo countdown, then post-send chips Prev / Archive / Snooze / Next | "Sent. Say undo in the next five seconds if you change your mind." then "Next one?" | Undo, archive, next |
| **Archive / snooze / star** | Labeled marker ("Archived: subject"), undo banner 5 s, auto-advance to next | One line: "Archived the one from X. Next up: Y about …" | Undo, continue |
| **Snooze with a time** | Marker shows the resolved time ("until Tue 8:00 AM") | "Snoozed until Tuesday 8 AM." | Undo, change |
| **Batch ("archive all newsletters")** | Preview list with checkboxes and count; Confirm / Cancel; after: receipt + undo | "I found 14 newsletters — X, Y, Z and 11 more. Archive them all?" | Uncheck items, confirm, cancel |
| **Agent working (search, browse, reading mail)** | Status chip naming the tool ("Searching emails…", "(2/3)"), then a receipt line that stays | "Let me check…" (brief) | Cancel |
| **Waiting-on** | List: who, subject, days waiting, with "nudge" action that drafts a follow-up | "You're waiting on 3 people: …" | Draft follow-up, snooze, dismiss |
| **New mail arrives (app open)** | Non-blocking toast "New from X — subject"; Brief updates | (voice mode only, between turns) "New from X about … — want it now or later?" | Open, later |
| **Error** | Toast with exact state; nothing silently fails | Plain explanation and what to do | Retry |
| **"What did you do?"** | Session ledger (receipts) | Short spoken recap | — |
| **Token expired (7-day testing-mode limit)** | Banner "Gmail session expired — tap to reconnect"; app state kept | — | One-tap reconnect, returns to the same place |

## Reading rules (voice)

- Verbatim by default; never paraphrase an email or a draft unless asked for a summary.
- Strip quoted chains and signatures when reading; say "[attachment: name]" for attachments; spell out nothing — read emails as prose.
- Long content: offer summary vs. full; in full mode, read in paragraphs and allow "skip" / "stop".
- Never say markdown, asterisks, URLs in full (say "there's a link" and show it on screen).

## v1 affordances to preserve (inventory)

Inbox: latest-sender rows with counts, Draft/Snoozed/Unsnoozed chips, unread styling, Important chip + count in tab title, Gmail-syntax search with operator hints, desktop hover Snooze/Archive, mobile swipe archive/snooze with snap-back on cancel, 5 s multi-item undo banner, pull-to-refresh + stale banner, infinite scroll, floating compose, optimistic read-marking, Prev/Next stay within the folder.

Thread: latest expanded + "N older" reveal-one-at-a-time, remembered manual panel size, Expand/Collapse all, per-message Copy / Read-aloud, To/Cc + TLS shield + Unsubscribe (3 variants with explicit outcomes), attachments with sizes, draft messages tinted with "Edit in Chat", quoted text behind a toggle with conservative detection, top bar Folder pill "Inbox 3/42", Prev / Next / Snooze / Archive / Voice toggle (purple dot = has voice history), auto-advance after archive/snooze with rollback toast on failure.

Chat: ghost/incognito toggle, starter chips, big mic, Enter sends / Esc cancels, recording waveform + timer, "Transcribing…" with cancel and retry-on-failure, editable user messages (resend discards later replies), assistant Copy/Read-aloud, system event markers with hover preview, status bubble naming the tool with cancel ×, receipts for finished searches, one-draft-at-a-time with "Cancelled draft", "Draft saved" / "Discarded. What next?", unsent-draft restore, undo-send 5 s with beacon on unload, post-send chips (hide once the user types), "Load previous messages from {date}", Clear with confirm, mobile full-expanded view swaps input for action buttons, TTS controls (stop / rewind / speed / system-voice fallback / floating mini-player / 4,000-char cap / stops on navigation).

Voice: status dot (listening / speaking / processing), "Sender — Subject (N)" header expanding to the thread, transcript with user/agent/tool coloring and live italic speech, "Now viewing" dividers, dimmed history under date dividers, Pause (ends paid session) / Keyboard / End / Reconnect, sound cues, contextual greeting (new vs returning vs after-action), verbatim reading, draft read-back + "send or change?", "next one?" offer, draft card docked ≤ 50 % height, unsent-draft restore, 30 s autosave, incognito bar, mobile volume dots when live transcript unavailable.

Snooze picker: "Repeat last", Later today / Tomorrow / Weekend with preview times, quick 30 m / 1 h / 3 h, custom date-time (no past), "Snoozing…" overlay. **Fix:** picker presets and agent presets must be the same table.

Settings: model picker; drafting prefs (name, tones, length, exclamations, sign-off, custom instructions) with prompt-text tooltips; one voice setting for read-aloud and voice mode (v2 unification); sign out.

Login: logo, three feature cards, Continue with Google, consent line; "Session expired" handled by the reconnect banner (v2), not a silent sign-out.
