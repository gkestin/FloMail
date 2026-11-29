# Handoff: bringing the rendering work (render/v1) into v2-overhaul

From the rendering session, 2026-11-29. For the session that owns `v2-overhaul` and voice v2.

## What is where
- `render/v1` (`3fecce0`): the rendering work alone, on top of `94bc486`. One mail pipeline (`src/lib/mail/*`) for every place an email is shown or read; spec and results in `docs/RENDERING.md`.
- `render/merged`: `v2-overhaul` at `dfd8c56` + `render/v1`, conflicts resolved, ready to review. If `v2-overhaul` has moved on since `dfd8c56`, merge `render/merged` into it (the conflicts below are already settled) rather than `render/v1` from scratch.

## Why it matters
`v2-overhaul` still reads mail through the old `extractTextFromHtml` path: in voice mode Greg sees Uber's stylesheet read out as text and Amazon's link URLs as paragraphs, and the thread view renders designed mail on a dark background. None of the rendering work is live until this merge lands.

## The 4 conflicts and how they were resolved
1. `voice/focus/Card.tsx`: yours (the email card moved to Stage / Document / EmailBody). The "Original" sheet, button and "›" chips that render/v1 had there moved to the new `voice/focus/Original.tsx`.
2. `voice/focus/ReadingView.tsx`: yours (no asides; `v2`, `laneCover`, `bare`), with render/v1's body: `ReaderBlocks` per plan message (headings, lists, tables, pictures, link chips; sentence spans keep `data-block` "m.b" / `data-s` "m.b.s"), the "›" chips, "Original" in both headers, and the "signature hidden" endline replaced by the chip.
3. `voice/focus/model.ts`: your imports (no gist) plus render/v1's `displayText`, `listenerTz`, `latest`.
4. `lib/agent/item.ts`: both sides' option fields (`summary`, `readState`, `tz`).

## Three decisions in your area — please confirm or change
1. **Your `EmailBody` seam is filled in** (`voice/focus/EmailBody.tsx`): the message's read plan through `ReaderBlocks` (the same words as the read), with "›" chips and "Original" after the body, outside the `bodyRef` element (so outside the dimmed `[data-doc-body]`). Props and contract unchanged, plus an optional lab-only `directImages`.
2. **`PlanBody` (Document.tsx) uses `ReaderBlocks`**, so a short email read in place keeps the layout it was shown in. `data-block="0.b"` / `data-s="0.b.s"` are unchanged.
3. **`intro-text.ts readerText` now returns the mail pipeline's reader text** (`src/lib/mail/text.ts`). The summarizer and the "where does it say that?" quote check no longer see stylesheet text or agent markup. It falls back to the old flattening only if the pipeline throws. Summaries cached before the merge were made from the old text.

## Test status of render/merged
- Pass: `tsc`; `test-render` 52, `render/test-units` 19, `render/speech-golden` 260, `render/test-calendar` 9, `render/test-hostile` 49 (with jsdom), `test-voice` 273, `test-brain` 213 (TZ=America/New_York), `test-intelligence` 15; eslint is clean on every file the merge touched.
- `e2e-focus`: **406 passed, 7 failed**, all timing checks, run while the machine was busy with other jobs:
  - "Brief: Archive it." at 1280×800: the "done" earcon was not found in the playback graph, so the 4 checks that depend on it were not measured;
  - §9.2 summary tint, in two scenarios: 2/3 sentences tinted 30–66 ms after they were heard.

  **To do:** compare with `v2-overhaul`'s own run of the same scenarios. If they also fail there, they are not from the merge; if they pass there, the likely suspects are the heavier `ReaderBlocks` body (decision 1) or `PlanBody` (decision 2).
- Not run on the merge: `e2e.mjs`, `e2e-render.mjs` (both passed on `render/v1`).

## Visual check
In the render lab (`npm run dev` → `/dev/render-lab`, Voice pane), or in voice mode on an Uber receipt or an Amazon order: no CSS or URLs in the text, "Arriving Tuesday" is kept, and the order number is not reversed.

## Resolution (v2-overhaul session, 2026-11-29)
- **e2e:** on plain `v2-overhaul` the same scenarios pass (103/103). On the merge the desktop "Archive it." earcon check passed too (the earlier failure was load). The §9.2 tint failure was the test: the voice now gets "5 PM" for "5 pm" (`voice/text.ts`), so the check's exact match missed the third sentence; it now matches case-blind. The tint itself was right.
- **Decision 1 (EmailBody = read plan through ReaderBlocks): kept.** Changes: "Original ›" and the skipped chips are quiet text controls (no eye icon — the Brief toggle's); "Earlier messages ›" hidden when the thread holds the earlier messages.
- **Decision 2 (PlanBody through ReaderBlocks): kept.**
- **Decision 3 (readerText = the pipeline's): kept**, plus `INTRO_VERSION` 3 (old summaries rebuild) and an images-only promo's alt text for the summarizer.
- **Reader display (ReaderBlocks), so the stage shows each thing once:** the table's spoken shape lights the header row instead of being a line of text; a button note is a link chip with its label (`ReadBlock.href`); "Careful: …" is amber. Invitation subjects drop the "@ time (invitee)" tail.
- Spec: docs/VOICE-UX-V2.md §12.8. Browser check: `scripts/voice/e2e-v2-tour.mjs` (in e2e-focus).
