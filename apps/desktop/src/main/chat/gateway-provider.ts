import { createAssistantMessageEventStream } from '@mariozechner/pi-ai';
import type { Api, AssistantMessage, AssistantMessageEvent, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from '@mariozechner/pi-ai';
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
function withinOutputLimit(model: { maxTokens: number }, options?: SimpleStreamOptions): SimpleStreamOptions {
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
    // pi waits for the stream's result, so a failure ends it as an error rather than leaving the turn waiting.
    let partial: AssistantMessage | undefined;
    try {
      for await (const event of inner) {
        if ('partial' in event) partial = event.partial;
        if (event.type === 'done' && event.reason === 'stop' && event.message.content.some((block) => block.type === 'toolCall')) {
          event.message.stopReason = 'length';
          outer.push({ ...event, reason: 'length' });
        } else {
          outer.push(event);
        }
      }
    } catch (error) {
      if (partial) outer.push({ type: 'error', reason: 'error', error: { ...partial, stopReason: 'error', errorMessage: error instanceof Error ? error.message : String(error) } });
    } finally {
      outer.end();
    }
  })();
  return outer;
}

/**
 * A seller's refusal of the requested output limit: a 400 that names tokens
 * (`max_tokens is too large`, `maximum context length … tokens`), as the
 * provider SDKs report it (`400 <message>`).
 */
function refusesOutputLimit(errorMessage: string | undefined): boolean {
  return /\b400\b/.test(errorMessage ?? '') && /token/i.test(errorMessage ?? '');
}

/**
 * `stream`, asking again with at most `lower` tokens when a seller refuses a
 * request's higher limit before it answers, and from then on asking for at
 * most `lower` (for the rest of the run: one refused request, not one per
 * turn). For a limit the chat had to guess: a seller that announces none may
 * accept less. Events before the refusal (the `start` of the refused reply)
 * are dropped, so the chat sees one reply.
 */
export function retryRefusedOutputLimit(stream: ProviderStream, lower: number): ProviderStream {
  let lowered = false;
  const capped = (options: SimpleStreamOptions): SimpleStreamOptions => ({ ...options, maxTokens: Math.min(options.maxTokens ?? lower, lower) });
  return (model, context, options) => {
    if (lowered || (options.maxTokens ?? 0) <= lower) return stream(model, context, lowered ? capped(options) : options);
    const outer = createAssistantMessageEventStream();
    void (async () => {
      const held: AssistantMessageEvent[] = [];
      let passing = false;
      try {
        for await (const event of stream(model, context, options)) {
          if (passing) { outer.push(event); continue; }
          if (event.type === 'start') { held.push(event); continue; }
          if (event.type === 'error' && refusesOutputLimit(event.error.errorMessage)) {
            lowered = true;
            for await (const retried of stream(model, context, capped(options))) outer.push(retried);
            return;
          }
          passing = true;
          for (const start of held) outer.push(start);
          outer.push(event);
        }
      } finally {
        outer.end();
      }
    })();
    return outer;
  };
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
 * cut (`endUnfinishedToolCallsAsCut`). With `retryLimit`, a request whose
 * limit a seller refuses is asked again with that many tokens
 * (`retryRefusedOutputLimit`). A session hook would miss the requests pi makes
 * outside a turn (compaction and branch summaries call the provider directly).
 */
export function registerGatewayProvider(modelRegistry: ModelRegistry, api: GatewayChatModel['api'], { retryLimit }: { retryLimit?: number } = {}): void {
  const stream = retryLimit === undefined ? providerStream(api) : retryRefusedOutputLimit(providerStream(api), retryLimit);
  modelRegistry.registerProvider(GATEWAY_PROVIDER_ID, {
    api,
    streamSimple: (model, context, options) => stream(model, context, withinOutputLimit(model, options)),
  });
}
