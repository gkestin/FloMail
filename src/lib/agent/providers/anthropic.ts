/**
 * Anthropic provider: sends the request laid out by request.ts (tools → one
 * stable system block → receipts + open segment), streams text deltas, and
 * returns tool_use blocks as tool calls together with token usage and the
 * time to the first spoken/tool token.
 */
import 'server-only';
import Anthropic from '@anthropic-ai/sdk';
import type { MessageCreateParamsStreaming, Usage } from '@anthropic-ai/sdk/resources/messages/messages';
import { FALLBACK_MODEL_ID, modelRequestOptions } from '../models';
import { buildModelRequest, type CarriedBlock } from '../request';
import { toAnthropicTools } from '../tools';
import type { HistoryToolCall } from '../types';
import type { ModelCallParams, ModelProvider, ModelStep, ModelUsage } from './types';

let client: Anthropic | undefined;

function getClient(): Anthropic {
  if (client) return client;
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not configured');
  client = new Anthropic({ apiKey });
  return client;
}

function isModelNotFound(e: unknown): boolean {
  const err = e as { status?: number; message?: string };
  return err?.status === 404 || (/model/i.test(err?.message || '') && /not.?found|does not exist/i.test(err?.message || ''));
}

export function toUsage(usage: Pick<Usage, 'input_tokens' | 'output_tokens' | 'cache_read_input_tokens' | 'cache_creation_input_tokens'>): ModelUsage {
  return {
    inputTokens: usage.input_tokens || 0,
    cacheReadTokens: usage.cache_read_input_tokens || 0,
    cacheWriteTokens: usage.cache_creation_input_tokens || 0,
    outputTokens: usage.output_tokens || 0,
  };
}

/** The exact request body for one model call (exported so the bake-off script sends what production sends). */
export function buildRequestBody(params: ModelCallParams, modelId: string): MessageCreateParamsStreaming {
  const request = buildModelRequest({
    system: params.system,
    tools: toAnthropicTools(params.tools),
    receipts: params.receipts,
    messages: params.messages,
    carry: params.carry,
  });
  return {
    model: modelId,
    max_tokens: params.maxTokens,
    stream: true,
    ...request,
    ...modelRequestOptions(modelId, params.mode),
  };
}

async function runStream(params: ModelCallParams, modelId: string): Promise<ModelStep> {
  const startedAt = Date.now();
  let firstTokenMs: number | undefined;
  const stream = getClient().messages.stream(buildRequestBody(params, modelId), { signal: params.signal });
  const toolIds = new Map<number, string>();
  stream.on('streamEvent', (event) => {
    if (event.type === 'content_block_start' && event.content_block.type === 'tool_use') {
      // T1: the status goes up when the model STARTS writing the call, not after the whole message.
      toolIds.set(event.index, event.content_block.id);
      params.onToolStart?.(event.content_block.id, event.content_block.name);
    }
    if (event.type === 'content_block_delta' && event.delta.type === 'input_json_delta') {
      const id = toolIds.get(event.index);
      if (id) params.onToolInput?.(id, event.delta.partial_json);
    }
    if (firstTokenMs !== undefined || event.type !== 'content_block_start') return;
    if (event.content_block.type === 'text' || event.content_block.type === 'tool_use') firstTokenMs = Date.now() - startedAt;
  });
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
  const carried: CarriedBlock[] = final.content.flatMap((b): CarriedBlock[] => {
    if (b.type === 'thinking') return [{ type: 'thinking', thinking: b.thinking, signature: b.signature }];
    if (b.type === 'redacted_thinking') return [{ type: 'redacted_thinking', data: b.data }];
    return [];
  });
  return { text, toolCalls, stopReason: final.stop_reason || 'end_turn', usage: toUsage(final.usage), firstTokenMs, carried };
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
