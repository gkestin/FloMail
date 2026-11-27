/**
 * Anthropic provider: converts our model-agnostic history to the Messages API
 * shape, streams text deltas, and returns tool_use blocks as tool calls.
 */
import 'server-only';
import Anthropic from '@anthropic-ai/sdk';
import type { CacheControlEphemeral, ContentBlockParam, MessageParam, TextBlockParam, Tool, ToolResultBlockParam } from '@anthropic-ai/sdk/resources/messages/messages';
import { FALLBACK_MODEL_ID } from '../models';
import { toAnthropicTools, type ProviderToolSpec } from '../tools';
import type { HistoryMessage, HistoryToolCall } from '../types';
import type { ModelCallParams, ModelProvider, ModelStep, SystemPrompt } from './types';

let client: Anthropic | undefined;

function getClient(): Anthropic {
  if (client) return client;
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not configured');
  client = new Anthropic({ apiKey });
  return client;
}

function assistantBlocks(msg: Extract<HistoryMessage, { role: 'assistant' }>): ContentBlockParam[] {
  const blocks: ContentBlockParam[] = [];
  if (msg.content.trim()) blocks.push({ type: 'text', text: msg.content });
  for (const call of msg.toolCalls || []) blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.args });
  return blocks;
}

/**
 * Collapses consecutive tool results into one user message (API requirement)
 * and synthesises results for tool calls that never got one (interrupted turn),
 * since every tool_use must be answered by a tool_result.
 */
export function toAnthropicMessages(history: HistoryMessage[]): MessageParam[] {
  const out: MessageParam[] = [];
  let pendingResults: ToolResultBlockParam[] = [];
  let awaiting = new Set<string>();
  const flushResults = (): void => {
    for (const id of awaiting) {
      pendingResults.push({ type: 'tool_result', tool_use_id: id, content: '(interrupted — no result)', is_error: true });
    }
    awaiting = new Set();
    if (pendingResults.length) out.push({ role: 'user', content: pendingResults });
    pendingResults = [];
  };
  for (const msg of history) {
    if (msg.role === 'tool') {
      awaiting.delete(msg.toolCallId);
      pendingResults.push({ type: 'tool_result', tool_use_id: msg.toolCallId, content: msg.content || '(no output)' });
      continue;
    }
    flushResults();
    if (msg.role === 'user') {
      if (msg.content.trim()) out.push({ role: 'user', content: msg.content });
      continue;
    }
    const blocks = assistantBlocks(msg);
    if (!blocks.length) continue;
    out.push({ role: 'assistant', content: blocks });
    awaiting = new Set((msg.toolCalls || []).map((c) => c.id));
  }
  flushResults();
  return mergeAdjacentUsers(out);
}

function mergeAdjacentUsers(msgs: MessageParam[]): MessageParam[] {
  const out: MessageParam[] = [];
  for (const m of msgs) {
    const prev = out[out.length - 1];
    if (prev && prev.role === m.role && prev.role === 'user' && typeof prev.content === 'string' && typeof m.content === 'string') {
      out[out.length - 1] = { role: 'user', content: `${prev.content}\n\n${m.content}` };
      continue;
    }
    out.push(m);
  }
  return out;
}

const EPHEMERAL = { type: 'ephemeral' as const };

/**
 * Prompt caching: the cache prefix is tools → system → messages, so the last
 * tool definition and the stable system block carry cache_control. Everything
 * after (the dynamic block, the history) is billed as fresh input each turn.
 */
export function toSystemBlocks(system: SystemPrompt): TextBlockParam[] {
  const blocks: TextBlockParam[] = [{ type: 'text', text: system.stable, cache_control: EPHEMERAL }];
  if (system.dynamic.trim()) blocks.push({ type: 'text', text: system.dynamic });
  return blocks;
}

export function withToolCache(tools: ProviderToolSpec[]): Tool[] {
  return tools.map((t, i) => ({
    name: t.name,
    description: t.description,
    input_schema: t.input_schema,
    ...(i === tools.length - 1 ? { cache_control: EPHEMERAL as CacheControlEphemeral } : {}),
  }));
}

function isModelNotFound(e: unknown): boolean {
  const err = e as { status?: number; message?: string };
  return err?.status === 404 || /model/i.test(err?.message || '') && /not.?found|does not exist/i.test(err?.message || '');
}

async function runStream(params: ModelCallParams, modelId: string): Promise<ModelStep> {
  const stream = getClient().messages.stream(
    {
      model: modelId,
      max_tokens: params.maxTokens,
      system: toSystemBlocks(params.system),
      tools: withToolCache(toAnthropicTools(params.tools)),
      messages: toAnthropicMessages(params.history),
    },
    { signal: params.signal },
  );
  stream.on('text', (delta) => params.onText(delta));
  const final = await stream.finalMessage();
  const text = final.content
    .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('')
    .trim();
  const toolCalls: HistoryToolCall[] = final.content
    .filter((b): b is Extract<typeof b, { type: 'tool_use' }> => b.type === 'tool_use')
    .map((b) => ({ id: b.id, name: b.name, args: (b.input ?? {}) as Record<string, unknown> }));
  return { text, toolCalls, stopReason: final.stop_reason || 'end_turn' };
}

export const anthropicProvider: ModelProvider = {
  name: 'anthropic',
  async step(params) {
    try {
      return await runStream(params, params.modelId);
    } catch (e) {
      if (params.modelId !== FALLBACK_MODEL_ID && isModelNotFound(e)) {
        console.warn(`[agent/anthropic] model ${params.modelId} unavailable, falling back to ${FALLBACK_MODEL_ID}`);
        return runStream(params, FALLBACK_MODEL_ID);
      }
      throw e;
    }
  },
};
