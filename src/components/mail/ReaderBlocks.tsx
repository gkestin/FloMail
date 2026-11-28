'use client';

/**
 * The reader rendering of a read plan's blocks (docs/RENDERING.md §7.7) — what the voice card's body
 * and the reading view show: exactly the sentences that are heard, each a span the audio clock can
 * light, laid out by kind: headings, list items (• or 1.), tables (the spoken summary + the table),
 * images (the picture, capped, + its alt line), notes (forward / invitation / button lines, muted),
 * attachments. Text blocks are <p data-block data-kind> so the reading view's highlight CSS applies.
 */
import { Fragment, type ReactNode } from 'react';
import type { ReadBlock } from '@/lib/agent/read-plan';
import { imageProxyUrl, labDirectImages, labImageUrl, useImageTicket } from './image-ticket';

export interface ReaderBlocksProps {
  blocks: ReadBlock[];
  /** data-block value of block `bi` (ReadingView: "m.b"; the card: its paragraph index). */
  blockKey: (bi: number) => string;
  /** data-s value of sentence `si` of block `bi`. */
  sentenceKey: (bi: number, si: number) => string;
  sentenceClass?: string;
  /** The reading view's paragraph progress bar. */
  progressClass?: string;
  /** Use data-para (the card) instead of data-block. */
  attr?: 'data-block' | 'data-para';
  /** Images straight from senders (render lab). */
  directImages?: boolean;
  /** After each block (asides in the reading view). */
  after?: (bi: number) => ReactNode;
}

function Sentences({ b, bi, sentenceKey, sentenceClass }: { b: ReadBlock; bi: number; sentenceKey: ReaderBlocksProps['sentenceKey']; sentenceClass?: string }) {
  return (
    <>
      {b.sentences.map((sentence, si) => (
        <span key={si}>
          <span className={sentenceClass} data-s={sentenceKey(bi, si)}>
            {sentence}
          </span>
          {si < b.sentences.length - 1 ? ' ' : ''}
        </span>
      ))}
    </>
  );
}

export function ReaderBlocks({ blocks, blockKey, sentenceKey, sentenceClass, progressClass, attr = 'data-block', directImages: direct, after }: ReaderBlocksProps) {
  const directImages = direct ?? labDirectImages();
  const ticket = useImageTicket(!directImages && blocks.some((b) => b.kind === 'image' && b.src));
  return (
    <>
      {blocks.map((b, bi) => {
        const props = { [attr]: blockKey(bi), 'data-kind': b.kind, dir: b.rtl ? 'rtl' : undefined } as Record<string, string | undefined>;
        const prog = progressClass ? <i className={progressClass} data-prog="1" aria-hidden="true" /> : null;
        let extra: ReactNode = null;
        if (b.kind === 'table' && b.rows?.length) {
          extra = (
            <div className="fm-rtable" aria-hidden="true">
              <table>
                <tbody>
                  {b.rows.map((r, ri) => (
                    <tr key={ri} className={ri === 0 && b.header ? 'fm-rth' : undefined}>
                      {r.map((c, ci) => (
                        <td key={ci}>{c}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        if (b.kind === 'image' && b.src && (directImages || ticket)) {
          // eslint-disable-next-line @next/next/no-img-element
          extra = <img className="fm-rimg" src={directImages ? labImageUrl(b.src) : imageProxyUrl(b.src, ticket as string)} alt="" referrerPolicy="no-referrer" loading="lazy" />;
        }
        const marker = b.kind === 'list_item' ? <span className="fm-rmark" aria-hidden="true">{b.ordered ? `${b.index ?? ''}.` : '•'}</span> : null;
        return (
          <Fragment key={bi}>
            {b.kind === 'image' && extra}
            <p {...props} style={b.kind === 'list_item' && (b.level ?? 1) > 1 ? { marginLeft: ((b.level ?? 1) - 1) * 16 } : undefined}>
              {prog}
              {marker}
              <Sentences b={b} bi={bi} sentenceKey={sentenceKey} sentenceClass={sentenceClass} />
            </p>
            {b.kind === 'table' && extra}
            {after?.(bi)}
          </Fragment>
        );
      })}
    </>
  );
}
