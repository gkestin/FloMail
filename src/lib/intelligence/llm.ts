/**
 * Model access for the intelligence layer. Model ids come from the ONE
 * registry in src/lib/agent/models.ts (docs/ARCHITECTURE-V2.md "Models");
 * bump them there.
 */
import 'server-only';
import Anthropic from '@anthropic-ai/sdk';
import { FAST_MODEL_ID, STRUCTURED_MODEL_ID } from '@/lib/agent/models';

/** Forced-tool calls stay on the model they were verified with (see models.ts STRUCTURED_MODEL_ID). */
export const DEFAULT_MODEL: string = STRUCTURED_MODEL_ID;
export const FAST_MODEL: string = FAST_MODEL_ID;

let client: Anthropic | undefined;

export function anthropic(): Anthropic {
  if (client) return client;
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not configured');
  client = new Anthropic({ apiKey });
  return client;
}

/**
 * Call a model and force a single tool so the reply is structured JSON.
 * Returns the tool input (unvalidated — callers narrow it).
 */
export async function structuredCall(options: {
  model: string;
  system: string;
  user: string;
  tool: Anthropic.Tool;
  maxTokens?: number;
  signal?: AbortSignal;
}): Promise<unknown> {
  const res = await anthropic().messages.create(
    {
      model: options.model,
      max_tokens: options.maxTokens ?? 2048,
      system: options.system,
      messages: [{ role: 'user', content: options.user }],
      tools: [options.tool],
      tool_choice: { type: 'tool', name: options.tool.name },
    },
    { signal: options.signal }
  );
  const block = res.content.find((b) => b.type === 'tool_use');
  if (!block || block.type !== 'tool_use') throw new Error('Model returned no tool_use block');
  return block.input;
}
