/**
 * Stored segments under the other tool set (docs/VOICE-TOOLS.md §13.22): a
 * segment written while TOOLSET was v1 holds tool_use blocks named
 * archive_email, prepare_draft …; under v2 the model is offered mail_act,
 * draft …. On load, every tool_use whose name the active set does not offer is
 * renamed through the alias table (with its arguments converted); a call with
 * no counterpart (learn_my_style, a code-only tool) becomes plain text, and so
 * does its tool_result, so the conversation stays valid either way. Pure.
 *
 * OPEN QUESTION (verify once on the Mac, scripts/voice/README.md): whether the
 * API accepts history tool_use blocks for tools no longer in the list. This
 * rewrite makes the answer irrelevant for stored segments.
 */
import type { SegmentBlock, SessionSegment } from '../types';
import { resolveCall } from './index';
import { aliasToV2, type InternalCall, type ToolsetId } from './v2';

const MAX_NOTE_INPUT = 200;
const MAX_NOTE_RESULT = 600;

/** The call under the active set's names, or null when that set has none. */
export function callForToolset(call: InternalCall, toolset: ToolsetId, offered: ReadonlySet<string>): InternalCall | null {
  if (offered.has(call.name)) return call;
  if (toolset === 'v2') {
    const alias = aliasToV2(call);
    return alias && offered.has(alias.name) ? alias : null;
  }
  const internal = resolveCall(call.name, call.args); // a v2 facade → the v1 tool behind it
  return internal && offered.has(internal.name) ? { name: internal.name, args: internal.args } : null;
}

function noteOfCall(name: string, input: Record<string, unknown>): SegmentBlock {
  return { type: 'text', text: `[Earlier tool call ${name} ${JSON.stringify(input).slice(0, MAX_NOTE_INPUT)}]` };
}

/** Rewrites `segment` in place for `toolset`; returns how many tool calls changed. */
export function rewriteSegmentTools(segment: SessionSegment, toolset: ToolsetId, offered: ReadonlySet<string>): number {
  let changed = 0;
  const textual = new Map<string, string>(); // tool_use id → its old name (its result becomes text)
  for (const message of segment.messages) {
    if (message.role === 'assistant') {
      message.content = message.content.map((b) => {
        if (b.type !== 'tool_use' || offered.has(b.name)) return b;
        changed += 1;
        const next = callForToolset({ name: b.name, args: b.input }, toolset, offered);
        if (next) return { ...b, name: next.name, input: next.args };
        textual.set(b.id, b.name);
        return noteOfCall(b.name, b.input);
      });
      message.content = validOrder(message.content, 'tool_use', 'last');
    } else if (textual.size) {
      message.content = message.content.map((b) => {
        if (b.type !== 'tool_result' || !textual.has(b.tool_use_id)) return b;
        return { type: 'text', text: `[Its result (${textual.get(b.tool_use_id)}): ${b.content.slice(0, MAX_NOTE_RESULT)}]` };
      });
      // A tool_result must open its user message (the API answers 400 to text before one) (minor 5).
      message.content = validOrder(message.content, 'tool_result', 'first');
    }
  }
  return changed;
}

/**
 * The blocks of `type` moved to the front (user: tool_results first) or the back (assistant:
 * tool_uses after its text), each group in its own order — the shape the API accepts once a
 * call has become a text note.
 */
function validOrder(blocks: SegmentBlock[], type: SegmentBlock['type'], where: 'first' | 'last'): SegmentBlock[] {
  const these = blocks.filter((b) => b.type === type);
  if (!these.length || these.length === blocks.length) return blocks;
  const rest = blocks.filter((b) => b.type !== type);
  return where === 'first' ? [...these, ...rest] : [...rest, ...these];
}
