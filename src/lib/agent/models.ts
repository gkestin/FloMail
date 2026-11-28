/**
 * Model ids used by the brain. Bump here only. Ids are the ones verified live
 * with GET /v1/models (docs/VOICE-V3.md §6.7) — do not invent ids.
 */

export const CLAUDE_MODEL_IDS = [
  'claude-haiku-5-5',
  'claude-sonnet-5-5',
  'claude-opus-5-5',
  'claude-fable-5-2',
  'claude-sonnet-5',
  'claude-opus-5',
  'claude-sonnet-4-6',
  'claude-haiku-4-5',
] as const;

export type ClaudeModelId = (typeof CLAUDE_MODEL_IDS)[number];

/** Text-mode default. */
export const DEFAULT_MODEL_ID: ClaudeModelId = 'claude-sonnet-5-5';
/** Small, fast model for one-shot helpers (thread intros, inbox classification). */
export const FAST_MODEL_ID: ClaudeModelId = 'claude-haiku-4-5';
export const FALLBACK_MODEL_ID: ClaudeModelId = 'claude-sonnet-4-6';
/**
 * Forced-tool ("structured") calls in lib/intelligence stay on the model they
 * were verified with: a forced tool_choice cannot be combined with thinking,
 * which the 5.5 family runs by default.
 */
export const STRUCTURED_MODEL_ID: ClaudeModelId = 'claude-sonnet-5';

/**
 * Voice default — THE one-line switch. Decided by scripts/voice/model-bakeoff.mjs:
 * the fastest model that never speaks its reasoning with the real prompt and tools.
 */
// Chosen by scripts/voice/model-bakeoff.mjs on 2026-11-28 (real prompt + 36 tools, Greg's key, cached
// prefix): Haiku 5.5 with thinking disabled → median 366 ms to first output, 10/10 cache hits, never
// narrated its reasoning; Haiku 4.5 579 ms; Sonnet 5.5 495 ms (718 ms to first words).
export const VOICE_DEFAULT_MODEL_ID: ClaudeModelId = 'claude-haiku-5-5';

/** Choices offered by the "Voice agent model" setting (id → label). */
export const VOICE_MODEL_CHOICES: ReadonlyArray<{ id: ClaudeModelId; label: string }> = [
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
  { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 (slower)' },
];

export type ProviderName = 'anthropic';

export interface ResolvedModel {
  provider: ProviderName;
  modelId: ClaudeModelId;
  /** Set when the requested model could not be honoured (shown once per session). */
  notice?: string;
}

const GPT_NOTICE = 'The agent uses Claude for now; GPT support is coming.';

function isClaudeModelId(id: string): id is ClaudeModelId {
  return (CLAUDE_MODEL_IDS as readonly string[]).includes(id);
}

/** Maps a client-requested model id to something the brain can run (per-mode default). */
export function resolveModel(requested?: string, mode: 'text' | 'voice' = 'text'): ResolvedModel {
  const fallback = mode === 'voice' ? VOICE_DEFAULT_MODEL_ID : DEFAULT_MODEL_ID;
  if (!requested) return { provider: 'anthropic', modelId: fallback };
  if (isClaudeModelId(requested)) return { provider: 'anthropic', modelId: requested };
  if (/^gpt-/i.test(requested) || /^o\d/i.test(requested)) {
    return { provider: 'anthropic', modelId: fallback, notice: GPT_NOTICE };
  }
  return { provider: 'anthropic', modelId: fallback };
}

export interface ModelRequestOptions {
  /** Sent verbatim as the `thinking` request parameter when set. */
  thinking?: { type: 'disabled' };
}

/** Models that think by default AND accept `thinking: {type:'disabled'}` (verified live). */
const THINKING_OFF_IN_VOICE: ReadonlySet<string> = new Set<ClaudeModelId>(['claude-haiku-5-5']);

/**
 * Per-model request options. Voice turns switch Haiku 5.5's default thinking
 * off (350–850 ms to first text instead of 1.0–2.2 s). No thinking parameter is
 * ever sent to any other model: some reject it.
 */
export function modelRequestOptions(modelId: string, mode: 'text' | 'voice'): ModelRequestOptions {
  if (mode === 'voice' && THINKING_OFF_IN_VOICE.has(modelId)) return { thinking: { type: 'disabled' } };
  return {};
}
