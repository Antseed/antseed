import { createAssistantMessageEventStream } from '@mariozechner/pi-ai';
import type { Api, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from '@mariozechner/pi-ai';
import { streamSimpleOpenAICompletions } from '@mariozechner/pi-ai/openai-completions';
import { streamSimpleOpenAIResponses } from '@mariozechner/pi-ai/openai-responses';
import type { ModelRegistry } from '@mariozechner/pi-coding-agent';
import { streamGatewayAnthropic } from './anthropic-thinking.js';
import { GATEWAY_PROVIDER_ID, type GatewayChatModel } from './gateway-model.js';

type ProviderStream = (model: Model<Api>, context: Context, options: SimpleStreamOptions) => AssistantMessageEventStream;

/**
 * `options` asking for at most the model's `maxTokens`, the seller's output
 * limit. pi's compaction asks for its own budget (a share of its compaction
 * reserve), which can be more than the seller accepts.
 */
export function withinOutputLimit(model: { maxTokens: number }, options?: SimpleStreamOptions): SimpleStreamOptions {
  return { ...options, maxTokens: Math.min(options?.maxTokens ?? model.maxTokens, model.maxTokens) };
}

/**
 * pi's Responses parser sets the stop reason only on `response.completed`, and
 * turns `stop` into `toolUse` there when the reply has tool calls. A reply cut
 * at its output limit ends with `response.incomplete` instead, which pi
 * ignores, so its unfinished tool call would end as `stop` and run. A reply
 * that has tool calls and still ends as `stop` never completed: it ends as
 * `length` here, so the cut-reply guard refuses its tool calls.
 */
export function endUnfinishedToolCallsAsCut(inner: AssistantMessageEventStream): AssistantMessageEventStream {
  const outer = createAssistantMessageEventStream();
  void (async () => {
    for await (const event of inner) {
      if (event.type === 'done' && event.reason === 'stop' && event.message.content.some((block) => block.type === 'toolCall')) {
        event.message.stopReason = 'length';
        outer.push({ ...event, reason: 'length' });
      } else {
        outer.push(event);
      }
    }
    outer.end();
  })();
  return outer;
}

function providerStream(api: GatewayChatModel['api']): ProviderStream {
  if (api === 'anthropic-messages') {
    return (model, context, options) => streamGatewayAnthropic(model as Model<'anthropic-messages'>, context, options);
  }
  if (api === 'openai-responses') {
    return (model, context, options) => endUnfinishedToolCallsAsCut(streamSimpleOpenAIResponses(model as Model<'openai-responses'>, context, options));
  }
  return (model, context, options) => streamSimpleOpenAICompletions(model as Model<'openai-completions'>, context, options);
}

/**
 * Sends every request of this registry's gateway sessions over `api` through the
 * chat's stream function: each asks for at most the model's output limit,
 * Anthropic Messages bodies get their thinking shaped
 * (`streamGatewayAnthropic`), and a Responses reply cut mid tool call ends as
 * cut (`endUnfinishedToolCallsAsCut`). A session hook would miss the requests
 * pi makes outside a turn (compaction and branch summaries call the provider
 * directly).
 */
export function registerGatewayProvider(modelRegistry: ModelRegistry, api: GatewayChatModel['api']): void {
  const stream = providerStream(api);
  modelRegistry.registerProvider(GATEWAY_PROVIDER_ID, {
    api,
    streamSimple: (model, context, options) => stream(model, context, withinOutputLimit(model, options)),
  });
}
