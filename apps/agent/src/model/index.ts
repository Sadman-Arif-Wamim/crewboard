import { assertNever } from '@crewboard/kernel';
import type { AgentSettings } from '../settings.ts';
import { createOllama } from './ollama.ts';
import { createOpenAiCompatible } from './openai.ts';
import type { ModelProvider } from './provider.ts';

/** The provider the settings name. */
export function modelProviderOf(settings: AgentSettings, silenceMs: number): ModelProvider {
  switch (settings.provider) {
    case 'ollama':
      return createOllama(settings, silenceMs);
    case 'openai':
      return createOpenAiCompatible(settings, silenceMs);
    default:
      return assertNever(settings.provider);
  }
}
