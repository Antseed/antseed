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
      return (model, context, options) => withAnswersRead(async (answer) => rewriteIncomplete(await overflowAsPiReadsIt(answer)), () => streamSimpleOpenAIResponses(model as Model<'openai-responses'>, context, options));
    case 'openai-completions':
      return (model, context, options) => withAnswersRead(overflowAsPiReadsIt, () => streamSimpleOpenAICompletions(model as Model<'openai-completions'>, context, options));
    default: {
      const unknown: never = api;
      throw new Error(`No chat stream for API ${String(unknown)}`);
    }
  }
}

/** Runs `start` with fetch giving each answer as `read` returns it. The OpenAI client pi makes takes the global fetch when it is made, inside `start`. */
function withAnswersRead(read: (answer: Response) => Promise<Response>, start: () => AssistantMessageEventStream): AssistantMessageEventStream {
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input, init) => read(await previous(input, init))) as typeof fetch;
  try {
    return start();
  } finally {
    globalThis.fetch = previous;
  }
}

/** The statuses a seller refuses a chat as too long with. */
const REFUSAL_STATUSES: ReadonlySet<number> = new Set([400, 413, 422]);

/**
 * pi knows a refusal as too long only by its words, and gets an error's message without its code. So the code goes into
 * the message. Any other error is passed on unread, and so is one whose header asks for a retry: the OpenAI client then
 * asks again without waiting for the body.
 */
async function overflowAsPiReadsIt(response: Response): Promise<Response> {
  if (!REFUSAL_STATUSES.has(response.status) || response.headers.get('x-should-retry') === 'true') return response;
  const body = await response.clone().json().catch(() => undefined) as { error?: { code?: unknown; message?: unknown } } | null | undefined;
  const error = body?.error;
  if (error?.code !== 'context_length_exceeded' || typeof error.message !== 'string') return response;
  return new Response(JSON.stringify({ ...body, error: { ...error, message: `${error.message} (${error.code})` } }), { status: response.status, statusText: response.statusText, headers: response.headers });
}

/**
 * pi's Responses parser reads how a reply ended, and its usage, only from
 * `response.completed`, and ignores `response.incomplete`: the event a
 * Responses seller ends a reply with when it is cut at its output limit or
 * stopped by a content filter. A write cut mid call would end as a finished
 * reply and run. So that event is rewritten as pi reads it
 * (`incompleteAsPiReadsIt`).
 */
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
  if (!line.startsWith('data:') || !line.includes('response.incomplete')) return line;
  try {
    const record = JSON.parse(line.slice('data:'.length)) as { type?: unknown; response?: Record<string, unknown> };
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
 * the status or not.
 */
function incompleteAsPiReadsIt(response: Record<string, unknown>): Record<string, unknown> {
  const reason = (response['incomplete_details'] as { reason?: unknown } | undefined)?.reason;
  if (reason === 'content_filter') {
    return { type: 'response.failed', response: { ...response, status: 'failed', error: { code: 'content_filter', message: "the seller's content filter stopped the reply" } } };
  }
  return { type: 'response.completed', response: { ...response, status: 'incomplete' } };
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
 * their thinking shaped (`streamGatewayAnthropic`), and a Responses reply cut
 * at its limit ends as cut (`rewriteIncomplete`). A session hook would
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
      // One per request: the two halves of a split summary end on their own.
      const { result: events, lastStreamEnded } = trackChatRun(() => {}, request);
      const reply = events.result().then(async (message) => {
        await replied(message, lastStreamEnded);
        return message;
      });
      return Object.assign(events, { result: () => reply });
    },
  });
}
