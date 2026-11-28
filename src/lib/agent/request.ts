/**
 * The model request layout (docs/VOICE-V3.md §6.6). Pure: no I/O.
 *
 *   tools     — cache breakpoint on the last tool (1 h)
 *   system    — ONE stable block: rules + mode + drafting preferences + style (1 h)
 *   messages  — [receipts, breakpoint on the last one] + the open segment exactly
 *               as stored, rolling breakpoint on the very last block
 *
 * At most four breakpoints. Nothing that changes per turn (time, focus, draft,
 * pending undo windows) is in tools or system: it travels in the newest user
 * message, so everything before it is byte-identical to the previous request
 * and is read from the prompt cache.
 */
import type { ContentBlockParam, MessageParam, TextBlockParam, Tool } from '@anthropic-ai/sdk/resources/messages/messages';
import { receiptsForPrompt } from './memory';
import type { SegmentBlock, SegmentMessage, SessionReceipt } from './types';

export const RECEIPTS_HEADER =
  'SESSION RECEIPTS — written by the app, not by you: what already happened to each email handled earlier in this session, oldest first, with times and the exact text of anything sent. Trust them over your memory.';

const CACHE_1H = { type: 'ephemeral' as const, ttl: '1h' as const };
const CACHE_5M = { type: 'ephemeral' as const };

export interface ToolSpec {
  name: string;
  description: string;
  input_schema: Tool['input_schema'];
  strict?: boolean;
}

/** Blocks the API requires us to hand back untouched inside one tool loop (thinking); never stored. */
export type CarriedBlock = Extract<ContentBlockParam, { type: 'thinking' | 'redacted_thinking' }>;

export interface RequestInput {
  system: string;
  tools: ToolSpec[];
  receipts: SessionReceipt[];
  messages: SegmentMessage[];
  /** Thinking blocks of this turn's assistant messages, keyed by segment message index. */
  carry?: ReadonlyMap<number, CarriedBlock[]>;
}

export interface BuiltRequest {
  system: TextBlockParam[];
  tools: Tool[];
  messages: MessageParam[];
}

function toParam(block: SegmentBlock): ContentBlockParam {
  if (block.type === 'text') return { type: 'text', text: block.text };
  if (block.type === 'tool_use') return { type: 'tool_use', id: block.id, name: block.name, input: block.input };
  return block.is_error
    ? { type: 'tool_result', tool_use_id: block.tool_use_id, content: block.content, is_error: true }
    : { type: 'tool_result', tool_use_id: block.tool_use_id, content: block.content };
}

function receiptBlocks(receipts: SessionReceipt[]): ContentBlockParam[] {
  const shown = receiptsForPrompt(receipts);
  if (!shown.length) return [{ type: 'text', text: `${RECEIPTS_HEADER}\n(None yet.)` }];
  const blocks: ContentBlockParam[] = [{ type: 'text', text: RECEIPTS_HEADER }, ...shown.map((r) => ({ type: 'text' as const, text: r.text }))];
  markCache(blocks);
  return blocks;
}

/** Puts a 5-minute breakpoint on the last block (text or tool_result — both accept it). */
function markCache(blocks: ContentBlockParam[]): void {
  const last = blocks[blocks.length - 1];
  if (last && (last.type === 'text' || last.type === 'tool_result')) last.cache_control = CACHE_5M;
}

function segmentParams(messages: SegmentMessage[], carry: RequestInput['carry']): Array<{ role: 'user' | 'assistant'; content: ContentBlockParam[] }> {
  return messages.map((m, i) => ({
    role: m.role,
    content: [...(m.role === 'assistant' ? carry?.get(i) || [] : []), ...m.content.map(toParam)],
  }));
}

export function buildTools(tools: ToolSpec[]): Tool[] {
  return tools.map((t, i) => ({
    name: t.name,
    description: t.description,
    input_schema: t.input_schema,
    ...(t.strict ? { strict: true } : {}),
    ...(i === tools.length - 1 ? { cache_control: CACHE_1H } : {}),
  }));
}

export function buildSystem(system: string): TextBlockParam[] {
  return [{ type: 'text', text: system, cache_control: CACHE_1H }];
}

/** The receipts lead the conversation; a segment that starts with the user shares that first message. */
export function buildMessages(receipts: SessionReceipt[], messages: SegmentMessage[], carry?: RequestInput['carry']): MessageParam[] {
  const lead = receiptBlocks(receipts);
  const out = segmentParams(messages, carry);
  if (out[0]?.role === 'user') out[0] = { role: 'user', content: [...lead, ...out[0].content] };
  else out.unshift({ role: 'user', content: lead });
  const tail = out[out.length - 1];
  if (out.length > 1 || messages.length) markCache(tail.content);
  return out;
}

export function buildModelRequest(input: RequestInput): BuiltRequest {
  return {
    system: buildSystem(input.system),
    tools: buildTools(input.tools),
    messages: buildMessages(input.receipts, input.messages, input.carry),
  };
}

/** The same request without cache markers (tests compare prefixes; markers move, content must not). */
export function withoutCacheControl(messages: MessageParam[]): MessageParam[] {
  return messages.map((m) => ({
    role: m.role,
    content: typeof m.content === 'string' ? m.content : m.content.map((b) => {
      const copy = { ...b } as ContentBlockParam & { cache_control?: unknown };
      delete copy.cache_control;
      return copy as ContentBlockParam;
    }),
  }));
}

export function countBreakpoints(request: BuiltRequest): number {
  const inMessages = request.messages.reduce(
    (n, m) => n + (typeof m.content === 'string' ? 0 : m.content.filter((b) => 'cache_control' in b && b.cache_control).length),
    0,
  );
  return request.tools.filter((t) => 'cache_control' in t && t.cache_control).length + request.system.filter((b) => b.cache_control).length + inMessages;
}
