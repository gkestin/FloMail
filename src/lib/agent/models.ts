/**
 * Model ids used by the v2 brain. Bump here only. These mirror the constants in
 * src/lib/anthropic.ts (CLAUDE_MODELS) — do not invent ids.
 */

export const DEFAULT_MODEL_ID = 'claude-sonnet-5';
export const FAST_MODEL_ID = 'claude-haiku-4-5';
export const FALLBACK_MODEL_ID = 'claude-sonnet-4-6';

export const CLAUDE_MODEL_IDS = [
  'claude-sonnet-5',
  'claude-opus-5',
  'claude-sonnet-4-6',
  'claude-haiku-4-5',
] as const;

export type ClaudeModelId = (typeof CLAUDE_MODEL_IDS)[number];

export type ProviderName = 'anthropic';

export interface ResolvedModel {
  provider: ProviderName;
  modelId: ClaudeModelId;
  /** Set when the requested model could not be honoured (shown once per session). */
  notice?: string;
}

const GPT_NOTICE = 'Agent v2 uses Claude for now; GPT support is coming.';

function isClaudeModelId(id: string): id is ClaudeModelId {
  return (CLAUDE_MODEL_IDS as readonly string[]).includes(id);
}

/** Voice turns default to the fast model: time-to-first-token is what the caller hears. */
export const VOICE_DEFAULT_MODEL_ID: ClaudeModelId = FAST_MODEL_ID;

/** Choices offered by the "Voice agent model" setting (id → label). */
export const VOICE_MODEL_CHOICES: ReadonlyArray<{ id: ClaudeModelId; label: string }> = [
  { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5 (fastest — default)' },
  { id: 'claude-sonnet-5', label: 'Claude Sonnet 5' },
  { id: 'claude-opus-5', label: 'Claude Opus 5 (slowest)' },
];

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
