import { usageForBilling, type ProviderStreamCallbacks, type SerializedHttpResponse, type SerializedHttpResponseChunk } from '@antseed/node';
import { SSE_EVENT_DELIMITER } from './sse-parser.js';
import type { RequestFormat } from './tools.js';

type Json = Record<string, unknown>;

/** Tokens the way a request is priced: fresh input, cached input and output, counted apart. */
interface Tokens { fresh: number; cached: number; output: number }

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

function parseObject(text: string): Json | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The values of an SSE event's `data:` or `event:` lines. */
const fields = (event: string, name: 'data' | 'event'): string[] =>
  [...event.matchAll(/^(data|event):([^\r\n]*)/gm)].filter((line) => line[1] === name).map((line) => line[2]!.trim());

/** Whether a payload, or an event name given as its type, reports a failure. */
const isFailure = (payload: Json | undefined): boolean => Boolean(payload?.error) || /^(error|response\.(failed|cancelled))$/.test(String(payload?.type));

/** Whether a Responses result is final. One that names no status counts as final. */
const isFinal = (result: unknown): boolean => !isObject(result) || /^(completed|incomplete)$/.test(String(result.status ?? 'completed'));

/** Whether an event's payload says that the answer reached its end. */
function isEnd(payload: Json | undefined, format: RequestFormat): boolean {
  if (format === 'anthropic') return payload?.type === 'message_stop' || (isObject(payload?.delta) && Boolean(payload.delta.stop_reason));
  if (format === 'openai-responses') return (payload?.type === 'response.completed' || payload?.type === 'response.incomplete') && isFinal(payload.response);
  return Array.isArray(payload?.choices) && payload.choices.some((choice) => isObject(choice) && Boolean(choice.finish_reason));
}

/** Whether a call completed: it reports no failure, and a stream has an end signal in an event that a blank line closes. */
function isCompleted({ statusCode, body }: SerializedHttpResponse, format: RequestFormat): boolean {
  if (statusCode >= 400) return false;
  const text = decoder.decode(body);
  const json = parseObject(text);
  if (json) return !isFailure(json) && (format !== 'openai-responses' || isFinal(json));
  const events = text.split(SSE_EVENT_DELIMITER);
  let ended = false;
  for (const [i, event] of events.entries()) {
    const lines = fields(event, 'data');
    const payload = parseObject(lines.filter((line) => line !== '[DONE]').join('\n'));
    // Lines that do not join into JSON are read one by one for failures, as the shared usage reader does.
    if (fields(event, 'event').some((type) => isFailure({ type })) || (payload ? [payload] : lines.map(parseObject)).some(isFailure)) return false;
    ended ||= i < events.length - 1 && (isEnd(payload, format) || (format === 'openai' && lines.includes('[DONE]')));
  }
  return ended;
}

/** The part of a payload that reports usage: the payload itself, or its `response`. */
const usageHolder = (payload: Json | undefined): Json | undefined => [payload, payload?.response].filter(isObject).find((part) => isObject(part.usage));

/** `payload` with `total` as its format's own usage. What else the upstream said there stays. */
function withUsage(payload: Json, { fresh, cached, output }: Tokens, format: RequestFormat): string {
  const holder = usageHolder(payload)!;
  const kept = Object.entries(holder.usage as Json).filter(([key]) => !/_tokens$|cache|^(input|prompt)_tokens_details$|^estimated$/.test(key));
  const input = fresh + cached;
  holder.usage = {
    ...Object.fromEntries(kept),
    ...(format === 'anthropic' ? { input_tokens: fresh, cache_creation_input_tokens: 0, cache_read_input_tokens: cached, output_tokens: output }
      : format === 'openai' ? { prompt_tokens: input, completion_tokens: output, total_tokens: input + output, prompt_tokens_details: { cached_tokens: cached } }
        : { input_tokens: input, output_tokens: output, total_tokens: input + output, input_tokens_details: { cached_tokens: cached } }),
  };
  return JSON.stringify(payload);
}

/**
 * Token usage of a whole agent loop. A request is priced from its answer alone, so the answer reports the sum of
 * the calls, each read with the function buyer and seller bill by. One call that did not complete, or whose usage
 * had to be estimated, switches the sum off: the answer then stays as the upstream sent it.
 */
export class LoopUsage {
  private _sum: Tokens | undefined = { fresh: 0, cached: 0, output: 0 };
  calls = 0;

  constructor(private readonly _format: RequestFormat) {}

  add(requestBody: Uint8Array, response: SerializedHttpResponse): void {
    this.calls += 1;
    const { usage, estimated } = usageForBilling(requestBody, response);
    if (estimated || !isCompleted(response, this._format)) this._sum = undefined;
    if (!this._sum) return;
    this._sum.fresh += usage.freshInputTokens;
    this._sum.cached += usage.cachedInputTokens;
    this._sum.output += usage.outputTokens;
  }

  /** Count the call that ends a loop, and put the sum in the end of its stream, held in `end`, or in its JSON body. */
  finish(requestBody: Uint8Array, response: SerializedHttpResponse, end?: AnswerEnd): SerializedHttpResponse {
    if (this.calls === 0) return response;
    this.add(requestBody, response);
    end?.release(this._sum);
    const json = parseObject(decoder.decode(response.body));
    if (!this._sum || !json || !usageHolder(json)) return response;
    return { ...response, body: encoder.encode(withUsage(json, this._sum, this._format)) };
  }
}

/**
 * Forwards one call's events to the buyer. With `hold`, what may be the end of the answer (an end signal, a bare usage
 * report, `[DONE]`) waits for the outcome of the call, or for more of the answer: a sent report can't be taken back.
 */
export class AnswerEnd {
  private readonly _held: { chunk: SerializedHttpResponseChunk; payload?: Json }[] = [];
  private _closed = false;

  constructor(
    private readonly _requestId: string,
    private readonly _callbacks: ProviderStreamCallbacks,
    private readonly _format: RequestFormat,
    private readonly _hold: boolean,
  ) {}

  event(event: string): void {
    const lines = fields(event, 'data');
    // Only an event with one data line can get the sum.
    const payload = lines.length === 1 ? parseObject(lines[0]!) : undefined;
    this._closed ||= isEnd(payload, this._format);
    const isBareUsage = isObject(payload?.usage) && !(Array.isArray(payload.choices) && payload.choices.length > 0);
    this._held.push({ chunk: { requestId: this._requestId, data: encoder.encode(event), done: false }, payload });
    if (!this._hold || !(this._closed || isBareUsage || lines.includes('[DONE]'))) this.release();
  }

  /** A chunk without payload: a keep-alive, or the end of the stream, which waits behind what is held. */
  marker(chunk: SerializedHttpResponseChunk): void {
    if (this._held.length > 0 && chunk.done) this._held.push({ chunk });
    else this._callbacks.onResponseChunk(chunk);
  }

  /** Send what is held, with `total`, if there is one, in place of its last usage report. */
  release(total?: Tokens): void {
    const held = this._held.splice(0);
    const last = total && held.filter(({ payload }) => usageHolder(payload)).pop();
    if (last) {
      const data = `data: ${withUsage(last.payload!, total, this._format)}`;
      last.chunk.data = encoder.encode(decoder.decode(last.chunk.data).replace(/^data:[^\r\n]*/m, () => data));
    }
    for (const { chunk } of held) this._callbacks.onResponseChunk(chunk);
  }
}
