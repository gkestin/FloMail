# FloMail rendering — design spec

**Goal.** Every email renders as well as it does in Gmail, Outlook or Apple Mail, everywhere FloMail shows one: the thread view, the voice card, the reading view and the draft preview. Voice mode reads only what a thoughtful human assistant would read aloud. Greg's bar: rendering *"is the most difficult thing to get right because there are so many different formats and conversions… ideally it should be as good as Outlook or Gmail or some other very professional app."*

**Status.** Built and reviewed (branch `render/v1`): two rounds of independent critique (UX/visual/listening and engineering/security), each fixed and logged in §13, then a final code review. Code: `src/lib/mail/*`, `src/components/mail/*`, the voice reader views, `/dev/render-lab`.

---

## 0. Decisions at a glance

| Question | Decision | Why (details in §2) |
|---|---|---|
| Keep, replace or adopt the renderer? | **Replace the internals of `ProfessionalEmailRenderer`; keep its API.** The old sanitize → regex → iframe code is gone. A new pipeline in `src/lib/mail/` feeds both the visual render and the semantic model. | The old frame had `allow-scripts` + `allow-same-origin`, which cancels the sandbox. It dropped `<style>`, forced every background transparent and every text white (that is what broke designed mail), had no image privacy, and was a separate code path from what voice reads. |
| Open source? | **Adopt:** parse5 (HTML parser on server and client), DOMPurify (already a dependency; browser only, last step). **Port ideas only:** talon/quotequail (quote heuristics), WebKit/Firefox data-table heuristics, Dark Reader colour formulas, the K-9 sanitizer allow-list, HEY/Proton tracker handling. **Avoid:** linkedom + DOMPurify (silently returns input unchanged), happy-dom, jsdom on the server, Readability/Defuddle on email, planer/node-email-reply-parser (slow on hostile input), turndown. | There is no "plug and play" library that does email rendering end to end (Greg's earlier search was right). The parts that are mature (a spec parser, a sanitizer) we use; the email-specific knowledge we write, as small isomorphic modules with tests. |
| MIME | **Gmail's `format=full` payload stays the input** (no raw fetch). A new walker gets charsets and multipart semantics right. postal-mime only if a non-Gmail driver arrives. | Gmail already splits and transfer-decodes. What was wrong was charsets (UTF-8 assumed) and part selection (the last `text/plain` won). |
| Isolation | **Sandboxed `srcdoc` iframe**, `sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"` (no scripts), CSP `default-src 'none'` inside, one frame per message. | This is the modern-client consensus (Close, AdGuard, AgentMail). A per-message document also scopes CSS, which blocks the "Kobold letter" attack. |
| Dark mode | Conversational mail is shown **in the app's dark theme** with its colours adapted. Designed mail is shown **as designed on a light "paper" card** (what Gmail web does — even when the sender ships dark styles, because those are usually partial). A per-message **"Dark"** button uses the sender's own dark styles when present, else recolours. A contrast safety net fixes any text under 3:1 in every dark theme. No `filter: invert()`. | Gmail web, Apple without meta, and Thunderbird all ended up here; full inversion (Gmail iOS) is the most-complained-about behaviour. The corpus proved it: DoorDash's dark styles left dark-purple headings on black. |
| Remote images | **Load by default through FloMail's image proxy** (Gmail model: hides IP, device and cookies). **Tracking pixels are removed before rendering** (HEY model: 1×1, hidden, known tracker hosts). The proxy is not an open relay: a per-user HMAC ticket. If the proxy is unavailable, images are held back behind "Show N images". | "Match Gmail or better": Gmail proxies but still fires the pixel; we proxy *and* strip pixels. |
| Voice | Voice reads a **semantic block model** built by the same parse that drives the visual: body and forwards spoken; quotes, signatures, mail-app lines, disclaimers, footers, banners, preheaders, view-online and social rows never; tables, images, forwards, invitations and buttons summarized in one line. | Same zoning for eyes and ears: the chips you see collapsed are exactly what is skipped. |

---

## 1. Requirements

**Visual** (thread view, draft preview, the voice screen's "Original"):
1. Faithful to Gmail for designed mail: layout tables, `<style>` with media queries, backgrounds, web-safe fonts, buttons.
2. Phone width (390 px): no horizontal scroll. Responsive mail fits by itself; fixed-width mail is zoomed to fit, Gmail-app style.
3. Dark theme: legible, with no dark-on-dark text, and without wrecking designed mail.
4. Quoted history collapsed behind "•••" (Gmail's "show trimmed content"). Forwards are never hidden.
5. Images: cid: inline images resolved; remote images proxied; pixels stripped; alt text when blocked.
6. Links: show the real destination; open with `noopener`; warn when the visible text names a different site.
7. Calendar invitations as a card. Attachments listed (cid images used by the HTML are not attachments).
8. Plain text: reflowed hard wraps, `format=flowed`, `>` quote levels, monospace only for ASCII tables and code.
9. Security: no script ever runs; nothing in an email can draw over the app, reach its cookies or storage, or navigate it.

**Semantic** (voice card body, reading view, spoken script, the agent's text):
1. One model for all of them, isomorphic (server and client compute the same read-plan hash).
2. Speak / skip / summarize rules (§6.2), driven by zones.
3. Backward compatible: `ReadBlock` kinds and fields additive; the `planHash` *scheme* unchanged; the contract fixtures' hashes unchanged. (Plan *text* changes for many messages — that is the point — so their hashes change; see §11.)

**Budget:** real mail analyzes in milliseconds (the corpus: p50 13 ms, p90 44 ms on a 2-vCPU box); a synthetic 150 KB worst case of 1,000+ nested tables stays under 250 ms (≈ 100 ms measured); no persistent memory growth (Cloud Run 512 MiB); about 45 KB gzipped of new client JS (parse5).

**Robustness** (added after review 1): mail is hostile input on the server too. No input may cost more than linear time (every regex is checked for nested quantifiers; inputs to heuristics are length-capped), nesting is flattened past 160 levels, HTML past 1.5 MB and text past 500 KB is not analyzed, `<style>` past 256 KB is ignored, the memo is bounded by bytes (12 MB) and skips inputs over 600 KB, and an analysis that throws falls back to plain text instead of taking down the screen or the read plan.

---

## 2. Research summary

Full notes (with every URL) are in the PR description's appendix. The sources that decided the design are below.

### 2.1 How professional clients render

- **Gmail** rewrites mail instead of sandboxing it. It keeps `<style>` only from `<head>` (16 KB cap), prefixes classes and ids per message, strips `position`, flex, grid, transforms and `@font-face`, and drops a whole `<style>` block on syntax it cannot parse ([Gmail CSS support](https://developers.google.com/workspace/gmail/design/css)). Images load through Google's proxy at open time, with no cookies or IP; opens are still detectable ([Valsorda](https://words.filippo.io/how-the-new-gmail-image-proxy-works-and-what-this-means-for-you/), [Gmail blog 2013](https://gmail.googleblog.com/2013/12/images-now-showing.html)). Quotes are found partly by **hashing content against earlier messages in the thread** ([Warden](https://petewarden.com/2008/03/05/how-gmail-colla/), [US7222299](https://patents.google.com/patent/US7222299)), which also trims repeated signatures. The web leaves email bodies light in dark theme; the iOS app inverts fully; Android partially.
- **Outlook** prefixes classes with `x_`. Its dark mode rewrites inline colours and keeps the originals in `data-ogsc`/`data-ogsb` ([Parmentier](https://medium.com/emails-hteumeuleu/dealing-with-outlook-coms-dark-mode-dd56a1c0fdbc)). Reply headers are `#divRplyFwdMsg` / `#appendonsend` / a `border-top:solid #E1E1E1 1.0pt` div with From/Sent ([talon](https://raw.githubusercontent.com/mailgun/talon/master/talon/html_quotations.py)).
- **Apple Mail** is the most permissive WebKit client. It honours `prefers-color-scheme` when the sender opts in with `color-scheme` meta, and otherwise darkens only unstyled mail ([Litmus](https://www.litmus.com/blog/the-ultimate-guide-to-dark-mode-for-email-marketers)). On iOS it scales wide mail down to fit.
- **Thunderbird** tried CSS inversion, dropped it (photos, transparent logos), and later added a per-message dark toggle ([bug 1715361](https://bugzilla.mozilla.org/show_bug.cgi?id=1715361), [bug 1942206](https://bugzilla.mozilla.org/show_bug.cgi?id=1942206)). Its scam detector flags link text naming a different site than the href ([Mozilla](https://support.mozilla.org/kb/thunderbirds-scam-detection)).
- **HEY** strips known spy pixels and anything pixel-like, proxies every other image, and tells the user who tracked them ([HEY](https://www.hey.com/spy-trackers/)). **Proton** loads remote images at delivery time so opens cannot be timed ([Proton](https://proton.me/support/email-tracker-protection)). **Superhuman** blocks pixels after the 2019 backlash ([Superhuman](https://blog.superhuman.com/read-statuses/)). Spark has no public engineering notes.
- **Modern web clients** render in a sandboxed srcdoc iframe with no scripts, a deny-by-default CSP and `<base target=_blank>`, with DOMPurify in front ([Close](https://making.close.com/posts/rendering-untrusted-html-email-safely), [AdGuard](https://adguard.com/en/blog/how-we-created-safe-html-email.html), [AgentMail](https://engineering.agentmail.to/blog/rendering-email-safely-preventing-phishing-attacks)). **Fastmail** blocks `position:fixed` so mail cannot overlay the UI, and warns about DOM clobbering ([Fastmail](https://www.fastmail.com/blog/sanitising-html-the-dom-clobbering-issue/)). **"Kobold letters"** showed that CSS can hide content until a message is forwarded, which argues for one document per message ([Lutra](https://gwern.net/doc/www/lutrasecurity.com/faeb202f8bd25d62a0aad3e4b35e6c8f02ae404c.html)).
- **Fit to phone:** the Gmail apps rewrite the main table width and zoom ([email-bugs #57](https://github.com/hteumeuleu/email-bugs/issues/57)), and iOS scales down ([Email on Acid](https://www.emailonacid.com/blog/article/email-development/7_tips_on_designing_and_developing_emails_for_the_iphone)). The recommended hybrid: leave responsive mail alone, zoom fixed-width mail with a floor, and scroll below the floor.
- **caniemail** publishes machine-readable support data ([data.json](https://www.caniemail.com/api/data.json)). We do not re-implement Gmail's CSS allow-list: each email has its own document, so we only remove what is dangerous (§7.2) and let a modern engine render the rest. That is closer to Apple Mail than to Gmail, and more faithful.

### 2.2 Open-source options (measured on Node 22, 150 KB synthetic newsletter, 35 XSS/mXSS payloads)

| Need | Options compared | Result |
|---|---|---|
| HTML parse (server + client) | htmlparser2 (24 KB gz, 5–29 ms, non-spec), **parse5** (44 KB gz, 21–29 ms, WHATWG-spec), linkedom (141 KB gz), jsdom (too heavy for 512 MiB) | **parse5.** Same tree as the browser, so the same read-plan hash on both sides, and no parser differential between analysis and display. htmlparser2 is a little faster, but "forgiving, non-spec" would make server and client disagree on broken mail. |
| Sanitize | DOMPurify (browser), sanitize-html, xss; DOMPurify+linkedom (**returns input unchanged: 27/35 attacks pass**), DOMPurify+happy-dom (5 pass, leaks ~19 MB/doc), purify-edge (DOMPurify on parse5; new, one maintainer) | **DOMPurify in the browser, as the last step**, with every rewrite done in its hooks. The server never produces HTML for display. |
| Quote / signature | email-reply-parser (crisp), planer, talon, quotequail, node-email-reply-parser | **Port the ideas** (markers, attribution regexes, "don't cut forwards", "keep the quote if the reply would be empty"). planer and node-email-reply-parser took ~1 s on hostile input, and planer silently truncates at 1,000 lines. |
| Main-content extraction | Readability, Defuddle | **Avoid.** On a Gmail reply, Readability kept the *quote* and dropped the reply; Defuddle returned nothing. |
| HTML → text | html-to-text, turndown, node-html-markdown | **Own walker over the block model** (§6.3). Defaults of html-to-text read hidden preheaders and pixel URLs; turndown leaks style/script text. |
| Dark recolour | Dark Reader formulas (MIT), colord | **Port the idea in ~150 lines** (`color.ts`). No dependency. |
| Data vs layout tables | Firefox / WebKit accessibility heuristics | **Ported** (`isDataTable`), plus email specifics: `role=presentation`, nested tables, buttons, big images. |
| Calendar | ical.js (Mozilla), node-ical | **Small own reader** (`calendar.ts`, one VEVENT, TZID via Intl, Windows zone names). ical.js is the upgrade path if recurrence-heavy invites matter. |
| MIME | postal-mime (MIT-0, 30 KB gz), mailparser | **Not needed** for Gmail's payload. The lab converts raw `.eml` into Gmail's payload shape (`eml.ts`), so tests exercise the production path. |

GPL/AGPL projects (Roundcube washtml, FairEmail, Mailspring, Tuta, Proton web) were read **for ideas only**; no code was copied.

### 2.3 Voice (what an assistant reads)

- **Outlook "Play My Emails"** (2019) is the best prior art. It gives orientation first, a fixed per-email intro (when, who, relationship, reply/forward, subject, how many others), and warnings when a message is long (more than 30 s or 60 s). It says "better read on a screen" for image-heavy mail. It was designed with blind users ([Microsoft](https://techcommunity.microsoft.com/blog/outlook/play-my-emails-in-outlook-and-get-time-back-in-your-day/930243), [GeekWire](https://www.geekwire.com/2019/review-microsoft-cortana-reading-email-aloud-iphone-surprisingly-useful-point/)). Android Auto asks before summarizing anything over 40 words ([Google](https://support.google.com/assistant/answer/14524048)).
- **Email zoning** literature gives the taxonomy: author / greeting / sign-off / signature / advertising / disclaimer / attachment / reply / forward ([Lampert et al. 2009](https://aclanthology.org/D09-1096.pdf)). Signature detection uses features of the last ~10 lines: phone, e-mail and URL patterns, the sender's name, title words, separators ([Carvalho & Cohen 2004](https://vitordecarvalho.github.io/papers/sigFilePaper_finalversion.pdf)). Bevendorff et al. 2020 add tabular, visual separator and MUA signature classes ([ACL](https://aclanthology.org/2020.acl-main.108.pdf)).
- **Screen readers** linearize layout tables and announce data tables with their shape; `role=presentation` marks layout ([WebAIM](https://webaim.org/techniques/tables/)). They should never voice image file names or URLs ([PowerMapper](https://www.powermapper.com/tests/screen-readers/labelling/img-no-alt)).
- **TTS engines:** ElevenLabs Flash v2.5 has no server-side number normalization (it reads "$1,000,000" as "one thousand thousand dollars"), and ElevenLabs recommends writing numbers in words ([ElevenLabs](https://elevenlabs.io/docs/help-center/product/core-capabilities/text-to-speech/why-are-numbers-dates-symbols-and-acronyms-not-properly-pronounced-or-spoken-in-the-correct-language)). Deepgram Aura-2 wants codes spelled with spaces and no ALL CAPS ([Deepgram](https://developers.deepgram.com/docs/improving-aura-2-formatting)). Our captions follow the display text sentence by sentence, while `toSpeech()` (src/lib/voice/text.ts) already maps display → speech per segment, so normalization belongs there (§6.4).

---

## 3. Architecture: one pipeline, two outputs

```
Gmail format=full payload ──► mime.ts extractContent ──► EmailMessage {body, bodyHtml, attachments,
 (client: fetchThread; server: mail-backend;            inlineImages, calendar}   (gmail.ts parseGmailMessage)
  lab: eml.ts converts raw .eml to the same shape)
                                     │
                                     ▼
                     analyze.ts analyzeMessage (memoized, isomorphic)
         HTML: html.ts — parse5 → clean → zones (data-fm-zone) → blocks → zoning.ts
         text: plain.ts — '>' levels, attributions, forwards → blocks → zoning.ts
                                     │  MailDoc {style, blocks[zone,kind,…], preheader, trackers, darkReady}
             ┌───────────────────────┴──────────────────────────┐
             ▼ (a) visual                                         ▼ (b) semantic
  EmailBody → EmailFrame (browser): visual.ts             speak.ts spokenBlocks → read-plan.ts ReadBlocks
   DOMPurify + hooks (proxy images, cid, links,             → voice card body + reading view (ReaderBlocks)
   colour adaptation) → srcdoc, CSP, sandbox                → planHash (server = client)
   → fit/zoom, "•••" quote chip, link warnings            text.ts readerText / agentText → Copy, Listen,
  PlainBody (plain text), CalendarCard                      agent prompt (messageBodyText)
```

**Every place FloMail shows an email or hands one to the model goes through this pipeline** (the non-voice app and voice mode alike; `scripts/test-render.mjs` guards it):

| Where | Uses |
|---|---|
| Thread view (text mode), each message | `ProfessionalEmailRenderer` → `EmailBody` / `PlainBody` / `CalendarCard`; Copy and Listen → `readerText` |
| Thread view, a collapsed message's one-line preview | Gmail's snippet, else `previewText` |
| Draft card: the original being replied to, its preview line | `ProfessionalEmailRenderer`; `previewText` |
| Chat: "Archived" / "moved on" card | `previewText` |
| Voice mode v2: the email document ("Show email", the reply's quoted original), a short email read in place, the reading view | the voice screen's seam `voice/focus/EmailBody.tsx`, `PlanBody` (Document.tsx) and `ReadingView` → read plan (`speak.ts` → `read-plan.ts`) → `ReaderBlocks`; "Original" and the "›" chips (`voice/focus/Original.tsx`) → `mail/EmailBody` |
| Voice summaries and their passage check ("where does it say that?") | `intro-text.ts readerText` → the mail pipeline's `readerText` |
| The model: v2 brain and voice, v1 text-mode brain (Claude and OpenAI), v1 email search | `messageBodyText` → `agentText` (v2 wraps it as `<untrusted_data>`) |
| Read-aloud tools, intros, excerpts | read plan / `messageBodyText` |
| Writing-style learning from sent mail | `parseGmailMessage` (one MIME parser) |
| Render lab, batch screenshots, corpus report | the same entry points |

Not mail rendering, so not here: inbox rows and cards use Gmail's own snippet; web pages (`server/browse.ts`) have their own reader; FloMail's own drafts are read back for editing in `gmail.ts`; reply and forward *composition* (`agent-tools.ts`, `agent/draft-builder.ts`) quotes the original separately — the forward text there still collapses line breaks and stops at 500 characters (a sending change, flagged for the agent/tools owners). The old parallel renderers and extractors (`EmailHtmlViewer.tsx`, `email-content-parser.ts`, `email-styles.ts`, the v1 brain's own HTML flattener, two route-local MIME walkers) are gone.

Files: `src/lib/mail/{mime,eml,html-tree,css,lexicon,html,plain,zoning,analyze,types,speak,text,calendar,color,links,visual}.ts`, `src/components/mail/{EmailBody,EmailFrame,PlainBody,CalendarCard,ReaderBlocks,RenderLab,image-ticket}.tsx`, `src/app/api/mail/{image,image-ticket}`, `src/app/api/dev/render-corpus`, `src/app/dev/render-lab`.

---

## 4. Parsing

### 4.1 MIME (`mime.ts`)
- **Charsets:** `TextDecoder(charset)` with aliases (latin1 → windows-1252, gb2312 → gbk, ks_c_5601 → euc-kr …). UTF-8 that fails strict decoding is decoded leniently (U+FFFD for the bad bytes) when it contains UTF-8 sequences, and as windows-1252 only when it contains none (one stray byte must not turn a Japanese body into mojibake). A single-byte label on bytes that are valid UTF-8 is read as UTF-8. `us-ascii` is treated as UTF-8 (it is mislabeled more often than not).
- **multipart/alternative:** the richest child wins (the last with HTML; text from the last with text). A calendar alternative is kept; a Gmail reaction part (`text/vnd.google.email-reaction+json`) becomes `reaction`; unnamed alternatives for other apps (`text/x-amp-html`, `text/watch-html`) are ignored, never listed as attachments.
- **multipart/related:** the root (or `start=`) is the body; the other parts with a Content-ID are cid resources.
- **multipart/mixed and others:** inline text parts are concatenated in order. Inline images *between* HTML fragments (Apple Mail) are shown where they occur. Everything else is an attachment. An attached `.txt` or a forwarded message's own text can no longer replace the body (old bug: the last `text/plain` part won).
- `message/rfc822` → an attachment ("Forwarded message.eml"). `text/calendar` → the invitation. PGP/S-MIME signatures are ignored.
- **format=flowed** (RFC 3676) is unwrapped, with quote depth and `DelSp` handled.
- **Attachments:** cid parts that the HTML uses are marked `inline` (listed nowhere, still forwarded); unused ones are listed (so nothing is ever hidden). MIME types are validated as token pairs before they reach a data: URL or CSS.

### 4.2 HTML (`html-tree.ts`, `html.ts`)
parse5 with scripting off (like a sandboxed frame: `<noscript>` content is markup). One tree per message.

### 4.3 CSS (`css.ts`)
No cascade engine. Two narrow jobs:
1. **Display rules on simple selectors** (`.a`, `tag.a`, `#id`, `[class~=a]`): hidden at desktop, hidden or shown at phone width (`@media (max-width ≥ 400px)`). Responsive mail hides the desktop variant and reveals the mobile one with `!important`; the semantic walk reads the phone variant only, so duplicated content is read once.
2. **Dark opt-in:** `prefers-color-scheme: dark` rules, or `color-scheme` meta containing `dark` (`light only` = opt-out).

---

## 5. Zones

### 5.1 By markup (HTML, `zone()` in `html.ts`)
*Hidden content first:* anything the reader can't see on a phone is neither shown in the reader views nor spoken nor given to the agent — decided by a bounded mini-cascade over the email's own CSS and style attributes (`css.ts`; the rules are in the round-2 and final-review logs in §13). It **fails closed**:
- Selectors: tags, ids, classes (escaped and non-ASCII too), attribute tests, all four combinators, `:not()`, and the structural pseudo-classes (`:first-child`, `:nth-child(an+b)`, `:last-of-type`, `:root`, `:empty`…) are evaluated. Dynamic states (`:hover`, `:focus`…) and pseudo-elements never apply at rest. Any other pseudo-class (`:has()`, `:is()`…) is dropped, so its rule applies more widely than it should — over-hiding is silence; under-hiding would read what the sender hid. Media queries we can't evaluate are taken as applying. Invalid selectors (a stray `}` in the prelude, `[if mso]>` leaks) are dropped, as browsers drop them.
- Sizes cascade: the effective font size (sheet + style + `<font size>`, `<small>`, headings, `em`/`%` of the parent, the `font` shorthand) is inherited; text drawn under 4 px is hidden, so a `font-size:0` wrapper whose children reset their size is read correctly whether the sizes are inline or in classes.
- Cost is bounded without opening holes: rules naming a class or id the email never uses are dropped up front; descendant matching is memoized per rule and element; sibling lists are indexed once. If the matching budget is still spent, everything not yet judged counts as hidden.
- When something that could hide text was not evaluated (a valid selector we don't read, such as a namespace; over 20,000 rules or 200 key-less rules; over 256 KB of CSS; content flattened past the depth limit), the analysis is **unverified**: the message's real `text/plain` part is read instead (not the HTML's image alt texts), or, without one, nothing of the HTML is read and the reader says so ("…built in a way FloMail can't check for hidden text…"). The frame still shows the email. No message of the real corpus is unverified.

| Sender | Quote / forward | Signature |
|---|---|---|
| Gmail | `.gmail_quote` (also `x_gmail_quote` re-sent through Outlook). It is a **forward** when its `gmail_attr` line is "---------- Forwarded message ---------" | `.gmail_signature`, `[data-smartmail=gmail_signature]` |
| Apple Mail / Thunderbird | `blockquote[type=cite]` with the attribution line before it. Forward when it starts "Begin forwarded message:". `.moz-cite-prefix`, `.moz-forward-container` | `#AppleMailSignature`, `.moz-signature` |
| Outlook web / new / Mac / classic, Zimbra | `#divRplyFwdMsg`, `#appendonsend`, `#mail-editor-reference-message-container`, `#OLK_SRC_BODY_SECTION`, `div[border-top:solid #E1E1E1/#B5C4DF]` with From:, `hr[data-marker=__DIVIDER__]` → **everything after**, including the `<hr>` before it. Forward iff the subject starts FW:/Fwd: | `#Signature`, `#ms-outlook-mobile-signature` ("Get Outlook for iOS" → mail-app line) |
| Yahoo, AOL, Proton, Zoho, Zendesk | `.yahoo_quoted`, `#yahoo_quoted_*`, `.AOLMsgPart`, `.protonmail_quote`, `.zmail_extra`, `.zd-comment-quoted` | `.protonmail_signature_block` |
| Generic | Text markers inside HTML: "-----Original Message-----", a forward separator, an `____` rule followed by From:/Sent:, a From: + Sent:/Date: cluster → everything after. A top-level `<blockquote>` right after an attribution line ("On … wrote:" in English, French, German, Spanish, Italian, Portuguese, Dutch, Swedish, Polish, Russian, Chinese, Japanese, Korean). The English "On …" form needs a date or time (a digit, a weekday or a month); "said" counts only with a colon and an address — "On the call yesterday the client said:" before a quotation is the author talking. A blockquote *without* an attribution is a quotation in the text, not history. | `-- ` delimiter |

Nested quotes are counted once. A lone `To:`/`Subject:` line is never a quote (the old bug that hid messages).

### 5.2 Plain text (`plain.ts`)
`>` lines are quotes (interleaved replies keep the author's lines in between). An attribution line followed by quoted or blank lines, "-----Original Message-----", an underscore rule plus a header cluster, or a header cluster → history to the end. A forward separator → forward zone, whose header lines become a `forward_header` block. Underlined (`===`/`---`) and short ALL-CAPS lines are headings; `- * • 1.` lines are list items. Mostly-aligned runs (3+ spaces, box drawing, pipes) are preformatted.

### 5.3 By text, over blocks (`zoning.ts`, both kinds of mail)
Only author zones (body, and each forward separately) are re-zoned:
- **Top:** security banners ("[External] This email originated outside…") → `banner`; "View in browser / Having trouble viewing" → `nav`.
- **Designed mail:** the first image before any text, if it is small or alt/src says logo → `nav` (the logo is not news; the sender is already announced).
- **Social rows:** icon images linking to social networks, or a line made only of network names → `nav`.
- **Mail-app lines** ("Sent from my iPhone", "Get Outlook for iOS", localized) → `mua` (split out of a paragraph first).
- **`-- ` delimiter:** it and everything after → `signature` (or `footer` for list footers).
- **Sign-off + signature:** the last sign-off line ("Thanks," "Best regards," and localized forms) in the last 8 blocks. The sign-off and the name on the next line stay (it is natural to hear "Thanks, Maya"). Following lines or blocks that look like contact information become the signature: phone, e-mail, URL, title or company words, address, pronouns, ornaments, using talon / Carvalho-Cohen features. A P.S. stops it. Without a sign-off, only a final block of 2–8 short lines with at least 4 contact features counts.
- **Disclaimers** in the second half → `disclaimer` (two lexicon hits, or one strong one: confidential / privileged / intended recipient / before printing).
- **Technical:** raw header lines pasted by bounces (Received:, DKIM-Signature:, X-…) → `technical` (shown, never spoken).
- **Meeting boilerplate:** join links, dial-in numbers, meeting IDs, passcodes, "Reply for …", "Sent by Google Calendar", and an invitation's Guests list → `nav`.
- **Designed-mail navigation:** a paragraph that is one short link ("MY ACCOUNT") or a row of links ("Release · Allow sender · Block sender") → `nav`.
- **Layout rows that are label/value pairs** ("Order Number | 220493905") read as one line: "Order Number: 220493905" — unless both cells are links ("Your Orders | Your Account" is navigation). When the label and the value are separate blocks ("When" / "Tuesday…", "Order ID:" / "113-…"), the read plan joins them (`speak.ts` `tidy`), and a label left with no value is not said.
- **Responsive duplicates:** a run of ≥ 3 blocks that repeats the run right before it (desktop and mobile copies) is dropped.
- **Footer:** from the end, blocks with footer evidence (unsubscribe, "you are receiving this", ©, privacy/terms, postal address, do-not-reply, FDIC …), plus short sentence-less bits between them. It needs 1 piece of evidence for designed mail and 2 for conversational mail; small print (all text ≤ 12 px) counts as evidence in designed mail. The region grows upward only while evidence keeps coming (more than 3 blocks without new evidence ends it — a receipt's label/value rows stay content), and a rule above it ends it. Headings, tables and list items are never footer.
- **"-- " delimiter used as a separator:** when long prose follows (a talk abstract, a bio), the signature stops at it.
- **Markup signatures must be signature-sized** (≤ 1,000 characters and not most of the message): Outlook's `#Signature` sometimes wraps a whole pasted newsletter.
- **Outlook's reply header must carry a header** (From:/Sent:): an empty `#divRplyFwdMsg` (redirects, list re-sends) is not quoted history.

---

## 6. The semantic model

### 6.1 Blocks (`types.ts`)
`MailBlock { kind, zone, text, level?, ordered?, index?, rows?, header?, src?, alt?, width?, height?, href?, links?, meta?, rtl?, strong? }`

- **Kinds:** paragraph, heading, list_item, table (data tables only; layout tables are linearized), image, button, separator, code, forward_header, attribution.
- **Zones:** body, forward, quote, signature, mua, disclaimer, footer, banner, preheader, nav.
- **Paragraphs:** Gmail writes one `<div>` per line and an empty `<div><br></div>` between paragraphs; Outlook writes `<p class=MsoNormal>` with no margins. Both are treated as *lines* of one paragraph (`\n` in `text`), with blank lines as boundaries. Real `<p>`s and spaced divs are paragraphs.
- **Style:** `designed` vs `conversational` from layout tables, `@media`/rich CSS (Word's own CSS excluded), images ≥ 100 px, backgrounds, buttons, `List-Unsubscribe`, `<center>`.

### 6.2 Speak / skip / summarize (`speak.ts`, `read-plan.ts`)

| What | Spoken as |
|---|---|
| body / forward paragraph, heading, list item | Verbatim (sentences ≤ 200 chars from the one splitter). A short line with no closing punctuation followed by a capitalised line is a sentence boundary ("Hi Greg" / "Are you free…"). In designed mail only, a digest teaser cut off with "..." ends at its last full sentence — only when it is a real teaser (it carries or is followed by a link or "Read more", or ends on a word cut short or on a word no sentence ends on: "…the label to the..."). "Not sure about catering yet..." is read as written. |
| forward header | "Forwarded message from Lena Fischer, sent November 3: Venue photos." (To/Cc never read) |
| data table | "A table, 5 rows by 3 columns: Time, Team, Room." Then rows one by one when there are ≤ 8 rows and ≤ 5 columns. Label/value tables: "When: Tuesday …. Location: Room 204." |
| image in body | "Image: <alt>." only for meaningful alt (not "image", "logo", "… icon", file names, sizes, URLs, nor the sender's own name). Other images counted once: "2 images." |
| first heading that repeats the subject | Skipped (the card shows the subject; the intro says it) |
| a line that is only contact details ("dana@example.org", "Name <address>", "address · phone") | Shown, not spoken |
| a Gmail emoji reaction | "Reacted with thumbs up." (shown as a chip in the thread view) |
| delivery failure (bounce) | The explanation is read; "More info for email admins", error details, hops and original headers are `technical` |
| punctuation-only lines ("·", "|") | Skipped |
| button | "Button: Track your package." when the email has ≤ 3 buttons |
| invitation | "Invitation: Grant proposal check-in, Tuesday, December 1, 3 PM to 3:30 PM, Room 204, Science Center. From Dana Ortiz." (the zone is named only when the listener's zone is unknown — "8 PM to 8:30 PM UTC"; all-day and floating times are said as written) Then the description lines the body doesn't already say, without join/dial-in boilerplate. The body is skipped only for a real invitation (METHOD REQUEST, CANCEL or ADD, not an attached `.ics`) whose body the event already covers (at most 3 new words, or 20 %, beyond the event's own text); otherwise it is read after the note — "can you send me the slides by Monday?" next to an invite, a booking confirmation with an `.ics`. |
| preformatted (ASCII table, code) | "A preformatted block, 12 lines." |
| attachments | "Attachment: Venue rates 2027.pdf." (.ics excluded) |
| quote, signature, mua, disclaimer, footer, banner, preheader, nav, separator, attribution | **Never spoken** |

`ReadBlock` gained the kinds `table | image | note` and optional view fields (`level, ordered, index, rows, header, src, rtl`). These are not hashed, so `planHash` is unchanged and plain-text plans keep their old hashes (the contract fixtures pass untouched). A client that does not know a kind renders it as a paragraph.

### 6.3 Text for people and for the model (`text.ts`)
- `readerText`: body and forward blocks. Used for Copy, Listen and excerpts.
- `agentText` (behind `messageBodyText`): light markdown (headings, `-` and `1.` lists, `a | b | c` rows, `[image: alt]`, `[button: text → host]`, inline links as `text (host)` with the real host after unwrapping redirectors). The signature after `-- ` (the model may be asked for a phone number). Quoted history as `> ` lines, which the existing `stripQuotedAndSignature` then cuts where only fresh text is wanted. Boilerplate is dropped. Mail stays wrapped as `<untrusted_data>` by the prompt, unchanged.

### 6.4 Spoken normalization
Display text is never changed. `toSpeech()` (voice/text.ts) maps each display segment to what the TTS hears and already turns URLs into "there's a link". Implemented in `normalizeForSpeech` (inside `toSpeech`, so it applies to every spoken segment — agent replies too), conservative by design and pinned by a 153-case golden test (`scripts/render/speech-golden.mjs`): currency ("$4,250.00" → "$4,250"; "$1,000,000" / "$1M" → "1 million dollars"); times ("3pm" / "3:30 p.m." → "3 PM" / "3:30 PM"; "12pm" → "noon"); capitalised month and weekday abbreviations before a date ("Nov 3" → "November 3", "Tue, Dec 1" → "Tuesday, December 1" — never "he sat, then"); slash dates ("3/14/27" → "March 14, 2027", US order, only when unambiguous); "December 02" → "December 2"; codes spelled in full and grouped for listening — one-time codes, PINs, confirmation / booking / promo codes ("S A V E B I G, 2 0 2 6"); "ending in 6 7 8 4" only for long tracking / account / invoice / Amazon-style order numbers; e-mail addresses as words ("dana at example dot org"), machine-made ones as "an address at example.com"; IP addresses as "an IP address"; a URL inside a sentence as "a link to example.com", one standing alone as "There's a link."; "&" → "and", "w/" → "with", "e.g." → "for example"; ALL-CAPS lines lower-cased as a whole (known acronyms such as UPS or IRS, and words with no vowel, keep their capitals); repeated "!!!" → "!"; emoji dropped except in a reaction or an emoji-only message ("thumbs up"). The sentence splitter no longer breaks after "Oct." / "Rm." / "U.S." before a number. Left alone on purpose: "3/4", "St.", "Dr.", years, quantities ("12,500 people", "1500000 visitors"), 5-digit numbers (ZIP codes, amounts), versions ("2.5"), dashed phone numbers.

---

## 7. The visual render

### 7.1 Isolation and security
- One `<iframe srcdoc>` per HTML message with `sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"`. **There is no `allow-scripts`**, so nothing in the email can run. `allow-same-origin` exists only so the parent can measure height, wire links and toggle quotes from outside.
- CSP inside the document: `default-src 'none'; img-src 'self' data: blob:; style-src 'unsafe-inline'; font-src data:; media-src 'none'; base-uri 'none'; form-action 'none'`, plus `<meta name=referrer content=no-referrer>` and `<base target=_blank>`. (The lab adds `https:` to `img-src` because it has no proxy ticket.)
- **Defense in depth:** the analyzer already removed scripts, frames, forms, SVG/MathML, VML, comments, event handlers and script URLs. DOMPurify runs again in the browser as the last step, with `SANITIZE_DOM` (anti-clobbering) on.
- `position: fixed/sticky` → `static`; `z-index` clamped; `expression()`, `behavior`, `-moz-binding`, `@import`, `@font-face` (a tracking channel) and `javascript:`/`vbscript:`/`data:text` URLs removed from styles and sheets.
- **No string rewriting after sanitizing.** Every change (image URLs, cid, link attributes, colour adaptation) happens in DOMPurify's `afterSanitizeAttributes` hook on nodes. Post-sanitize regex is how Tuta and Skiff were exploited.

### 7.2 What is kept
Everything else a modern engine renders: `<style>` (head and body; `@media` kept), tables and presentational attributes, backgrounds, gradients, web fonts by name. Because each email is its own document, there is no need to prefix classes or limit selectors as Gmail must.

### 7.3 Themes and dark mode (`visual.ts`, `color.ts`)
- **native** (conversational mail): transparent frame on the dark card, light text, the system UI font at 15/1.55. Inline colours are adapted: a text colour with less than 4.5:1 contrast on the surface keeps its hue and has its lightness mirrored and lifted until it reads. Light backgrounds move to the dark pole (white → transparent; tints → deep tints, with readable text on them). Highlights stay highlights; red stays red.
- **paper** (designed mail, always the default): the email as designed, on a white card with rounded corners (Gmail web's choice). `<body>` attributes (bgcolor, background, text, style, class) move to a wrapper `div[data-fm-body]` so they survive sanitizing — Gmail does the same (Mix's gradient body was lost without it).
- **sender** ("Dark" on designed mail that ships `prefers-color-scheme: dark` rules): `color-scheme: dark` on the frame, so the email's own dark rules apply.
- **recolor** ("Dark" on designed mail without dark styles): the native adaptation applied to designed mail; images untouched; "Original colors" restores. The choice is remembered per message for the session.
- **Width media queries are judged like Gmail web judges them.** Gmail web evaluates a sender's `max-width`/`min-width` queries against the browser window, not the message column, so a desktop reader gets the desktop layout even in a 640 px pane. FloMail does the same: while the app window is at least 768 px wide (followed across resizes), `atViewportWidth` (`css.ts`) resolves width conditions for an 800 px window (a failing query is dropped, a satisfied condition is removed, a unitless length makes the query invalid, as in a browser). `device-width` is left to the frame (the screen's width), and `not …` queries are left to the frame width. Phones keep the frame-width behaviour, as Gmail's apps do. The analysis never sees the viewport: what is read does not depend on the window.
- **The email's colour-scheme media queries are resolved for the theme**, not left to the browser: `@media (prefers-color-scheme: dark)` follows the reader's OS inside the frame, so a dark-OS reader would get half of a sender's dark design on the white paper card. Paper, native and recolor keep only the light queries; sender keeps only the dark ones.
- **Contrast safety net** (native, sender, recolor): after load, any text whose computed colour has < 3:1 contrast with the opaque background it sits on (background images skipped) is set to a readable light or dark.
- Never `filter: invert()`.

### 7.4 Images and trackers
1. **Pixels removed by the analyzer:** width or height ≤ 3, hidden via inline style, or a known open-tracking host or path (`lexicon.ts`, seeded from HEY/Proton-style lists). They are counted in `MailDoc.trackers`.
2. **Remote images → `/api/mail/image?u=…&t=…`.** The route uses SSRF-guarded fetch on every hop (`guardedFetch`), sends no cookies or referrer and a generic UA, accepts image types only, caps at 10 MB, streams, sets `Cache-Control: private, max-age=86400` and serves SVG under a sandboxing CSP. The ticket is `base64(uid).exp.HMAC`, minted by `POST /api/mail/image-ticket` for a signed-in user, valid 12 h, keyed from `IMAGE_PROXY_SECRET` or `GOOGLE_CLIENT_SECRET` (domain-separated; no new deploy config). There is a per-user rate limit.
3. Until the ticket arrives, or if the proxy is down, images are held back and "Show N images" appears. "Ask before showing images" is a one-prop change (`askForImages`) for a future setting.
4. **Sizes as designed.** In designed themes only images outside table cells get `max-width:100%` (a percentage max-width makes an image's min-content width 0 in Chromium, which collapsed auto-layout cells: logos, app badges and icons shrank or vanished), and the `height` attribute is honoured (no blanket `height:auto`). An image the frame did shrink keeps its ratio (`keepRatio`). Images with no `src` that size a layout (spacers) are kept. The reader views (`ReaderBlocks`) show a picture at the size the sender laid it out at (its width, else its height), so a 2×-resolution badge is not blown up to the card width.
5. **cid:** small parts Gmail inlined become `data:` URLs at once. Others are fetched through the Gmail attachments API after load and swapped in as `blob:` URLs (DOM, no reload).

### 7.5 Links (`links.ts`)
- Every link opens with `target=_blank rel="noopener noreferrer"` via `openExternal` (the in-app browser on iOS), which opens only http(s), mailto, tel and sms URLs. The real destination is the hover title, with Google `/url?q=`, Safe Links and Proofpoint unwrapped for display only.
- The frame's click handling is wired as soon as each document is interactive, not at its load event (which waits for every image — seconds on a slow proxy, the moment a phish is most likely to be clicked). `e2e-render.mjs` stalls an image and clicks a mismatched link to prove it.
- When the visible text is a URL or domain whose registrable domain differs from the destination's, or the destination is a raw IP, FloMail asks first: "This link says … but goes to …". ESP click-tracking redirects do not trigger this warning (Thunderbird's false-positive lesson).

### 7.6 Plain text (`PlainBody.tsx`)
Paragraphs reflow when most lines are 55–80 characters (hard wraps); short lines (addresses, sign-offs, poems) keep their breaks. Lists, headings, rules and monospace preformatted blocks are rendered as such. URLs are linkified. Quoted history sits behind "•••"; the signature and footer are muted.

### 7.7 Reader rendering (`ReaderBlocks.tsx`): voice mode
The voice screen shows the **read plan**, not the HTML — in v2 through the seam the voice screen reserved for this workstream (`src/components/voice/focus/EmailBody.tsx`: the document, its earlier messages, the reply's original), the short-email read in place (`PlanBody`) and the reading view, so showing, reading in place and reading aloud are the same words in the same layout. What is on screen is exactly what is heard, with every sentence a span the audio clock lights. Headings are bold, list items get • or a number, tables show the spoken summary line followed by a compact table, images appear (proxied, capped at 40% of the viewport height) above their alt line, notes are muted italic, attachments small. Quotes and signatures are not shown as text and never read; as VOICE-UX §4.3/§9.2 ask, a quiet chip row ("Earlier messages ›", "Signature ›") after the message says something was left out and opens the original. Photos appear as thumbnails (≈120 px in the card); URLs inside sentences show as a host chip ("conf.example ↗") while the voice says "a link to conf.example"; tables show their summary line, then the table with one highlighted row per spoken row. The original email is one tap away: **"Original"** in the read row (and "N images · Original" for image-only mail) opens a full-screen sheet with `EmailBody` — the email exactly as the thread view shows it.

### 7.8 Fit
As soon as the document is interactive (not at its load event, which waits for every image) and on every resize, for designed themes: a wide **data** table (rows of three or more cells, no pictures, sticking out of its own container; all such tables together under three quarters of the text — a bounce's "Message Hops", a report) is put in its own sideways-scrolling box first, so it does not shrink the rest of the message. Conversational mail (native theme) reflows instead; a table that still cannot fit (a pasted spreadsheet) scrolls sideways — numbers never break mid-figure, only links in cells and Outlook's link-preview cards may break anywhere. Then, if the document is still wider than the frame, the body gets CSS `zoom = frame / content` (floor 0.45; below that the frame scrolls sideways — it never clips). Responsive mail rarely needs it: its `@media` rules see the frame width (phones) or a desktop window (desktop, §7.3). The paper card's body is `box-sizing:border-box`, so a sender's `body{width:100%}` does not overflow by the card's padding. Height follows a ResizeObserver plus image load events.

### 7.9 Quoted history
A "•••" chip (Gmail's "show trimmed content") is placed before the first quoted element; tapping it toggles `fm-show-quote`. Forwards are never collapsed. If a message has *no* author text outside its "quote" (a redirect, a list re-send, a forward with no note), the quote is the message: it is shown and read (talon's rule).

### 7.10 Small things that matter
Bare URLs in HTML text become links (as Gmail does). Double-encoded entities ("Children&#39;s") are decoded. Gmail's emoji-reaction part and TNEF/`winmail.dat` are not attachments. A single-byte charset label on bytes that are valid UTF-8 is read as UTF-8 (Outlook and list servers re-label without re-encoding: "weâ€™ve" → "we’ve").

---

## 8. Calendar invitations
`calendar.ts` reads the first VEVENT: SUMMARY, DTSTART/DTEND (TZID via Intl, Windows zone names mapped, UTC, floating, all-day, DURATION), LOCATION, DESCRIPTION, ORGANIZER, ATTENDEE (CN, PARTSTAT), STATUS, SEQUENCE, a simple RRULE in words, and the join URL (Zoom, Meet, Teams, Webex). `CalendarCard` shows it above the email in the viewer's zone, plus the organizer's zone when it differs, with Updated and Canceled states and a "Join <host>" button. The join link comes from X-GOOGLE-CONFERENCE / X-MICROSOFT-* only when it is https, has no credentials and is on a known meeting host (Zoom, Meet, Teams, Webex); otherwise from a meeting link in LOCATION or DESCRIPTION, or none. All-day and floating events are wall-clock times (never shifted by zone). When Gmail sends the `.ics` as an attachment instead of inline text (Google Calendar invites), `fetchThread` fetches it by attachmentId (≤ 256 KB, 3 s timeout, failure just means no card). Answering an invitation is an action and out of scope here.

---

## 9. The render lab and the corpus
- **`/dev/render-lab`** (404 whenever `NODE_ENV` is production — no override). It shows the synthetic fixtures and the local corpus side by side: Gmail reference screenshots, the thread view, the voice card (the real `EmailCardContent`), the reading view, and the spoken script annotated with what TTS hears (`toSpeech`) and what is skipped, by zone. URL parameters: `id`, `w`, `theme`, `solo=thread|card|reading|script|gmail`.
- **Corpus:** `.render-corpus/<threadId>/` (git-ignored) holds `<id>.eml` and `<id>.gmail.json` (Gmail's own payload, so the lab runs the exact production path), `meta.json` and `*.png` Gmail references. It is filled by `scripts/render/export-label.mjs`: a read-only token (`gmail.readonly` downscoped on refresh; the script refuses if write scopes come back), the label `flomail-read-in-chrome` only, `messages.list` + `messages.get` raw/full. The lab's dev route can import the same way for a signed-in user. Real mail is served only to a signed-in user or to the batch script's one-time local token.
- **Batch:** `node scripts/render/shots.mjs` screenshots every message × {thread, card, reading} × {390×844, 1280×800} × {dark, light} and writes `scorecard.json`:
  - visual: overflow, zoom, smallest effective font, low-contrast text, broken images, load time;
  - voice: URLs, e-mail addresses, markup, header lines, boilerplate words or quoted text in the spoken script, longest sentence.
  
  Fixtures go to `scripts/render/out/` and the corpus to `.render-corpus/_shots/` (both git-ignored).

## 10. Tests
- `scripts/render/fixtures/build.mjs` generates 24 synthetic RFC 822 fixtures: plain personal, Gmail reply chain, Outlook desktop reply (MsoNormal, conditional comments, disclaimer), Apple forward with cid image and PDF, Gmail forward with a data table, a 600 px newsletter (preheader, view-online, VML button, social row, footer, pixel, @media), dark text with no background, receipt data table, calendar invite (text/calendar + .ics), RTL Hebrew, broken and hostile HTML (mXSS, fixed overlay, javascript: URLs, forms, meta refresh), windows-1252 + format=flowed + quote levels, phishing link mismatch, Outlook mobile + Yahoo quote, short Gmail HTML, an images-only promo, a mailing-list footer, a verification code, plain-text marketing with URLs, forward-as-attachment, a Gmail emoji reaction, partial sender dark styles, a mismatched link above a slow image, and a delivery-failure report with a wide data table.
- `node scripts/test-render.mjs` checks MIME, zoning, blocks, the spoken script, links, colours, calendar and CSS per fixture against `expect.json`. It also runs the hostile fixture through the browser sanitizer path (Playwright).
- `scripts/render/test-units.mjs`: table-driven cases for the speech and zoning heuristics that the final review found under-tested (attachments by cid use, teasers, invitations vs bodies, Join links, intro joins, attribution lines, link annotation).
- `scripts/render/test-hostile.mjs`: CPU budgets for regex and structural shapes, and *silence* checks: CSS-hidden text must stay out of the read plan, the agent's text and the reader's text however the cascade is attacked (padding, budget exhaustion, unsupported selectors, deep nesting, a body derived from the HTML).
- The existing suites stay green: tsc, test-voice, test-brain (run it with `TZ=America/New_York`; one fixture assumes it), test-intelligence, e2e-focus, e2e.

## 10b. Results on the real corpus (132 threads, 174 messages from `label:flomail-read-in-chrome`)

- **Before / after** (the old code at `c8defe5` and this branch, same Gmail payloads, latest message of each thread, the corpus-report checks): threads whose spoken script has a flagged sentence 112 → 16 of 132; flagged sentences 1,214 → 16 (markup 940 → 0, boilerplate 204 → 5, e-mail addresses 51 → 11, encoding debris 18 → 0, quote 1 → 0); "there's a link" inside sentences 815 → 16; words spoken 69,086 → 45,030 (median per thread 238 → 112; threads over 300 words 48 → 17); nothing reads empty either way. The remaining flags are real content (an address someone asked you to write to; an article that mentions "terms").
- **Voice scorecard** (`scripts/render/corpus-report.mjs`): spoken scripts checked for URLs, e-mail addresses, markup, header lines, boilerplate words, quote markers and encoding debris. First run: 152 markup, 41 boilerplate, 38 address, 3 encoding, 1 header, 1 quote hits, and 2 threads that read *nothing* (an Outlook re-send zoned as quote; a newsletter inside Outlook's `#Signature`). After iteration: 0 markup, 0 quote, 0 empty reads; the remaining boilerplate hits are mostly real content that happens to mention "terms" or "you are receiving this email to …".
- **Fixes the corpus drove:** mislabeled UTF-8; `font-size:0` wrappers (Grubhub's whole body was "hidden" and its junk text part read instead — CSS); empty Outlook reply headers; oversize `#Signature`; body attributes lost (Mix); footers stopped by trailing images or eating receipts; responsive duplicates (LinkedIn); Gmail emoji reactions; raw bounce headers; Zoom / Calendar boilerplate; label/value receipt rows; double-encoded entities; "-- " before an abstract.
- **Visual** (`scripts/render/shots.mjs`, images served from a local cache fetched once on the Mac so the cloud run is offline): no script ran on any message; overflow only where the zoom floor (now 0.45) is reached; low-contrast flags in dark themes led to the contrast safety net and to making paper the default for designed mail.
- **Gmail references** for a sample (DoorDash, Mix, Comedy Studio, Grubhub, LinkedIn) are in the corpus and shown in the lab. Gmail additionally shows an order card from schema.org JSON-LD (Grubhub) — a good next step (§12).

## 10c. Side by side with Gmail (57 threads, every kind of mail in the label)

**Method.** 57 threads stratified across the label (personal conversational 14, personal plain 2, receipts 9, account notices 6, institutional notices 4, social 4, newsletters 6, promotions 10, an invitation, a bounce). Each was opened read-only in Gmail web (Greg's Chrome, a desktop window; the whole message measured and captured by scrolling `div.a3s`), and shot in FloMail's thread view at 1280×800 (light/paper, the desktop pane) and 390×844 (the default theme). `stitch.py` put the three side by side (`.render-corpus/_compare/<id>.png`, git-ignored). Five reviewers, one per kind, judged every thread against Gmail and listed each difference with a severity. After the fixes, two fresh reviewers re-checked all 57 against the same Gmail captures and looked for regressions (they found two, both fixed, below).

| Kind (threads) | First review: worse / minor / match | After: worse / minor / match / better |
|---|---|---|
| Personal (16) | 7 / 4 / 5 | 0 / 11 / 5 / 0 |
| Receipts, invitation, bounce (13) | 3 / 7 / 3 | 1 / 8 / 4 / 0 |
| Account and institutional notices (10) | 2 / 4 / 4 | 0 / 4 / 6 / 0 |
| Newsletters (8; 1 not comparable) | 1 / 2 / 4 | 0 / 2 / 5 / 0 |
| Promotions (10) | 3 / 3 / 4 | 0 / 4 / 5 / 1 |
| **All 57** | **16 / 20 / 20** | **1 / 29 / 25 / 1** |

"Minor" means a difference a reader would notice only side by side (a few pixels of size, an icon, a line wrapping). The one "worse" after the re-check was the bounce (the Message Hops table zoomed the whole message to the floor); the data-table rule in §7.8 is the fix. "Better": Gmail's image proxy turned Trip.com's transparent logo strip black.

**What the comparison found and fixed.**
- Desktop got phone layouts (DoorDash, Uber Eats): width media queries now see a desktop window on desktop (§7.3).
- Logos, badges and icons shrank or vanished in layout cells (Zillow, Whole Foods, Mix, Xfinity, a Google security icon): image sizing as designed (§7.4).
- A frame stuck at 120 px until every image had loaded (Comedy Studio): setup when the document is interactive.
- The paper card overflowed by its padding: `box-sizing:border-box`.
- Outlook link-preview cards clipped on the phone; `white-space:pre` blocks (bounce headers) ran off the card: `pre` becomes `pre-wrap`.
- `multipart/mixed` text parts after the HTML (a Mailman list footer) are shown, as Gmail does, and never read (a list-footer pattern). The invitation file is listed once (Google sends it twice; Outlook once, as the calendar part itself). Outlook's `~WRD0001.jpg` is not an attachment.
- A styled `<button>` (Apple's "Turn Off Renewal Receipt Emails") keeps its box. `<pre>` keeps its `<br>` line breaks (receipt card lines).
- Receipts read as label/value pairs; a 12-digit document number is not a dial-in number; a label whose value is the reader's own address is dropped with it; "Thank You." followed by more of the notice is a closing line, not a sign-off.
- Adobe Campaign and Salesforce Marketing Cloud click trackers no longer trigger the link-mismatch warning (Xfinity).
- The calendar card's Join button and footer wrap on a phone.
- The screenshot script waits for every image to decode.

**Still different from Gmail** (none high or medium after the re-check): Gmail's order and delivery cards from JSON-LD (Grubhub, Uber); Gmail trims a message repeated from earlier in the thread, FloMail shows it in full; text with no font size is 16 px in the paper card where Gmail uses 13 px (LinkedIn); a few senders' own rules Gmail drops still apply here (KuCoin's near-black links, underlined Peacock terms, Mix's ≥640 px padding); fine print in zoomed promos is 7–10 px on a phone; Google Groups footers are as prominent as the message; a ~9 px white ring around PBS's grey background; Peacock's two columns on a phone; calendar guest lists, RSVP state and dial-in numbers are not shown or tappable. Gmail's capture showed no body for one newsletter, so it was not compared.

## 11. Compatibility, performance, risks
- **Additive only:** `EmailMessage.inlineImages`, `calendar`, `calendarMethod`, `reaction`; `Attachment.contentId`, `inline`; `ReadBlock` kinds and view fields; `ReadPlanOptions.tz`; `messageBlocks(message, {tz})`; `paragraphText` now also includes heading and list_item blocks (what a short email's intro reads), joined with ". " (", " between list items) when a piece has no closing punctuation — `introText(blocks)` returns the text and each block's offset, which the voice card's tint uses; `item.ts` `latestFacts(thread, tz?)` / `introFacts(…, tz?)` and `read-aloud.ts` `planFor(thread, cursor, tz?)` (optional parameters; the read-aloud tool now passes `ctx.tz`). `ProfessionalEmailRenderer` gained an optional `getAccessToken`. Two behaviour changes outside rendering, both safety: `openExternal` (`src/lib/native.ts`) refuses schemes other than http(s), mailto, tel and sms; `messageBodyText` falls back to the v1 HTML flattening only when the pipeline throws, not when it finds no visible text (the flattening would hand the agent exactly what the sender hid). `parseGmailMessage` and `decodeHtmlEntities` moved to `src/lib/mail/gmail-message.ts` (no mimetext) and are re-exported from `gmail.ts`.
- **`attachments` keeps its v1 meaning** (every named part Gmail can serve by attachmentId — forwards re-attach them), including images the body shows inline, which now carry `inline: true`; lists, the paperclip (`hasAttachments`) and the read plan leave inline ones out, as Gmail does. "Inline" means a cid: image the HTML shows — not the Content-Disposition: Apple Mail sends PDFs and photos as `inline`, and those are listed attachments. Parts without an attachmentId are not listed (as in v1). `EmailMessage.bodyFromHtml` (new, additive) marks a `body` that parsing derived from the HTML because there was no text/plain part: it holds whatever the HTML hides, so it is never used as a plain alternative.
- **Hash:** the scheme is unchanged and the contract fixtures pass, but the plan *text* of most messages changes (that is the improvement: signatures trimmed, list items and lines as their own sentences), so their hashes change — for plain-text messages too (an earlier draft of this spec said otherwise; review 1 caught it). Effect: a read position saved before the deploy no longer matches and the read restarts from the top, once. Server and client compute the same hash when they use the same zone: the client sends its zone with every turn and the server now passes `ctx.tz` into every plan, so an invitation's time is the same text on both sides.
- **Performance:** the analyzer takes 1–15 ms per fixture; real corpus p50 13 ms, p90 44 ms; the 150 KB nested-table worst case ≈ 80 ms. Every pass is linear: the hostile suite (`scripts/render/test-hostile.mjs`) times regex shapes *and* structural shapes (a parent with 40k URL text nodes, 40k "©" anchors before a heading, 80k paragraphs, 20k siblings under `:nth-child`/`~` rules) and asserts that hidden text stays unread. HTML beyond 600 KB is not analyzed (the corpus peaks at 242 KB; Gmail clips at 102 KB) and the semantic pass keeps at most 4,000 blocks, so the worst input costs ≈ 1 s once: it is memoized per message (64 entries and 12 MB at most, every analyzable size included, no parse trees kept; the server drops the annotated HTML).
- **Open risks:** DNS rebinding window in the proxy (as for existing guarded fetches); quote detection by content hashing across the thread (Gmail's approach) is not done yet; signature detection is heuristic; recolor is per message, not per sender; RSVP actions are out of scope; `zoom` needs Safari 4+/Chrome/Firefox 126+.

## 12. Next steps (after this pass)
A 13 px base size for unsized text in the paper card (Gmail's `font-size:small`), checked against the corpus; thread-aware quote dedupe (hash paragraphs against earlier messages); a golden corpus of spoken normalization against both voices; "Ask before images" setting; per-sender dark preference; image proxy cache; ical.js for recurrence; schema.org JSON-LD cards (orders, deliveries, flights) as Gmail shows them.

## 13. Critique log
### Review 3 — independent code review of the Gmail-comparison changes (fresh reviewer; repros in copies, corpus fit measured in Chromium)
All suites green; five should-fixes, all fixed:
- **A second quadratic stall**: comments between tabs rebuild a whitespace run the HTML parser had capped, and the new desktop media-query resolver split it on `\s+and\s+` (11 s on 160 KB; the analyzer's own media matcher had the same stall before this pass, 14 s) → `splitBlocks` collapses whitespace in every prelude (7 ms and 0.1 s now); two hostile-suite cases.
- **Signatures without a sign-off read aloud**: the receipt-label guard also caught "Office: / Cell:" → a signature's own contact labels are exempt.
- **Pasted spreadsheets broke mid-number** in the native theme (`td{overflow-wrap:anywhere}`) → only links in cells may break anywhere; a wide table scrolls.
- **Reader pictures letterboxed** by an inline width under the height caps → the design size is a cap (`max-width` / `max-height`), the picture keeps its ratio.
- **Setup at "interactive" ran before images had sizes**: Mix's flush logo decided too early (now on the image's load); the data-table "no pictures" test read natural widths that are 0 before load (now any image without a small declared width counts); three 600 px layout sections could each pass the text-share test (now all boxed tables together stay under three quarters).
- Nits fixed: unitless widths, `device-width` left to the frame, the desktop decision follows window resizes, inline parents (`<font>`) no longer bypass the container test, `graphics` no longer matched as a calendar type and two bare calendar parts list one file, the button's box comes from a zero-specificity rule so the sender's classes still apply (and a class-hidden button is not read). A pre-existing gap: `<div popover>` text (hidden by the browser) was read — it is hidden for the analysis now. Left as is: a fluid image in a table cell on one corpus thread zooms 0.97 → 0.89.

### Side by side with Gmail (five reviewers on 57 threads, then two fresh reviewers re-checking all 57)
16 threads were worse than Gmail at first, 1 after (§10c). The re-check found two regressions in the fixes, both fixed: an Outlook invitation (only a `text/calendar` part) lost its `invite.ics` when the Google double was deduplicated; Apple's restored button ran past a phone's edge until it got `box-sizing:border-box`. It also confirmed that every earlier high and medium issue was gone. Before and after, every block and plan sentence of the corpus was compared (no unintended text changes), and attachment lists were compared message by message.


### Round 1 — engineering and security (independent reviewer, repros against the working tree)
Verdict: isolation sound (no script, no unproxied remote load — CSP stopped every CSS trick), pipeline around it not ready. All findings fixed:
- **P0** sender-supplied `data-fm-*` could drive FloMail's own phishing dialog ("Open paypal.com" → evil) and hide text from voice → stripped in `clean()`; only the analyzer's own `data-fm-zone`/`data-fm-body` pass the sanitizer; the hook-set ones are always cleared first; the frame recomputes `linkInfo` at click time.
- **P0** exponential regex in the file-name-like alt test (55 chars ≈ 6 s, doubling every 2) → linear rewrite, length caps on every heuristic input, audit of nested quantifiers.
- **P0** 17 KB of nested tables overflowed the recursive walks; no error boundary → tree flattened past 160 levels at parse; `analyzeMessage` falls back to plain text on any throw; `MailErrorBoundary` around the email body, the voice card text and the reading view.
- **P0** UTC invitations were read in UTC with no zone (no caller passed `tz`) → zone threaded through every plan; when unknown, the zone is said ("8 PM UTC"); all-day and floating times are wall-clock (no conversion), so every runtime says the same day.
- **P1** quadratic plain-text zoning and CSS scans (seconds per MB) → hoisted / bounded; size budgets above. Memo bounded by bytes; the server doesn't keep the annotated HTML.
- **P1** CSS-hidden and `<noscript>` text was read aloud (audio-only phishing / prompt injection) → a small selector matcher (descendant/child combinators, attribute tests) for `display:none`, `visibility:hidden`, zero-height clipped boxes; `<noscript>` dropped.
- **P1** link warning bypassable with any `go.`/`click.` host, any `?x=https://…`, or google `/amp` → only Google `/url`, Safe Links and Proofpoint are unwrapped (and only to http(s)); only a curated list of big-ESP trackers is exempt.
- **P1** speech normalization garbled "sat," / "sun,", codes, "UPS" → rewritten with a golden test (`scripts/render/speech-golden.mjs`).
- **P1** one bad byte turned UTF-8 into mojibake → non-fatal UTF-8 when the bytes contain UTF-8 sequences. **P1** AMP alternatives listed and read as attachments → unnamed `text/*` alternatives ignored. **P1** image proxy forwarded the compressed `content-length` (truncated SVGs) → not forwarded; 5 s timeout; per-user concurrency cap. **P1** frame height could only grow → content is measured; vh-sized content can't run away. **P1** `attachments` changed meaning → restored (above). **P1** hash claim → corrected (above).
- **P2** CSS escapes and a brace inside a string slipped past the CSS rewriter (CSP held) → escapes decoded and checked, string-aware splitting, `image-set()`/`src()` dropped, declarations split outside parentheses (data: URLs), cid MIME types validated. `<area>` links handled like `<a>`. Frame no longer re-sanitizes on every render; blob URLs revoked. The dev lab and its corpus route 404 in production with no override; `.render-corpus` excluded from Docker builds and output tracing. The CSP names the app origin explicitly (WebKit + srcdoc).
- Also from the corpus during the round: Gmail emoji reactions are a reaction ("Reacted with thumbs up"), not a message; delivery failures read the explanation and treat the admin sections as technical; image-only mail whose text part is just links reads "7 images" instead of fifteen "there's a link"s; small print counts as footer evidence only when it stands out; social icons/names in their own cells and "Follow X" rows are navigation; contact-only lines are shown, not spoken.
### Round 1 — adversarial UX / visual / listening (independent reviewer: 21 fixtures, ~60 corpus threads, 5 Gmail references, 42 threads listened to)
Verdict: close for conversational mail, not yet for designed mail on phones. All P0/P1 fixed:
- **P0** paper wasn't paper under a dark OS (sender's partial dark CSS fired inside the frame) → colour-scheme media resolved per theme (below); fixture 22 + a browser test under both OS schemes.
- **P1** phone width: production gave the email ≈ 280 px of 390 → designed mail is full-bleed on phones (8 px from the screen edges), the lab's thread pane uses the production spacing. Fit-to-width clipped the right edge → re-measured after zoom, widest fixed-width descendant counted, overflow scrolls instead of clipping; the page behind the inset takes the email's own (body or full-width wrapper) colour — no sliver.
- **P1** long Outlook/academic signatures read in full → the sign-off is searched in the last 16 blocks / ~1,200 characters, and after "Regards, Name" the signature runs to the end unless a P.S. or real prose returns; without a sign-off, a trailing run of up to 15 short contact lines.
- **P1** codes said as "ending in …", mixed-case shouting → spelled codes, whole-line case folding (§6.4).
- **P1** key content zoned as navigation (a shared folder's name after "…the following folder:", a headline) → a lone link inside the message's prose is content unless it reads like navigation; never after a line ending in ":"; label + value joined, labels with no value dropped.
- **P1** Google Calendar invites had no card and no "Invitation:" line (Gmail doesn't inline that ICS) → `fetchThread` fetches calendar parts by attachmentId (≤ 3 per thread, best effort), so the card and the spoken line work for the most common invite.
- **P1** AMP phantom attachment → ignored. **P1** receipts read like a screen reader → progress trackers ("Ordered · Shipped · Out for delivery · Delivered") not read, struck-through prices dropped from the reader, "Order ID:" joined to its value, two-link rows are navigation, legal tails after ©/FDIC/"a subsidiary of" become footer when the rest is mostly legal (`legalTail`), interface words and engagement counts ("Read more", "Watch now", "12 likes") are navigation, kebab-case/"Header for …" image names are not read, repeated labels said once, consecutive repeats dropped.
- **P1** reader tables showed every row twice → summary line, then the table with each row the highlight target for its sentence; colspans kept (`MailBlock.spans`). Images-only mail now shows "N images · Original" and its preheader (which is also spoken when nothing else has words); photos (cid and no-alt) appear as thumbnails. Plain-text links look like links; URLs in reader sentences are host chips. The link warning is a bottom sheet over the screen; suspicious links get an amber dotted underline. Broken images become a neutral alt box ("N images unavailable"). Paper gets a small inset. Forwards in the native theme are full contrast.
- **P2** done: splitter abbreviations, slash dates, IP addresses, link grammar, machine-made addresses, "December 02", emoji-only HTML replies, calendar card zone labels ("your time" / "Eastern Time (organizer)"), near-duplicate subject headings, "Original" in the reading view's header, "Signature ›" / "Earlier messages ›" chips only when something was actually skipped. Deferred: long-press link preview on touch; "read the first section" for very long reads; the recipient's own address/phone in receipts.
### Round 2 — engineering and security (fresh reviewer; all 742 regex literals run through `recheck`, every flagged one timed end to end)
Verdict: round 1's repros fixed, isolation holds, but the *classes* weren't closed. All fixed:
- **P0 CPU** — small emails still cost seconds: a cubic `toPx`, the junk-text test, `\s+$` on `<pre>`, `/ {3,}\S/`, open `[a-z]{2,}[.!?]` scans, the sentence splitter re-scanning its whole buffer for every ".", the new selector matcher (24 s on 17 KB), CSS comment stripping, the ICS parameter split, tracker-host and Proofpoint patterns, the ALL-CAPS run matcher on "0,0,0,…", and a quadratic sibling-by-sibling unwrap/remove. Each rewritten to be linear (equivalent bounded patterns, `trimEnd`, indexOf scans, one-pass child rebuilds); whitespace runs of 200+ are cut once at parse; selector matching is bucketed by key with a hard work budget. `scripts/render/test-hostile.mjs` runs 35 attack inputs through the real entry points, each in a killable worker with a 300 ms budget (all pass; the slowest real case ≈ 240 ms), and `scripts/render/check-regex.mjs` lints for the risky shapes.
- **P0** an opening "Thanks!" made the rest of a short reply a signature → a sign-off is never the first line, and is rejected when prose follows it directly.
- **P1** hidden text still read (28 of 29 techniques) → the hiding check is now a small cascade (`hideSheet` / `computedHiding` / `hidesElement` in `css.ts`): `@media` evaluated for a 390 px phone (min/max width, `not`, `only`, colour scheme), `@supports`/`@layer`/nested rules applied, last declaration wins with `!important` and inline origin respected, escapes decoded for reading, `:not()`, `+`/`~` and attribute selectors with `i`; hidden = display/visibility/opacity < 0.1/zero clipped boxes/off-screen/clip/clip-path/scale(0)/transparent text/text the colour of its background (unless over a picture)/tiny leaf type/closed `<details>`. 29 of 29 now silent; no corpus thread lost content.
- **P1** link spoofs: `google.attacker.example/url?q=` was "unwrapped" → only Google's own hosts; publishing hosts and shorteners removed from the exempt list; visible text normalized (NFKC, invisible characters, trailing dots); the frame checks `innerText`, not `textContent`; reader chips use the same check (amber + confirm).
- **P1** `legalTail` ate a newsletter's last article that mentioned "unsubscribe"/"bank"/"terms" → the anchor must itself look like a footer, legal share is measured by footer-like blocks; prose sentences need two pieces of evidence in newsletters, three in personal mail.
- **P1** a sender's `:root{color-scheme:light dark}` could make paper text white under a dark OS → `color-scheme` declarations dropped; the frame sets its own scheme with `!important` and paper's default text is black; `not … (prefers-color-scheme)` handled.
- **P2** the round-1 escape decoder created live separators (`\3b` → ";"), CSS nesting and an unterminated string slipped through → decoding may not create structure, braces never allowed in values, strings must close, preludes with ";" dropped (re-checked with a spec CSS parser). Repeated answers ("Yes / No / Yes") and emoji-only lines no longer deduped; the voice card's earlier messages no longer show agent markup; the calendar fetch checks size first and times out at 3 s; spread-argument overflows replaced; the plain-text fallback is clipped and linear; link and Original sheets trap focus, close on Escape and lock scroll; the image proxy queues at most 12 per user and answers 503 beyond; the frame stops oscillating heights; the image ticket is cleared on sign-out; U+202F normalized in invitation times.
- **For the other team** (not changed here): `intro-text.ts` still puts mail text into the intro prompt without `<untrusted_data>`; `messageBodyText` now returns the structured agent text (headings, `[image: …]`, `[button: … → host]`, `text (host)`); `paragraphText` includes headings and list items; `hasAttachments` ignores inline images; `toSpeech` wording changed (two of their test expectations were updated on this branch to match).

### Round 2 — adversarial UX / visual / listening (fresh reviewer; 22 fixtures, the corpus, the 5 Gmail references, 41 threads listened to)
Verdict: thread view at Gmail parity for designed mail on phones (DoorDash, LinkedIn, Comedy Studio, Mix match Gmail), conversational mail better than Gmail, voice for personal mail "excellent"; commercial mail still too screen-reader-like, plus two regressions. Fixed:
- **P0** the page colour behind the inset could come from any full-width box (fx_07 went navy) → only the body's own colour, or a full-width wrapper holding ≥ 60 % of the text near the top with luminance ≥ 0.4; a pixel check in `e2e-render.mjs` under light and dark OS. Gradient/image bodies now paint under the inset (no frame of fallback colour).
- **P0** hidden text and struck prices inside two-cell label/value rows were read (the row merge used a raw text walk) → every line we build skips what the reader can't see (hidden, struck, `<noscript>`), memoized per analysis.
- **P1** full-bleed left the old card chrome behind → the message card itself bleeds (transparent, no padding) with the calendar card and the Copy/Listen bar on the same edge. Conversational mail on phones now uses the full width too (header indented, body at the 16 px margin).
- **P1** voice, the reader chip and the agent repeated a phishing link's claimed site → the voice says "Careful: the link that says mybank.example actually goes to evil.example." (not for the sender's own click tracker), the agent text marks it, the chip is amber and opens the check.
- **P1** item titles in listings lost as navigation, CTAs read ("Get tickets" ×6), icon rows ("Image: TICKETS. Image: STREAM…"), engagement counts ("LIKE 12, 3 comments"), arrow links ("Shop groceries →"), end-of-mail link clusters → bold title links followed by their description are content; CTA and icon-row and link-cluster rules.
- **P1** receipts: "N/A" fields and the reader's own name and postal address are not read; offer terms (one promo read ~1,000 words of terms) → `finePrint`: footnote-marked or terms-dense paragraphs in the second half are footer (that promo now reads 136 words).
- **P1** codes: protected before case folding, letters-only codes after "code" spelled, grouped at letter/digit boundaries. **P2** dates without a year, ranges, "#304", "Qty", arrows, "6amPT", Google Docs/Drive/Meet, Zoom, Teams link names, footnote markers glued to words, soft hyphens across lines, long last sentences no longer cut at a comma, digest teasers ending mid-word cut at their last full sentence, "N images." only when pictures are most of the message, residual sideways pan, tiny broken-image boxes, invitations shown as a compact calendar card in the voice views, one-time codes shown large with Copy, "Long email · N min" on long reads.
- **Deferred:** reading only the first part of a long email (the voice reader has no stop place yet — `src/lib/voice/reader.ts`, other team); a transactional "gist" (merchant, status, total, arrival) from schema.org JSON-LD; "Image:" / "Button:" phrasing; the lab's reading pane is still a replica of `ReadingView`.

- **Prefers-color-scheme** (found comparing with Gmail during the round): the email's `prefers-color-scheme` media queries follow the *reader's OS*, so a dark-OS reader saw half of DoorDash's dark design on our white paper card (dark text on navy). The sanitizer now resolves those queries for the scheme we render: light for paper/native/recolor, dark only for "sender".

### Final review — independent pre-merge code review (fresh reviewer; repros against the branch)
Verdict "merge after fixes": isolation, the round fixes and compatibility held; four blockers and nine should-fixes, all fixed (two in parallel by a second engineer, then merged and re-run):
- **Blocker** attachments sent `Content-Disposition: inline` (Apple Mail's PDFs and photos) disappeared from lists, the paperclip and the read plan → `inline` now means a cid: part the HTML shows.
- **Blocker** the hiding cascade failed open: 1,001 padding rules, or a spent matching budget, let `display:none` text be read and handed to the agent → it fails closed (§5.1): no rule cap that drops hiding rules silently, rules naming unused classes dropped up front, descendant matching memoized, unevaluated elements count as hidden, and an *unverified* analysis reads the real text/plain part or nothing. Found while fixing it: with no text/plain part, the body Gmail parsing derives from the HTML (hidden text included) was used as the "plain alternative" whenever the visible text was short — closed with `bodyFromHtml`.
- **Blocker** quadratic passes the regex-only hostile suite couldn't see (`linkify` 35 s and `legalTail` 21 s on 1 MB) → each parent's children rebuilt once, a suffix array for `legalTail`, precomputed keys in `dedupeRuns`, a 4,000-block cap on the semantic pass, analysis capped at 600 KB of HTML and always memoized; the hostile suite now has structural shapes.
- **Blocker** "...get back to you..." lost its last words in personal mail → teasers are trimmed only in designed mail and only when they are teasers (§6.2).
- **Should-fix** an attached or PUBLISH `.ics` silenced the email's body; `font-size:0` wrappers sized by classes silenced whole emails (sizes now cascade from the sheet); the Join button opened any URL from the invite; frame links were unchecked until every image had loaded; intros ran headings and list items together; content past the depth limit (including `<style>` text and `display:none` blocks) was read; "On the call the client said:" collapsed the rest of a message as history; header-key, URL and base64 helpers were duplicated (now one copy each in `lexicon.ts`, `patterns.ts`, `bytes.ts`); the riskiest heuristics had no unit tests (`test-units.mjs`).
- **Nits** fixed: per-analysis state reset in `finally`; CSS nesting under a comma-separated parent expanded per parent; `$&` in link text; the analysis cache key now includes the sender and list headers; a dead `data-fm-mixed` attribute; hex entities range-checked; a regex rebuilt per block; frame state keyed per message and the theme memory bounded; the `MAX_SENTENCE_CHARS` comment.
- **Corpus effect** (132 threads, every block compared before and after): one Grubhub footer now fully footer ("blog" no longer read), two digest teasers read as written, zero analyses unverified.
