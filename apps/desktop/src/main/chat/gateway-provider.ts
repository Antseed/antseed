import type { Api, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from '@mariozechner/pi-ai';
import { streamSimpleOpenAICompletions } from '@mariozechner/pi-ai/openai-completions';
import { streamSimpleOpenAIResponses } from '@mariozechner/pi-ai/openai-responses';
import type { ModelRegistry } from '@mariozechner/pi-coding-agent';
import { streamGatewayAnthropic } from './anthropic-thinking.js';
import { GATEWAY_PROVIDER_ID, type GatewayChatModel } from './gateway-model.js';

type ProviderStream = (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream;

function providerStream(api: GatewayChatModel['api']): ProviderStream {
  if (api === 'anthropic-messages') {
    return (model, context, options) => streamGatewayAnthropic(model as Model<'anthropic-messages'>, context, options);
  }
  if (api === 'openai-responses') {
    return (model, context, options) => streamSimpleOpenAIResponses(model as Model<'openai-responses'>, context, options);
  }
  return (model, context, options) => streamSimpleOpenAICompletions(model as Model<'openai-completions'>, context, options);
}

/**
 * Sends every request of this registry's gateway sessions over `api` asking
 * for at most the model's `maxTokens`, the seller's output limit: pi's
 * compaction asks for its own budget (a share of its compaction reserve),
 * which can be more than the seller accepts. Anthropic Messages bodies get
 * their thinking shaped (`streamGatewayAnthropic`). A session hook would miss
 * the requests pi makes outside a turn (compaction and branch summaries call
 * the provider directly).
 */
export function registerGatewayProvider(modelRegistry: ModelRegistry, api: GatewayChatModel['api']): void {
  const stream = providerStream(api);
  modelRegistry.registerProvider(GATEWAY_PROVIDER_ID, {
    api,
    streamSimple: (model, context, options) => stream(model, context, { ...options, maxTokens: Math.min(options?.maxTokens ?? model.maxTokens, model.maxTokens) }),
  });
}
