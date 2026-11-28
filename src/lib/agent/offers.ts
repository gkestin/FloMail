/**
 * Offers the APP makes (docs/VOICE-TOOLS.md §13.4, §14.9): "Also archive the other
 * 6 from Klarna?" A "yes" next turn (a reflex, or the model's call — the T5 gate
 * lets exactly that action through) or the offer's button runs it. Recorded by
 * code at the moment the offer is made — never inferred from what the model said.
 * The offer stands for the very next turn only (loop.ts standingOffer); the turn
 * after it withdraws it on screen (`offer: null`).
 */
import type { CardAction } from '@/lib/voice/contract';
import { cardCall } from './card-actions';
import type { AgentContext, LastOffer } from './types';

function offerId(seed: string): string {
  let h = 5381;
  for (let i = 0; i < seed.length; i++) h = ((h << 5) + h + seed.charCodeAt(i)) | 0;
  return `off-${(h >>> 0).toString(36)}`;
}

/**
 * Records the offer and shows its button. `run` is the internal call for an offer
 * with no card action of its own (the button then sends accept_offer with the id).
 */
export function makeOffer(ctx: AgentContext, offer: { label: string; seed: string; action?: CardAction; run?: { tool: string; args: Record<string, unknown> } }): LastOffer {
  const id = offerId(`${ctx.session.id}|${offer.seed}`);
  const action: CardAction = offer.action ?? { kind: 'accept_offer', ref: id };
  const record: LastOffer = { kind: 'action', id, label: offer.label, action, ...(offer.run ? { run: offer.run } : {}), at: Date.now(), threadId: ctx.session.focus.threadId };
  ctx.patchSession({ lastOffer: record });
  ctx.emit({ type: 'offer', offer: { id, label: offer.label, cardAction: action } });
  return record;
}

/** The internal call an action offer runs, or null. */
export function offerRun(offer: LastOffer | undefined): { tool: string; args: Record<string, unknown> } | null {
  if (!offer || offer.kind !== 'action') return null;
  if (offer.run) return offer.run;
  if (!offer.action || offer.action.kind === 'accept_offer') return null;
  const call = cardCall(offer.action);
  return 'error' in call ? null : call;
}
