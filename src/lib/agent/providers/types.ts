/**
 * Provider seam: the loop talks to a model through this interface so another
 * vendor can be added later without touching loop.ts.
 */
import type { CarriedBlock } from '../request';
import type { AgentMode, AgentTool, HistoryToolCall, SegmentMessage, SessionReceipt } from '../types';

export interface ModelUsage {
  /** Input tokens billed at the full rate (not read from or written to the cache). */
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}

export interface ModelStep {
  text: string;
  toolCalls: HistoryToolCall[];
  stopReason: string;
  usage: ModelUsage;
  /** Request sent → first text or tool_use block started (ms). */
  firstTokenMs?: number;
  /** Thinking blocks of this step; the loop hands them back untouched while the same turn continues. */
  carried: CarriedBlock[];
}

export interface ModelCallParams {
  modelId: string;
  mode: AgentMode;
  /** The stable system prompt (one cached block). */
  system: string;
  tools: AgentTool[];
  receipts: SessionReceipt[];
  /** The open segment, exactly as stored. */
  messages: SegmentMessage[];
  carry?: ReadonlyMap<number, CarriedBlock[]>;
  maxTokens: number;
  signal?: AbortSignal;
  /** Called with each streamed text delta. */
  onText: (delta: string) => void;
  /**
   * The model STARTED writing a tool call (content_block_start, docs/VOICE-TOOLS.md T1, §13.16):
   * its id and name, before any argument. The loop shows the tool's status at once.
   */
  onToolStart?: (id: string, name: string) => void;
  /** A piece of that call's arguments as streamed (partial JSON); optional label refinement (§14.12). */
  onToolInput?: (id: string, partialJson: string) => void;
}

export interface ModelProvider {
  readonly name: string;
  step(params: ModelCallParams): Promise<ModelStep>;
}
