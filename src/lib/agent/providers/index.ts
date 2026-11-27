import 'server-only';
import type { ProviderName } from '../models';
import { anthropicProvider } from './anthropic';
import type { ModelProvider } from './types';

const PROVIDERS: Record<ProviderName, ModelProvider> = {
  anthropic: anthropicProvider,
};

export function getProvider(name: ProviderName): ModelProvider {
  return PROVIDERS[name];
}

export type { ModelCallParams, ModelProvider, ModelStep, SystemPrompt } from './types';
