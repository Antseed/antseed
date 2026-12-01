import { createAssistantMessageEventStream } from '@mariozechner/pi-ai';
import type { Api, AssistantMessage, AssistantMessageEvent, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from '@mariozechner/pi-ai';
import { streamSimpleOpenAICompletions } from '@mariozechner/pi-ai/openai-completions';
import { streamSimpleOpenAIResponses } from '@mariozechner/pi-ai/openai-responses';
import type { ModelRegistry } from '@mariozechner/pi-coding-agent';
import { streamGatewayAnthropic } from './anthropic-thinking.js';
import { GATEWAY_PROVIDER_ID, type GatewayChatModel, type OutputLimitFallback } from './gateway-model.js';

type ProviderStream = (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream;
type LimitedModel = { maxTokens: number; outputLimitFallback?: OutputLimitFallback };

/** The output limit of `model`'s run: the fallback once a seller refused the guessed limit (`retryRefusedOutputLimit`). */
export function outputLimit(model: LimitedModel): number {
  const fallback = model.outputLimitFallback;
  return fallback?.taken ? Math.min(model.maxTokens, fallback.maxTokens) : model.maxTokens;
}

/** The `max_tokens` a request with `options` asks for: pi's own budget (compaction asks for a share of its reserve), at most the run's output limit. */
function requestedMaxTokens(model: LimitedModel, options?: SimpleStreamOptions): number {
  const limit = outputLimit(model);
  return Math.min(options?.maxTokens ?? limit, limit);
}

/**
 * `stream`, asking for at most the run's output limit. The model goes out
 * with that limit too: over Anthropic Messages pi adds the thinking budget to
 * a request's `maxTokens` up to the model's own.
 */
function withinOutputLimit(stream: ProviderStream): ProviderStream {
  return (model, context, options) => stream({ ...model, maxTokens: outputLimit(model) }, context, { ...options, maxTokens: requestedMaxTokens(model, options) });
}

/**
 * pi's Responses parser reads a reply's status and usage only from
 * `response.completed`, and ignores `response.incomplete`, the event a reply
 * cut at its output limit (or by a content filter) ends with, from a
 * Responses seller or the buyer's adapter. pi reads the stream with that event
 * renamed to `response.completed`: its `status: 'incomplete'` ends the reply
 * as `length`, and pi keeps its usage.
 */
function readingIncompleteAsCompleted(stream: ProviderStream): ProviderStream {
  return (model, context, options) => {
    // The OpenAI client pi makes for the request takes the global fetch when it is made, inside this call.
    const previous = globalThis.fetch;
    globalThis.fetch = (async (input, init) => withIncompleteAsCompleted(await previous(input, init))) as typeof fetch;
    try {
      return stream(model, context, options);
    } finally {
      globalThis.fetch = previous;
    }
  };
}

function withIncompleteAsCompleted(response: Response): Response {
  if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) return response;
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  // The line still being received: a record split across chunks is renamed whole.
  let partial = '';
  const renamed = (lines: string[]): Uint8Array => encoder.encode(lines.map(renameIncompleteLine).join('\n'));
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const lines = (partial + decoder.decode(chunk, { stream: true })).split('\n');
      partial = lines.pop()!;
      if (lines.length > 0) controller.enqueue(renamed([...lines, '']));
    },
    flush(controller) {
      const rest = partial + decoder.decode();
      if (rest.length > 0) controller.enqueue(renamed([rest]));
    },
  }));
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

function renameIncompleteLine(line: string): string {
  if (/^event:\s*response\.incomplete\s*$/.test(line)) return 'event: response.completed';
  if (!line.startsWith('data:') || !line.includes('response.incomplete')) return line;
  try {
    const record = JSON.parse(line.slice('data:'.length)) as { type?: unknown };
    return record.type === 'response.incomplete' ? `data: ${JSON.stringify({ ...record, type: 'response.completed' })}` : line;
  } catch {
    return line;
  }
}

/**
 * pi turns `stop` into `toolUse` when a Responses reply has tool calls. A
 * reply whose stream ends with no terminal event (it broke off) keeps `stop`,
 * so its unfinished tool call would run. A reply that has tool calls and still
 * ends as `stop` never completed: it ends as `length` here, so the cut-reply
 * guard refuses its tool calls.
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
 * A seller's refusal of the requested output limit: a 400 or 422 that names
 * tokens (`max_tokens is too large`, `maximum context length … tokens`), as
 * the provider SDKs report it (`400 <message>`).
 */
function refusesOutputLimit(errorMessage: string | undefined): boolean {
  return /\b(400|422)\b/.test(errorMessage ?? '') && /token/i.test(errorMessage ?? '');
}

/**
 * `stream`, asking again at the run's fallback (`OutputLimitFallback`) when a
 * seller refuses a request's guessed limit before it answers. The fallback is
 * then taken for the rest of the run: one refused request, not one per turn.
 * Events before the refusal (the `start` of the refused reply) are dropped, so
 * the chat sees one reply.
 */
export function retryRefusedOutputLimit(stream: ProviderStream): ProviderStream {
  return (model, context, options) => {
    const fallback = (model as LimitedModel).outputLimitFallback;
    if (!fallback || fallback.taken || requestedMaxTokens(model, options) <= fallback.maxTokens) return stream(model, context, options);
    const outer = createAssistantMessageEventStream();
    void (async () => {
      const held: AssistantMessageEvent[] = [];
      let passing = false;
      try {
        for await (const event of stream(model, context, options)) {
          if (passing) { outer.push(event); continue; }
          if (event.type === 'start') { held.push(event); continue; }
          if (event.type === 'error' && refusesOutputLimit(event.error.errorMessage)) {
            fallback.taken = true;
            for await (const retried of stream(model, context, options)) outer.push(retried);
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
    return readingIncompleteAsCompleted((model, context, options) => endUnfinishedToolCallsAsCut(streamSimpleOpenAIResponses(model as Model<'openai-responses'>, context, options)));
  }
  return (model, context, options) => streamSimpleOpenAICompletions(model as Model<'openai-completions'>, context, options);
}

/**
 * Sends every request of this registry's gateway sessions over `api` through the
 * chat's stream function: each asks for at most the run's output limit
 * (`withinOutputLimit`), a guessed limit a seller refuses is asked again at
 * the run's fallback (`retryRefusedOutputLimit`), Anthropic Messages bodies
 * get their thinking shaped (`streamGatewayAnthropic`), and a Responses reply
 * cut mid tool call ends as cut. pi keeps one provider per API for the whole
 * process, so everything that differs between chats comes with the run's
 * model. A session hook would miss the requests pi makes outside a turn
 * (compaction and branch summaries call the provider directly).
 */
export function registerGatewayProvider(modelRegistry: ModelRegistry, api: GatewayChatModel['api']): void {
  modelRegistry.registerProvider(GATEWAY_PROVIDER_ID, {
    api,
    streamSimple: retryRefusedOutputLimit(withinOutputLimit(providerStream(api))),
  });
}
