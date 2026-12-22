import { usageForBilling, type ProviderStreamCallbacks, type SerializedHttpResponse, type SerializedHttpResponseChunk } from '@antseed/node';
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

/** The JSON an SSE event carries: its data lines, joined as the SSE spec says. */
const eventPayload = (event: string): Json | undefined =>
  parseObject([...event.matchAll(/^data:([^\r\n]*)/gm)].map((line) => line[1]).join('\n'));

/** Whether an event ends an answer of its format. The usage of the call comes in it or after it. */
function isClosing(payload: Json | undefined, format: RequestFormat): boolean {
  if (format === 'anthropic') return payload?.type === 'message_delta';
  if (format === 'openai-responses') return payload?.type === 'response.completed' || payload?.type === 'response.incomplete';
  return Array.isArray(payload?.choices) && payload.choices.some((choice) => isObject(choice) && Boolean(choice.finish_reason));
}

/** Whether a call completed, judged on its whole response: only such a call counts, and only such an answer gets the sum. */
function isCompleted({ statusCode, body }: SerializedHttpResponse, format: RequestFormat): boolean {
  const text = decoder.decode(body);
  const json = parseObject(text);
  const payloads = json ? [json] : text.split(/(?<=(?:\r\n|\n|\r(?!\n)){2})/).map(eventPayload);
  if (statusCode >= 400 || /^event: ?error/m.test(text)) return false;
  if (payloads.some((payload) => Boolean(payload?.error) || /^(error|response\.(failed|cancelled))$/.test(String(payload?.type)))) return false;
  if (format !== 'openai-responses') return true;
  // The last event that carries the response has its outcome; one that names no status is taken as complete.
  const response = json ?? payloads.filter((payload) => isObject(payload?.response)).pop()?.response as Json | undefined;
  return response?.status === undefined || response.status === 'completed' || response.status === 'incomplete';
}

/** Puts `total` in a payload as its format's own usage, and keeps what else the upstream said there. */
function setUsage(payload: Json, { fresh, cached, output }: Tokens, format: RequestFormat): Json {
  const holder = !isObject(payload.usage) && isObject(payload.response) ? payload.response : payload;
  const kept = Object.entries(isObject(holder.usage) ? holder.usage : {})
    .filter(([key]) => !/_tokens$|cache|^(input|prompt)_tokens_details$|^estimated$/.test(key));
  const input = fresh + cached;
  holder.usage = {
    ...Object.fromEntries(kept),
    ...(format === 'anthropic' ? { input_tokens: fresh, cache_creation_input_tokens: 0, cache_read_input_tokens: cached, output_tokens: output }
      : format === 'openai' ? { prompt_tokens: input, completion_tokens: output, total_tokens: input + output, prompt_tokens_details: { cached_tokens: cached } }
        : { input_tokens: input, output_tokens: output, total_tokens: input + output, input_tokens_details: { cached_tokens: cached } }),
  };
  return payload;
}

/**
 * The held end of an answer, with `total` in the last event that reports usage, else in the closing one.
 * A chat stream closed by `[DONE]` alone gets a usage chunk before it, modelled on its `last` chunk.
 */
function setEventUsage(events: string[], total: Tokens, format: RequestFormat, last: Json | undefined): string[] {
  const payloads = events.map(eventPayload);
  let at = payloads.findIndex(Boolean);
  payloads.forEach((payload, i) => {
    if (isObject(payload?.usage) || (isObject(payload?.response) && isObject(payload.response.usage))) at = i;
  });
  const data = `data: ${JSON.stringify(setUsage(payloads[at] ?? { ...last, choices: [] }, total, format))}`;
  if (at < 0) return [`${data}\n\n`, ...events];
  // One data line takes the place of the event's data lines; its other lines and line endings stay.
  return events.map((event, i) => (i === at ? event.replace(/^data:[^\r\n]*(?:(?:\r\n|\r|\n)data:[^\r\n]*)*/m, () => data) : event));
}

/**
 * Token usage of a whole agent loop. One buyer request takes one upstream call
 * per tool round plus the answer, and is priced from the answer alone, so a
 * completed answer reports the sum of the completed calls. Each call is read
 * with the function buyer and seller bill by.
 */
export class LoopUsage {
  private readonly _sum: Tokens = { fresh: 0, cached: 0, output: 0 };
  calls = 0;

  constructor(private readonly _format: RequestFormat) {}

  /** Count a call if it completed and reports usage. Returns whether it completed. */
  add(requestBody: Uint8Array, response: SerializedHttpResponse): boolean {
    this.calls += 1;
    if (!isCompleted(response, this._format)) return false;
    const { usage, estimated } = usageForBilling(requestBody, response);
    if (!estimated) {
      this._sum.fresh += usage.freshInputTokens;
      this._sum.cached += usage.cachedInputTokens;
      this._sum.output += usage.outputTokens;
    }
    return true;
  }

  /**
   * Count the call that ends the loop, and put the sum in its answer: in the
   * end of the stream still held in `end` (a stream is billed from what the
   * buyer receives) or in a JSON body (billed as returned). The answer of a
   * single call, and one that did not complete, stay as the upstream sent them.
   */
  finish(requestBody: Uint8Array, response: SerializedHttpResponse, end?: AnswerEnd): SerializedHttpResponse {
    if (this.calls === 0) return response;
    const total = this.add(requestBody, response) && Object.values(this._sum).some(Boolean) ? this._sum : undefined;
    end?.release(total);
    const json = total && parseObject(decoder.decode(response.body));
    if (!json || !Array.isArray(json.choices ?? json.content ?? json.output)) return response;
    return { ...response, body: encoder.encode(JSON.stringify(setUsage(json, total, this._format))) };
  }
}

/**
 * Forwards one call's events to the buyer. With `hold`, the end of an answer
 * waits until the outcome of the call is known: a usage report can't be taken
 * back once it is sent. A chat stream may end without a closing event, so its
 * usage chunk and `[DONE]` are held too, until more of the answer follows.
 */
export class AnswerEnd {
  private _held: string[] = [];
  private _closed = false;
  private _last: Json | undefined;
  private _done: SerializedHttpResponseChunk | undefined;

  constructor(
    private readonly _requestId: string,
    private readonly _callbacks: ProviderStreamCallbacks,
    private readonly _format: RequestFormat,
    private readonly _hold: boolean,
  ) {}

  event(event: string): void {
    if (!this._hold) return this._send(event);
    const payload = eventPayload(event);
    this._last = payload ?? this._last;
    this._closed ||= isClosing(payload, this._format);
    const isTrailer = this._format === 'openai' && (payload
      ? Array.isArray(payload.choices) && payload.choices.length === 0 && isObject(payload.usage)
      : this._held.length > 0 || /^data: ?\[DONE\]/m.test(event));
    if (!this._closed && !isTrailer) this.release();
    if (this._closed || isTrailer) this._held.push(event);
    else this._send(event);
  }

  /** A chunk without payload: a keep-alive, or the end of the stream. */
  marker(chunk: SerializedHttpResponseChunk): void {
    if (this._held.length > 0 && chunk.done) this._done = chunk;
    else this._callbacks.onResponseChunk(chunk);
  }

  /** Send what is held, reporting `total` if there is one. */
  release(total?: Tokens): void {
    const events = total && this._held.length > 0 ? setEventUsage(this._held, total, this._format, this._last) : this._held;
    this._held = [];
    for (const event of events) this._send(event);
    if (this._done) this._callbacks.onResponseChunk(this._done);
    this._done = undefined;
  }

  private _send(event: string): void {
    this._callbacks.onResponseChunk({ requestId: this._requestId, data: encoder.encode(event), done: false });
  }
}
