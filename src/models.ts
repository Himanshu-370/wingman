import { anthropic } from '@ai-sdk/anthropic';
import { openai } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModel, streamText } from 'ai';

// ai does not export its ProviderOptions type, so take it from the call that uses it.
type ProviderOptions = NonNullable<Parameters<typeof streamText>[0]['providerOptions']>;

const ollama = createOpenAICompatible({ name: 'ollama', baseURL: 'http://localhost:11434/v1' });

export function resolveModel(id: string, role: 'front' | 'back' = 'front'): { model: LanguageModel; providerOptions: ProviderOptions } {
  const slash = id.indexOf('/');
  const provider = slash === -1 ? '' : id.slice(0, slash);
  const name = id.slice(slash + 1);
  switch (provider) {
    case 'anthropic':
      return {
        model: anthropic(name),
        // Some Claude models cannot turn thinking off. The front needs the speed; the back can afford to think.
        providerOptions: { anthropic: role === 'front' ? { thinking: { type: 'disabled' }, effort: 'low' } : { effort: 'low' } },
      };
    case 'openai':
      return { model: openai(name), providerOptions: {} };
    case 'ollama':
      return { model: ollama.chatModel(name), providerOptions: { ollama: { reasoningEffort: 'none' } } };
    default:
      throw new Error(`Model "${id}" must start with anthropic/, openai/ or ollama/`);
  }
}
