import type { Model, SimpleStreamOptions } from '@mariozechner/pi-ai';
import { streamSimpleOpenAICompletions } from '@mariozechner/pi-ai/openai-completions';
import { streamSimpleOpenAIResponses } from '@mariozechner/pi-ai/openai-responses';
import type { ModelRegistry } from '@mariozechner/pi-coding-agent';
import { streamGatewayAnthropic } from './anthropic-thinking.js';
import type { GatewayChatModel } from './gateway-model.js';

/**
 * `options` asking for at most the model's `maxTokens`, the seller's output
 * limit. pi's compaction asks for its own budget (a share of its compaction
 * reserve), which can be more than the seller accepts.
 */
export function withinOutputLimit(model: { maxTokens: number }, options?: SimpleStreamOptions): SimpleStreamOptions {
  return { ...options, maxTokens: Math.min(options?.maxTokens ?? model.maxTokens, model.maxTokens) };
}

/**
 * Sends every request of this registry's sessions over `api` through the
 * chat's stream function: each asks for at most the model's output limit,
 * and Anthropic Messages bodies get their thinking shaped
 * (`streamGatewayAnthropic`). A session hook would miss the requests pi makes
 * outside a turn (compaction and branch summaries call the provider directly).
 */
export function registerGatewayProvider(modelRegistry: ModelRegistry, provider: string, api: GatewayChatModel['api']): void {
  if (api === 'anthropic-messages') {
    modelRegistry.registerProvider(provider, {
      api,
      streamSimple: (model, context, options) => streamGatewayAnthropic(model as Model<'anthropic-messages'>, context, withinOutputLimit(model, options)),
    });
  } else if (api === 'openai-responses') {
    modelRegistry.registerProvider(provider, {
      api,
      streamSimple: (model, context, options) => streamSimpleOpenAIResponses(model as Model<'openai-responses'>, context, withinOutputLimit(model, options)),
    });
  } else {
    modelRegistry.registerProvider(provider, {
      api,
      streamSimple: (model, context, options) => streamSimpleOpenAICompletions(model as Model<'openai-completions'>, context, withinOutputLimit(model, options)),
    });
  }
}
