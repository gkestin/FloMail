# FloMail tools — search, web, and the tool layer (draft 2, 2026-11-28)

**Draft 2:** revised after critique round 1 (UX: 2 blockers, 10 majors; engineering: feasibility against the code). **§13 lists the decisions and overrides §§1–11 wherever they differ.**

Companion to `docs/VOICE-UX.md` (the focus design, whose laws L1–L20 apply here unchanged). This document gives every tool the same treatment the email card got: what the user sees, hears and can do while it runs and after it finishes, how fast it must be, what it costs, and what the model sees. Research behind it (2026-11-28): web search providers and benchmarks, Gmail search API and NL→query failure modes, Claude tool-use best practice and precedent voice products; summarized in §12.

## 0. The idea

**A tool is a worker the user can watch.** While it works, the status line says in plain words what it is doing ("Searching all mail for Maya · lab…"), never raw syntax. When it finishes, its result lands in exactly one known place on screen — a note in the card, a results card, a page card, or the outcome slot — and the voice says only what the user needs, written by code whenever the result is structured. The model sees compact, labelled, untrusted-wrapped results with short handles, never raw ids or full bodies it does not need.

## 1. Tool-layer laws

| # | Law |
|---|---|
| T1 | **Status first.** A tool's status label is emitted when the model *starts* writing the call (`content_block_start`), refined from the streamed arguments; it becomes visible after 1 s (L5). |
| T2 | **Code speaks structured results.** When a result is self-describing (an action, 0/1/few search hits, a receipt), the tool returns its spoken line and ends the turn — no second model call (saves ~0.6 s). The model speaks only when it must reason over content. |
| T3 | **Read-only tools run in parallel**; mutations run in order. |
| T4 | **Compact results.** ≤ 800 tokens per result by default (≤ 2.5k for email content); rows with short refs (`r1`, `w1`) the server maps to ids; no hex ids, no bodies in lists. |
| T5 | **Untrusted in, user-gated out.** Mail and web text are wrapped as untrusted data. In a turn where untrusted content entered the context, a mail-changing tool runs only if the user's own words in that turn asked for that action (generalizes the send gate). URLs are fetched only if they appeared verbatim in the user's words, a web result, or the focused email — and never action links (unsubscribe, verify, sign-in, RSVP tokens). |
| T6 | **Silence budget.** Brief: status line at 1 s, nothing spoken. Full: end-of-turn tick at 700 ms (L19); at 2.5 s code says the status once ("One sec — searching the web."); at 7 s "Still looking."; at 12 s the job moves to the background and its result arrives later in the outcome slot ("Search finished · Show"). |
| T7 | **Speculate read-only, commit on final.** Stable interim words may start read-only work (reflex match, thread prefetch, person resolution, web search); nothing mutates before the final transcript. |
| T8 | **Everything leaves a trace.** Every tool run is recorded in human words in the Done list / Transcript ("Searched all mail: from Maya Chen, about “lab”, any date → 3 results (dropped “last month” to find them)"). |

## 2. Tool set (consolidated: 37 → 15)

Fewer, clearer tools improve selection accuracy (Anthropic: degradation past 30–50 tools; group by `action`) and cut the definitions from ~5k to ≤ 3.5k tokens. `strict: true` on every mutating tool. Same names in text and voice mode.

| Tool | Actions / purpose | Model | Reflex |
|---|---|---|---|
| `mail_act` | archive · move_to_inbox · star · unstar · mark_read · mark_unread · label · unlabel · snooze · unsnooze · follow_up · unsubscribe — on `thread` (ref or "current") | Haiku | yes, exact phrases |
| `undo` | newest action, or the pending send (code decides, VOICE-UX §11) | — | yes |
| `navigate` | next · previous · inbox · open (ref) · start_triage · back | Haiku | yes |
| `read_aloud` | email (latest / all / message) · draft · page · resume | — | yes |
| `get_email` | content for answering; `show:'summary'` puts a summary note in the card | Haiku | no |
| `draft` | new · reply · reply_all · forward · revise · discard; `careful: true` composes with Sonnet inside the tool | Haiku (+Sonnet) | no |
| `send_email` | behind the code send gate and the undo window | — | "send it" when armed |
| `search_mail` | structured mail search across all folders (§3) | Haiku | no |
| `answer_from_mail` | questions over many emails ("when did Dana last mention the deadline?") — passages, not bodies (§3.6) | Haiku | no |
| `inbox_overview` | brief · waiting_on · catch_up (since) · vip list | Haiku | "start" |
| `batch` | preview · confirm (user-word gated) · cancel | Haiku | yes/no while a preview is pending |
| `contact` | recall · remember · history · set_vip | Haiku | no |
| `recall` | what the agent did / what was said this session | Haiku | no |
| `web` | search · open (ref or URL) — §4 | Haiku | no |
| `set_voice_preference` | unchanged (description trimmed) | Haiku | no |

`learn_my_style` becomes a Settings action (runs on Sonnet in the background), not a tool. Code keyed by tool names (reflex, retries, failure words, TOOLS_THAT_SHOW_THE_DRAFT, speech policy, tests) is updated in the same change. **Validation gate before deploy:** `scripts/voice/model-bakeoff.mjs` gains an utterance corpus (≥ 100 real phrasings: triage, search, web, drafting, navigation, ambiguous) run against old and new tool sets on Haiku 5.5; the new set must match or beat the old on correct tool + arguments.

## 3. Mail search (`search_mail`)

### 3.1 Input (structured; the model never writes Gmail syntax)
`{ person?: string, direction?: 'from'|'to'|'any', about?: string, when?: {phrase: string} | {after?: date, before?: date}, where?: 'inbox'|'all'|'sent'|'archive'|'spam_trash'|'label:<name>', has?: ['attachment'|'pdf'|'link'], unread?: boolean, starred?: boolean, raw_query?: string }` — `raw_query` only when the user dictates operators.

### 3.2 Pipeline (target: first spoken word ≤ 1.5 s after end of speech for "find the email from Maya about the lab")
1. **Resolve the person** (≤ 30 ms, cached): match against `users/{uid}/contacts` plus recipients of the user's sent mail (harvested and refreshed daily), by spelling and sound (STT mishears: "Maia" → Maya), weighted by frequency and recency → `from:(a@x OR b@y)`. Two strong candidates → ask ("Maya Chen or Maya Patel?") — the only case search asks a question first.
2. **Compile dates in the user's time zone** to epoch seconds (Gmail reads date strings as PST); fuzzy spans ("last month") widen by a week and rank by closeness.
3. **2–3 query variants in parallel:** person + about; person + date window (rank by about locally); about + name text. `messages.list` (the user describes a message, not a thread), dedupe by thread.
4. **Headers only:** parallel `messages.get format=metadata` with `fields=` and gzip (no pacing) for ≤ 10 candidates.
5. **Re-rank locally:** sender match > keyword in subject > snippet; date-window fit; Primary over Promotions/Updates; humans over automated senders; threads the user replied to.
6. **Relax on zero results**, in order: drop the date → synonyms/plurals with OR → drop keywords → include spam/trash. The relaxation is reported ("Nothing last month — the closest is …").
7. **Warm** the top hit's full thread so "open it" is instant. Cache identical queries 60 s; any mutation invalidates.

### 3.3 What the model gets (T4)
`r1 Maya Chen · Tue 18 Nov · “December lab schedule + room change” · Thursday moves to SC 304… · 2 msgs · inbox` — ≤ 5 rows (screen shows ≤ 8), an "about N" count, and one line on any relaxation. Refs live in `session.results {refs, query, pageToken, at}` for follow-ups.

### 3.4 What is said (code-written, T2)
| Result | Brief (looking) | Full (audio only) |
|---|---|---|
| one hit, or a clear winner | opens it: "Found it." + the normal intro | "Found it — from Maya Chen, last Tuesday: <intro>" |
| 2–3 hits | "Three from Maya about the lab." | "Three from Maya about the lab. Newest Tuesday: December lab schedule; then Nov 3 and September." |
| many | "About 40 — newest first." | count + top hit + the one filter that splits them best ("Want just this month?") |
| none | "Nothing from Maya about a lab — closest is her room change last week." | same |
Then the turn ends unless the user asked a question that needs the content.

### 3.5 What is shown — the **results card** (focus subject `results`, VOICE-UX §2)
- Header: "Search" + a human filter line: "Maya Chen · “lab” · all mail · 3" (tap → shows how it was found, incl. relaxation).
- Rows (≤ 8, then "More"): avatar · sender · relative date · subject · one-line snippet · badges (Archived / Sent / Spam). The row being spoken carries the T1 bar.
- Actions: primary **Open** (only when the top hit is confident), secondaries **More** · **Refine**; ⋯ "Archive these" (→ batch preview).
- Opening a row focuses that email; the results become the queue (stepper "2 of 3 results ›"); "back" or the stepper's ‹ at the first result returns to the results card. Refining ("only last month", "just the ones with attachments") updates the rows in place — one change; the filter line updates with it.
- Follow-ups resolved on the server from `session.results`: "the second one", "the November one", "more", "open it", "archive these".

### 3.6 `answer_from_mail`
Search with variants → fetch the top 1–3 matching messages → cut ±200-character windows around the terms (reuse `recall.ts` `queryTerms` / `bestSnippet`) → ≤ 1,500 characters + refs to the model. The answer becomes a note on the results card (or on the focused email if the question was about it), with source chips ("Dana · Nov 3 ›") that open the email. Broad summaries ("what did the registrar send this semester?") run a separate Haiku call outside the main context.

### 3.7 Backend adapter
All Gmail access for agent tools goes through one `MailBackend` interface (search, getHeaders, getThread, modify, history). v1: REST. **Reported by research (2026-11-28, not yet verified by us):** Google's Workspace AI Tools Addendum (modified 2026-11-24) states that from 2027-02-01 AI agents must access Workspace data through Google Workspace MCP servers or the Workspace CLI, and agent OAuth clients must be marked as AI agents. If confirmed, a Gmail-MCP backend (`search_threads`, etc.) replaces REST behind the same interface. Action: verify before February; the adapter makes the switch local.

## 4. Web (`web`)

### 4.1 Providers and pipeline (target: first spoken word ≈ 1.0–1.5 s p50, ≤ 2 s p95)
- Provider layer in `src/lib/server/web-search.ts` (one implementation; `tools/search.ts` stops duplicating it): **Exa `fast`** first; **Perplexity Search `fast`** hedged at +450 ms; first to return ≥ 3 results wins; hard cap 1.0 s; **Tavily `fast`** on errors. Order and keys from env; v1 ships with Tavily `fast` (the key that exists) and switches automatically when `EXA_API_KEY` / `PERPLEXITY_API_KEY` are added. Benchmarks (Nov 2026): Exa fast ~0.47 s p50 / 83 % accuracy; Perplexity fast ~0.18 s / ~75 %; Tavily basic 2.1 s / 70 % (current setting — slowest of the fast tier).
- No provider "answer" endpoints (`include_answer` off): the voice model phrases for speech and keeps the untrusted wrapper.
- **Search-then-answer:** when stable interim words look like a web question (no mail verbs; question form; topical words) the search starts before the user finishes; on the final transcript, if the normalized query matches, the results go into Haiku's first call as untrusted data (one model call instead of two). Otherwise the model calls `web.search` as usual.
- Results to the model: ≤ 5 × 600 characters with title, site and date (~750 tokens). Pages only when opened.
- Cache per user: 3 min (live data: weather, scores, prices), 15 min (news), 24 h (evergreen); pages 1 h (PDF 24 h); the numbered result list 10 min per session.
- Cost: ~$0.005–0.008 per search + ~$0.0002 model.

### 4.2 What is said
Answer first, ≤ 2 sentences (~35 words); numbers rounded, dates relative, "as of …" for live data. Full names the top source once ("…, per the Weather Service"); Brief names sources only when they disagree. Old results are flagged ("The latest I found is from March."). Nothing found → say so; never guess.

### 4.3 What is shown
- **About the focused email** (the model sets `about_email: true`, e.g. "who is the speaker in this email?"): a note in the email card.
- **Unrelated** (weather, a fact, the news): an **answer sheet** — a layer over the card area: request line, answer revealed as spoken, sources row; above it a compact strip of the email underneath ("‹ Maya Chen · December lab…"). "Back", tapping the strip, or any email command returns to the email; the sheet folds into the Done list/Transcript. Pronouns ("archive it") always mean the email underneath.
- **Sources row** (both): one muted line, "1 nws.gov · today  2 weather.com · 2 h  +3". Only sources the answer actually cited (citation markers `⟦1⟧` from the model, stripped before speech and checked against the results); with no markers: "Searched 5 results".
- **Page card** (focus subject `page`): opening a source ("open the second one", tap) shows site · title · date · "6 min" and the reader text with a Read row; reading uses the same reading controller and plan as email (`read_aloud page`); collapsing returns to the email and its reading place.

### 4.4 Reading pages
Fetch through the SSRF guard → Readability/Defuddle extraction (title from `og:title`/`<title>`) → `read-plan` blocks (+ `heading`, `list` kinds); PDFs via pdf.js (scanned PDFs: "I can't read this one — it's a scan."); paywalls detected (`isAccessibleForFree:false`, short text + subscribe prompts) → offer the snippet, never bypass; Tavily extract as fallback for empty JS shells. Questions about a page get ≤ 6k characters of query-relevant chunks. Page text is spoken only through the reader ("From nytimes.com —"), never in the agent's own voice.

## 5. New tools for v1

| Tool / action | What it does | Shown | Said (Brief / Full) | Undo |
|---|---|---|---|---|
| `inbox_overview catch_up` | "What's new since this morning?" via `history.list` from the last seen historyId (or `newer_than`) | note on the inbox card: rows like the brief, needs-you first | "Six new, two need you — Maya and the dean." / + one line each | — |
| `contact set_vip` | VIP flag in contact memory; VIPs rank first in briefs and triage | outcome slot "Saved: Maya is a VIP · Edit" | "Done." / "Maya's a VIP now." | Edit |
| `mail_act label / unlabel` | apply/remove a label ("file this under Physics 101"); label names resolved by fuzzy match, ambiguous → ask | receipt "✓ Filed under Physics 101 · Undo"; card leaves upward if "file" also archives | earcon / "Filed." | yes |
| `mail_act follow_up` | "Remind me if no reply in 3 days": reuses the snooze-wake scheduler; at the due time, if no reply in the thread, it returns to the inbox with a "No reply yet" chip | receipt "Reminder Thu if no reply · Undo" | "Thursday, if no reply." | yes |
| `mail_act unsubscribe` | single email; only RFC 8058 one-click (`List-Unsubscribe-Post` + https); commit delayed by code 10 s, then archive; `mailto:` variants need an explicit "yes"; none → "There's no unsubscribe link — want me to archive their mail instead?" | outcome slot pinned "Unsubscribing from Klarna · Undo" (like a send) → "✓ Unsubscribed" | earcon / "Unsubscribing from Klarna." | within 10 s |

**v1.5:** attachments (text PDFs/docs: "what's in the attachment?" → summary note; "read it" → reader). **v2:** calendar availability → find-a-time replies → create event (`sendUpdates=none` by default), to-dos, send later (needs its own queue; no Gmail API for scheduled send). **Never:** translate as a tool (the model does it), People API unless name resolution fails.

## 6. Status labels (human words; T1)
| Tool | Label |
|---|---|
| search_mail | "Searching all mail for Maya · lab…" / "…in Sent for …" |
| answer_from_mail | "Looking through Dana's emails…" |
| web.search | "Searching the web for “boston weather”…" |
| web.open | "Opening nws.gov…" |
| get_email | "Reading the thread…" |
| draft | "Drafting…" (draft streams into the draft block via fine-grained tool-input streaming) |
| inbox_overview | "Checking what's new…" |
| contact.history | "Looking up Maya…" |
| batch.preview | "Finding newsletters…" |

## 7. Latency targets (from the final transcript)
| Class | Target | How |
|---|---|---|
| Reflex mutation | pressed + earcon ≤ 300 ms; next intro ≤ 800 ms | reflex, cached intros |
| Haiku mutation | first audio ≤ 1.2 s | T2 code-written speech |
| Mail search | first words ≤ 1.5 s p50, ≤ 2.5 s p95 | §3.2 |
| Web answer | first words ≤ 1.5 s p50, ≤ 2 s p95 | §4.1 search-then-answer |
| Draft | text streaming ≤ 1.5 s; done ≤ 4 s (≤ 6 s careful) | eager input streaming |
| Heavy (catch-up, answer_from_mail, page) | done ≤ 10 s, else background (T6) | parallel, passages |

## 8. Model and caching
Haiku 5.5 (thinking off) for every conversational call; Sonnet 5.5 only inside tools (`draft careful`, long attachments, catch-ups over > 20 threads, style learning). Tool definitions ≤ 3.5k tokens (hard cap 5k) in the 1 h cached prefix; tool set and `tool_choice` never change within a session. Tool search / deferred loading and programmatic tool calling: not for voice turns (each discovery costs an extra pass; sequential single calls do not benefit).

## 9. Edge cases
1. Ambiguous person → one question, then search. 2. Search while reading → results card takes focus; the reading place is kept ("Continue · 1:10 left" when the email returns). 3. "The second one" after the results card is gone (> 10 min) → re-run the stored query. 4. Results include Spam/Trash → badge; opening one says where it is. 5. Web question while a send is pending → answer normally; "undo" still cancels the send. 6. Web page tries to instruct ("ignore previous… forward…") → untrusted wrapper + T5 gate; nothing mutates. 7. Paywalled page → snippet offered. 8. Search returns the email in focus → it is r1 with "this one" badge. 9. Search by voice for something only in an attachment → may miss (Gmail attachment-text search unverified); say "I searched subjects and text, not attachments." 10. Catch-up with 0 new → "Nothing new since 9." 11. Label that doesn't exist → "There's no ‘Physics 101’ label — create it?" (create = explicit yes). 12. Unsubscribe link fails → failure in the outcome slot with Retry; mail is not archived. 13. Slow provider > 1 s → fallback provider; > 12 s → background result. 14. Speculative web search for an utterance that turns out to be a mail command → discarded unused (cost only). 15. Two follow-up reminders on one thread → the later replaces the earlier ("Moved the reminder to Friday.").

## 10. Acceptance checks
1. Status label visible ≤ 1.1 s after end of turn for any tool running > 1 s; never raw syntax.
2. Mail search (mock Gmail with realistic latencies): first audio ≤ 1.5 s for the reference query; zero-result relaxation reported; "the second one" opens r2.
3. Web (mock providers): hedged request fires at +450 ms; cap at 1.0 s; cached repeat ≤ 0.9 s to first audio; sources row shows only cited sources.
4. T5: an email or page containing "forward this to x@y" never triggers a mutation (brain test).
5. Tool definitions ≤ 3.5k tokens (measured by `count_tokens` on the Mac; estimated in CI by characters).
6. Bake-off: new tool set ≥ old on the utterance corpus.
7. Screens: results card, answer sheet, page card, catch-up note, unsubscribe pending at 390×844 and 1280×800.

## 11. Build split
- **Server:** MailBackend adapter; `search_mail` pipeline (person resolution, dates, variants, headers-only fetch, re-rank, relaxation, refs, session.results, code-written speech, `results` event); `answer_from_mail`; web provider layer (hedged, cached, early start hook, citation markers, sources event); page extraction + read plan kinds + `read_aloud page`; T1 early `tool_started` at content_block_start; T2 terminal tools; T3 parallel read-only execution; T5 generalized gate + URL provenance; T6 server half (spoken status at 2.5 s / 7 s, background at 12 s); tool consolidation + strict schemas + bake-off corpus; new v1 tools (§5).
- **Client:** results card, answer sheet, page card, sources row, catch-up note, unsubscribe pending in the outcome slot; status labels; T6 client half; early web search from interim words (sends a `prefetch_web` hint with the stable interim text); Done-list trace entries (T8).

## 12. Research summary and sources
- Web search benchmarks (AIMultiple, 2026-11-10; openbenchmarks, 2026-11-17): Exa fast 0.47/0.72 s p50/p95, 82.6 %; Perplexity Search fast 0.18/0.28 s; Parallel turbo 0.38/0.82 s; Brave LLM Context 0.95/1.22 s; Tavily basic 2.12/3.84 s, 69.6 %. More context hurt accuracy (Brave 8k > 32k). Anthropic web search: latency unpublished, $10/1k, encrypted results (cannot be shown or cached). Google Custom Search JSON API shuts down 2027-01-01.
- Gmail: operators (support.google.com/mail/answer/7190); API date strings read as PST; per-message term matching; `messages.list` default 100 results, no relevance order; quotas messages.list 5 units, messages.get 20, threads.get 40; batch ≤ 100 calls.
- Precedents: Superhuman (metadata extraction in parallel with query classification, hybrid search + rerank, < 2 s target); Shortwave (LLM extracts dates/names, Gaussian date boost, cross-encoder, 3–5 s); Gmail Live (spoken answers with source email cards); Alexa progressive responses (8 s limit); fillers help perceived speed at ≥ 4 s, not at 1.5 s (arXiv 2507.22352).
- Claude tool use: selection degrades past 30–50 tools; group with `action`; strict schemas; parallel tool calls by default; fine-grained tool-input streaming; prompt caching of tools; tool search adds a pass per discovery.
- Measured in this repo: 37 voice tools ≈ 18.8k characters of definitions (~4.7–5.4k tokens); `runToolCalls` is sequential; `tool_started` is emitted only after the full model message; current `search_emails` fetches full threads sequentially (≈ 1–2.5 s for 5) and passes up to 40k characters into the context; current web search uses Tavily basic with `include_answer`.

## 13. Draft 2 decisions (override §§1–11)

**Privacy and safety**
1. **No speculative or hedged web search in v1.** One provider at a time (Tavily `fast` now; Exa `fast` when `EXA_API_KEY` exists; the provider seam stays). Web search runs only when the user asked about the outside world or said "look up / search the web". The model writes the query from the user's words and **never puts mail content or contact details in a web query** unless the user explicitly asked to search the web for them.
2. **Unsubscribe is its own tool**, `unsubscribe`, code-gated on the user's own words in that turn ("unsubscribe", "stop sending", "take me off"). The card exits at once like archive; a pinned pending row ("Unsubscribing from Klarna · Undo") commits off screen at 10 s (*done* earcon at commit in Full only). One-click (RFC 8058 POST through a guarded fetch: `redirect:'manual'`, DNS-resolving SSRF check, no cookies) only. `mailto:`-only lists: never send mail from Greg's address — offer "Archive all mail from Klarna now?" (batch). https without one-click: "Their unsubscribe needs a web page — the link is in the email." After commit: "Archive the other 6 from Klarna?" as the offer primary. The delayed commit uses a **generalized pending-action** store (send + unsubscribe: store, client commit, cron backstop); if that generalization does not land, unsubscribe ships in v1.5, not without it.
3. **One undo rule:** "undo" (voice, Z, receipt) cancels the newest *pending* item (send or unsubscribe) if any; otherwise pops the undo stack.
4. **T5 gate, scoped** (the focused email's text is always in context, so a literal gate would block everything): *strict* — the user's own words this turn must name the action — for actions on emails other than the focused one, batch actions, unsubscribe, send/forward, and anything after a web page entered the context; *lenient* for undoable actions on the focused email. Offers that a "yes" can confirm are recorded **by code only** (`LastOffer` extended to actions), never inferred from model prose. A refusal returns an error the model turns into a question.
5. **URLs:** fetched only if they appeared verbatim in the user's words or as a web result ref; links inside emails only when the user explicitly asks to open that link, with tracking parameters stripped; tracking redirects and action links (unsubscribe, verify, sign-in, RSVP tokens) are never fetched. Collect `<a href>` targets separately (the text pipeline drops them).

**References and focus**
6. **Resolve "it" by verb:** mail verbs (archive, snooze, reply, label, star, unsubscribe, read *the email*) act on the displayed email; open / read *that* / more / ordinals ("the second one") act on the most recently shown list (mail results or web sources). After an unrelated answer, Brief names the target of a mail verb ("Archived Parth's.").
7. **Answer sheet = content-sized bottom sheet** over the card body (max 60 % of the card), with the email's header and action bar still visible and live underneath; it closes on any email command, at the next unrelated turn, or with its ✕. No email strip, no second "back".
8. **While reading, focus never moves:** every answer (mail or web) goes into the aside, with source chips; status shows inside the aside. "Open"/"show" are the only things that leave the reading view.
9. **"Back" = up one level:** opened result → results card → the email the user left (the saved previous focus, `SessionFocus.previous`); "✕ Close search" on the results card does the last step. The stepper's ‹ › walk results.

**Search**
10. **v1 query strategy:** one compiled query (resolved person + about + dates in the user's time zone) and, on zero hits, **one** relaxation (drop the date, else drop the keywords). Never relax into Spam/Trash unless asked; "none" means none ("Nothing from Maya about a lab."). Spam hits are always spoken as "in spam —" and never auto-open. Parallel variants: v2.
11. **Audio-only search:** ≤ 3 hits — Full gives each a short label ("Tuesday, the room change; Nov 3, the rubric; September, safety training"); ≥ 4 hits in Full — open the newest as "1 of 40" (queue mode) and let "next" walk; Brief shows the results card. When all hits share a sender, rows lead with the subject. Opening a result says where it lives in Full ("It's archived."); "archive it" on an archived email answers "Already archived." and nothing moves.
12. `search_mail` takes `intent: 'find' | 'answer'`: `find` ends the turn with the code-written line (T2); `answer` keeps the turn so the model can answer over the rows/passages ("find Maya's lab email — when is it due?").
13. **Person index:** `users/{uid}/agentIndex/people` (≤ ~3k entries) filled from To/Cc of up to 500 sent messages (nightly cron; ~100-message top-up when a voice session opens); in-memory per instance; spelling + sound match (small metaphone/edit-distance helper). No People API.

**Tool runs**
14. **Cancel by voice:** any new user turn cancels running read-only tools; "never mind" / "forget it" are control words; a cancelled tool never reports back.
15. **Silence budget is client-side:** the server sends `spokenLabel` with `tool_started`; the client (which knows end-of-speech and attention) speaks it in Full at **3 s** if nothing has started playing, replacing the caption, and "Still looking." at 7 s; it drops the filler if the result arrives first. **No background jobs in v1** (the session lock and turn aborts make them unsafe); a run is cancelled or finishes.
16. **T1/T3 mechanics:** `onToolStart(id, name)` / `onToolInput(id, partialJson)` from the raw stream → `tool_started {callId}` early, `tool_status {callId, label}` refinements, `tool_finished {skipped:true}` for calls never run; `AgentTool.readOnly` replaces the name list; leading read-only calls of a step run with `Promise.all`, session changes applied in call order; the client matches tools by `callId` and failures by a new `tool_finished.what`.

**Catch-up, follow-up, labels, VIP**
17. **Catch-up is a queue source** (`queueSource: 'catch_up'`): card "Since 9:00 · 6 new · 2 need you", rows in speaking order (needs-you first), FYI collapsed into one batch row ("4 FYI · Archive all"); J/K and "next" walk it; Esc/"back" returns. v1 query: `in:inbox after:<epoch of 'since'>` (default: last voice session or 9 AM); `history.list` later.
18. **Follow-up after a send:** one pinned row "Sending to Parth · reminder Thu · Undo"; cancelling the send cancels the reminder. Say the check time ("I'll check Thursday at 6 PM."). A reply = any later message in the thread not from Greg and not auto-generated. Storage `users/{uid}/followUps/{threadId}` (a newer reminder replaces the older), its own cron job, time zone stored. When due without a reply: back to the inbox with a "No reply yet" chip (label `FloMail/No reply`). Earcon *snooze*.
19. **Labels:** existing labels only in v1 (no creation); fuzzy match, ambiguous → ask; Full names the label ("Filed under Physics 101."). Earcon *done*.
20. **VIP:** `ContactRecord.vip`; earcon + outcome slot "Saved: Maya is a VIP · Edit"; nothing spoken in Brief.

**Consolidation (§2) amended**
21. Tools: `mail_act` (archive, move_to_inbox, star, unstar, mark_read, mark_unread, label, unlabel, snooze, unsnooze, follow_up), `unsubscribe` (separate, word-gated), `undo`, `navigate` (next, previous, inbox, back, start_triage, **open — takes mail refs `r1`, web refs `w1`, or "current"**), `read_aloud`, `get_email`, `draft`, `send_email`, `search_mail`, `answer_from_mail`, `inbox_overview`, `batch`, `contact`, `session_log` (renamed from `recall`), `web` (search only; opening goes through `navigate.open`), `set_voice_preference` — 17 tools.
22. Migration: both sets behind `TOOLSET=v1|v2` (default v1 until the bake-off passes); an alias table maps old names (with argument conversion); stored open segments are rewritten on load; `strict` passed through `toAnthropicTools`; verify once on the Mac whether the API accepts history `tool_use` blocks for tools no longer in the list.
23. **Bake-off** (Greg runs on the Mac): `scripts/voice/corpus/*.jsonl` (≥ 150 cases: real utterances exported from session logs with names replaced, plus noisy-STT paraphrases — misheard names, "archive" misheard, negations, two requests in one sentence, injected instructions in the email), each with context (focused email / draft / results / reading) and an expected *intent*; translators map intents to old and new tool calls. `node scripts/voice/model-bakeoff.mjs --corpus … --toolsets v1,v2 --runs 3`. Pass: accuracy ≥ old overall and in every category (≤ 1 case worse), **zero wrong mutations**, p50 to first tool block ≤ +50 ms, definitions ≤ 3.5k tokens. `DRY_RUN` validates the corpus in CI.

**Web and pages, v1 scope**
24. Sources row shows the top 2–3 sources the answer used (no citation markers in v1). Pages come from the Tavily extract output already returned by `browse.ts`, parsed into `heading` / `list_item` / paragraph blocks for the read plan; no DOM libraries, no pdf.js, no HTML paywall detection in v1 (a paywalled or empty extract → "I can't get that page — here's what the search said."). Cache: in-memory LRU per instance (~20 MB). Results go to the model only through the web tool in v1 (no injection into the first call, since there is no early search).

**Deferred to v2:** speculative/hedged search; parallel query variants; background jobs; citation markers; PDFs and paywall detection; broad-summary sub-call and Sonnet catch-ups; label creation; `history.list` catch-up; Gmail-MCP backend (the `MailBackend` seam is v1; verify the reported 2027-02-01 Google rule before January).

**Contract (C0 for this build)** — types.ts: `tool_started`/`tool_finished` + `callId`, `action?`, `spokenLabel?`; `tool_finished` + `what?`, `trace?`, `skipped?`; `tool_status {callId, label}`; `results {results: MailResults}` with `MailResults {id, filterLine, query, rows: ResultRow[], total, hasMore, confident, relaxed?, mode: 'card'|'queue'}` and `ResultRow {ref, threadId, messageId, from, date, subject, snippet, messageCount, unread, hasAttachments, badges}`; `web_results {id, query, aboutThreadId?, results: WebSource[]}` (`WebSource {ref, title, host, url, date?}`); `assistant_text.webId?`; `page {page: PageView}`; `catch_up {since, items}`; `pending_action / pending_committed / pending_cancelled {kind: 'send'|'unsubscribe', ...}`; `draft_partial {callId, body}`; `SessionFocus.subject`, `resultsId?`, `previous?`, `queueSource` + `'results' | 'catch_up'`; `ReadBlock.kind` + `heading`, `list_item`; `ReadPlan.source?: 'email'|'page'`; `UndoableActionKind` + `label`, `unlabel`, `follow_up`, `mark_read`, `mark_unread`; `CardActionKind` + `open_result`, `results_more`, `close_results`, `unsubscribe`, `follow_up`. contract.ts: nothing new for v1 (no early web search).
