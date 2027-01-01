import type { Api, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from '@mariozechner/pi-ai';
import { streamSimpleOpenAICompletions } from '@mariozechner/pi-ai/openai-completions';
import { streamSimpleOpenAIResponses } from '@mariozechner/pi-ai/openai-responses';
import type { ModelRegistry } from '@mariozechner/pi-coding-agent';
import { streamGatewayAnthropic } from './anthropic-thinking.js';
import { GATEWAY_PROVIDER_ID, type GatewayChatModel } from './gateway-model.js';
import { trackChatRun } from './served-peer.js';

type ProviderStream = (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream;

function providerStream(api: GatewayChatModel['api']): ProviderStream {
  switch (api) {
    case 'anthropic-messages':
      return (model, context, options) => streamGatewayAnthropic(model as Model<'anthropic-messages'>, context, options);
    case 'openai-responses':
      return (model, context, options) => withIncompleteAsPiReadsIt(() => streamSimpleOpenAIResponses(model as Model<'openai-responses'>, context, options));
    case 'openai-completions':
      return (model, context, options) => withIncompleteAsPiReadsIt(() => streamSimpleOpenAICompletions(model as Model<'openai-completions'>, context, options));
    default: {
      const unknown: never = api;
      throw new Error(`No chat stream for API ${String(unknown)}`);
    }
  }
}

/**
 * How a Messages seller says that the model's context window is full. Translated, the reply ends as at its output limit,
 * with this as `native_finish_reason` (`nativeFinishReason` in `packages/api-adapter`). pi takes it for a refusal of the
 * chat as too long.
 */
const CONTEXT_WINDOW_EXCEEDED = 'model_context_window_exceeded';

/**
 * pi's Responses parser reads how a reply ended, and its usage, only from
 * `response.completed`, and ignores `response.incomplete`: the event a
 * Responses seller ends a reply with when it is cut at its output limit or
 * stopped by a content filter. A write cut mid call would end as a finished
 * reply and run. `start` runs with fetch answering that event as pi reads it
 * (`incompleteAsPiReadsIt`). A Chat Completions reply that filled the context
 * window gets that as its reason. The OpenAI client pi makes takes the global fetch
 * when it is made, inside `start`.
 */
function withIncompleteAsPiReadsIt(start: () => AssistantMessageEventStream): AssistantMessageEventStream {
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input, init) => rewriteIncomplete(await previous(input, init))) as typeof fetch;
  try {
    return start();
  } finally {
    globalThis.fetch = previous;
  }
}

function rewriteIncomplete(response: Response): Response {
  if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) return response;
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  // The line still being received: a record split across chunks is rewritten whole.
  let partial = '';
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const lines = (partial + decoder.decode(chunk, { stream: true })).split('\n');
      partial = lines.pop()!;
      controller.enqueue(encoder.encode(lines.map((line) => `${rewriteIncompleteLine(line)}\n`).join('')));
    },
    flush(controller) {
      const rest = partial + decoder.decode();
      if (rest.length > 0) controller.enqueue(encoder.encode(rewriteIncompleteLine(rest)));
    },
  }));
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

function rewriteIncompleteLine(line: string): string {
  if (!line.startsWith('data:') || !(line.includes('response.incomplete') || line.includes(CONTEXT_WINDOW_EXCEEDED))) return line;
  try {
    const record = JSON.parse(line.slice('data:'.length)) as { type?: unknown; response?: Record<string, unknown>; choices?: Array<Record<string, unknown>> };
    if (record.choices?.[0]?.['native_finish_reason'] === CONTEXT_WINDOW_EXCEEDED) {
      record.choices[0]['finish_reason'] = CONTEXT_WINDOW_EXCEEDED;
      return `data: ${JSON.stringify(record)}`;
    }
    return record.type === 'response.incomplete' ? `data: ${JSON.stringify(incompleteAsPiReadsIt(record.response ?? {}))}` : line;
  } catch {
    return line;
  }
}

/**
 * An incomplete Responses reply as pi reads it. Stopped by a content filter:
 * `response.failed`, so the run ends with that error, as over Chat
 * Completions. Otherwise (cut at its output limit, or no reason given):
 * `response.completed` with `status: 'incomplete'`, so pi ends the reply as
 * `length` (the cut-reply guard refuses its tool calls) and keeps its usage.
 * The event itself says the reply is incomplete, whether its record repeats
 * the status or not. One that filled the context window gets that as its
 * status: pi ends it as an error with that name, and still keeps its usage.
 */
function incompleteAsPiReadsIt(response: Record<string, unknown>): Record<string, unknown> {
  const reason = (response['incomplete_details'] as { reason?: unknown } | undefined)?.reason;
  if (reason === 'content_filter') {
    return { type: 'response.failed', response: { ...response, status: 'failed', error: { code: 'content_filter', message: "the seller's content filter stopped the reply" } } };
  }
  return { type: 'response.completed', response: { ...response, status: response['native_finish_reason'] === CONTEXT_WINDOW_EXCEEDED ? CONTEXT_WINDOW_EXCEEDED : 'incomplete' } };
}

/**
 * `model` for requests that also end with `signal`. pi asks for a split summary's two halves at once and, when one
 * fails, no longer stops the other. On the model, as pi registers one provider per API for all chats.
 */
export function endedBy(model: GatewayChatModel, signal: AbortSignal): GatewayChatModel {
  return { ...model, endedBy: signal };
}

/**
 * Sends every request of this registry's gateway sessions over `api` asking
 * for at most the model's `maxTokens`, the seller's output limit: pi's
 * compaction asks for its own budget (a share of its compaction reserve),
 * which can be more than the seller accepts. Anthropic Messages bodies get
 * their thinking shaped (`streamGatewayAnthropic`), and a reply cut at a limit
 * ends as cut (`withIncompleteAsPiReadsIt`). A session hook would
 * miss the requests pi makes outside a turn (compaction and branch summaries
 * call the provider directly).
 */
export function registerGatewayProvider(modelRegistry: ModelRegistry, api: GatewayChatModel['api']): void {
  const stream = providerStream(api);
  modelRegistry.registerProvider(GATEWAY_PROVIDER_ID, {
    api,
    streamSimple: (model, context, options) => {
      const { endedBy: ended, replied, ...forwardedModel } = model as GatewayChatModel;
      const signals = [options?.signal, ended].filter((signal) => signal !== undefined);
      const request = () => stream(forwardedModel, context, {
        ...options,
        maxTokens: Math.min(options?.maxTokens ?? model.maxTokens, model.maxTokens),
        ...(signals.length > 0 ? { signal: AbortSignal.any(signals) } : {}),
      });
      if (!replied) return request();
      let events!: AssistantMessageEventStream;
      // One per request: the two halves of a split summary end on their own.
      const { lastStreamEnded } = trackChatRun(() => {}, async () => { events = request(); });
      const reply = events.result().then(async (message) => {
        await replied(message, lastStreamEnded);
        return message;
      });
      return Object.assign(events, { result: () => reply });
    },
  });
}
