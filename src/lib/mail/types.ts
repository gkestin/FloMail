/**
 * The semantic model of one email (docs/RENDERING.md §6): blocks in reading order, each in a zone.
 * Built once per message by analyze.ts (isomorphic), then used by
 *   - the voice read plan (read-plan.ts → what is spoken, skipped, summarized),
 *   - the reader rendering of the voice card and the reading view,
 *   - the agent's text of a message (prompt.ts / tools).
 */

/**
 * Where a block sits in the email (email-zoning: Lampert et al. 2009, Bevendorff et al. 2020).
 *  body        — what the sender wrote (spoken)
 *  forward     — a forwarded message's own text (spoken after a "Forwarded from …" note)
 *  quote       — reply history (collapsed, never spoken)
 *  signature   — the sender's signature (collapsed in reader views, never spoken)
 *  mua         — "Sent from my iPhone" (hidden in reader views, never spoken)
 *  disclaimer  — legal / confidentiality notices (collapsed, never spoken)
 *  footer      — unsubscribe / address / copyright boilerplate (never spoken)
 *  banner      — "[External] This email originated outside…" (shown muted, never spoken)
 *  preheader   — hidden inbox-preview text (never shown, never spoken)
 *  nav         — "View in browser", social icon rows, logo-only rows, meeting dial-in boilerplate (never spoken)
 *  technical   — raw message headers in bounces, PGP blocks (shown, never spoken)
 */
export type Zone = 'body' | 'forward' | 'quote' | 'signature' | 'mua' | 'disclaimer' | 'footer' | 'banner' | 'preheader' | 'nav' | 'technical';

export type BlockKind =
  | 'paragraph'
  | 'heading'
  | 'list_item'
  | 'table'
  | 'image'
  | 'button'
  | 'separator'
  | 'code'
  | 'forward_header'
  | 'attribution';

export interface InlineLink {
  text: string;
  href: string;
}

export interface MailBlock {
  kind: BlockKind;
  zone: Zone;
  /** Display text. Line breaks inside a block are '\n' (addresses, sign-offs, poems). */
  text: string;
  /** heading level 1–6; list nesting depth; quote depth. */
  level?: number;
  /** list_item: ordered list and its 1-based number. */
  ordered?: boolean;
  index?: number;
  /** table: cells as text; the first row is a header row when `header`. */
  rows?: string[][];
  header?: boolean;
  /** table: colspan of each cell, parallel to `rows` (absent when every span is 1). */
  spans?: number[][];
  /** image: source (remote URL, cid:…, data:), alt, intrinsic size when given. */
  src?: string;
  alt?: string;
  width?: number;
  height?: number;
  /** button / linked image: where it goes. */
  href?: string;
  /** Links inside the text (by their visible text). */
  links?: InlineLink[];
  /** forward_header: the forwarded message's envelope. */
  meta?: { from?: string; fromName?: string; date?: string; subject?: string; to?: string };
  /** Right-to-left text. */
  rtl?: boolean;
  /** The whole block is emphasized (bold) — a pseudo-heading in conversational mail. */
  strong?: boolean;
  /** Small print (all text ≤ 12 px): footers, legal lines. */
  small?: boolean;
}

export type RenderStyle = 'plain' | 'conversational' | 'designed';

export interface MailDoc {
  /** 'plain': plain-text mail; 'conversational': simple HTML (personal mail); 'designed': newsletters, receipts. */
  style: RenderStyle;
  blocks: MailBlock[];
  /** The hidden preview text of marketing mail. */
  preheader?: string;
  /** The sender opted into dark rendering (color-scheme meta with dark / prefers-color-scheme rules). */
  darkReady: boolean;
  /** Language / direction of the document root when declared. */
  lang?: string;
  rtl?: boolean;
  /** Tracking images removed. */
  trackers: number;
  /** Remote images (after trackers are removed). */
  remoteImages: number;
  /** Counts of what was collapsed, for chips: "3 earlier messages", "Signature". */
  quoteMessages: number;
  /** Links whose visible text names a different site than where they go. */
  suspiciousLinks: number;
  /** A Gmail emoji reaction: the whole message is this emoji (its HTML only says "X reacted via Gmail"). */
  reaction?: string;
  /** Only the start of a very large message was analyzed (or analysis failed and the text is shown plain). */
  clipped?: boolean;
  /**
   * The email's styles could not be fully checked for hidden text (hostile or pathological CSS): its
   * plain-text alternative is read instead, or nothing of the HTML is (docs/RENDERING.md §5.1).
   */
  unverified?: boolean;
}
