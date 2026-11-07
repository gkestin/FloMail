/**
 * Provider seam: the loop talks to a model through this interface so OpenAI
 * can be added later without touching loop.ts.
 */
import type { AgentTool, HistoryMessage, HistoryToolCall } from '../types';

export interface ModelStep {
  text: string;
  toolCalls: HistoryToolCall[];
  stopReason: string;
}

export interface ModelCallParams {
  modelId: string;
  system: string;
  history: HistoryMessage[];
  tools: AgentTool[];
  maxTokens: number;
  signal?: AbortSignal;
  /** Called with each streamed text delta. */
  onText: (delta: string) => void;
}

export interface ModelProvider {
  readonly name: string;
  step(params: ModelCallParams): Promise<ModelStep>;
}
