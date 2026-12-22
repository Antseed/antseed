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

/** Whether an event ends a complete answer. The usage of the call comes in it or after it. */
function isClosing(payload: Json | undefined, format: RequestFormat): boolean {
  if (format === 'anthropic') return payload?.type === 'message_delta';
  if (format === 'openai-responses') return payload?.type === 'response.completed' || payload?.type === 'response.incomplete';
  return Array.isArray(payload?.choices) && payload.choices.some((choice) => isObject(choice) && Boolean(choice.finish_reason));
}

const isFailure = (payload: Json | undefined): boolean =>
  payload !== undefined && (payload.type === 'error' || payload.type === 'response.failed' || payload.status === 'failed' || isObject(payload.error));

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

/** The held end of an answer, with `total` in the last event that reports usage, else in the closing one. */
function setEventUsage(events: string[], total: Tokens, format: RequestFormat): string[] {
  let at = 0;
  events.forEach((event, i) => {
    const payload = eventPayload(event);
    if (isObject(payload?.usage) || (isObject(payload?.response) && isObject(payload.response.usage))) at = i;
  });
  return events.map((event, i) => {
    if (i !== at) return event;
    let data = `data: ${JSON.stringify(setUsage(eventPayload(event)!, total, format))}`;
    // One data line takes the place of the event's data lines; its other lines and line endings stay.
    return event.replace(/^data:[^\r\n]*(\r\n|\r|\n|$)/gm, (_line, eol: string) => {
      const line = data && data + eol;
      data = '';
      return line;
    });
  });
}

/**
 * Token usage of a whole agent loop. One buyer request takes one upstream call
 * per tool round plus the answer, and is priced from the answer alone, so a
 * complete answer reports the sum of the calls. Each call is read with the
 * function buyer and seller bill by.
 */
export class LoopUsage {
  private readonly _sum: Tokens = { fresh: 0, cached: 0, output: 0 };
  calls = 0;

  constructor(private readonly _format: RequestFormat) {}

  /** Count a finished call. One that reports no usage adds nothing. */
  add(requestBody: Uint8Array, response: SerializedHttpResponse): void {
    this.calls += 1;
    const { usage, estimated } = usageForBilling(requestBody, response);
    if (estimated) return;
    this._sum.fresh += usage.freshInputTokens;
    this._sum.cached += usage.cachedInputTokens;
    this._sum.output += usage.outputTokens;
  }

  /**
   * Count the call that ends the loop, and put the sum in its answer: in the
   * end of the stream still held in `end` (a stream is billed from what the
   * buyer receives) or in a JSON body (billed as returned). The answer of a
   * single call, and a failed one, stay as the upstream sent them.
   */
  finish(requestBody: Uint8Array, response: SerializedHttpResponse, end?: AnswerEnd): SerializedHttpResponse {
    this.add(requestBody, response);
    const text = decoder.decode(response.body);
    const json = parseObject(text);
    const total = this._sum;
    const complete = this.calls > 1 && total.fresh + total.cached + total.output > 0 && response.statusCode < 400 && !isFailure(json);
    end?.release(complete ? (held) => setEventUsage(held, total, this._format) : undefined);
    if (!complete || !json || !Array.isArray(json.choices ?? json.content ?? json.output)) return response;
    return { ...response, body: encoder.encode(JSON.stringify(setUsage(json, total, this._format))) };
  }
}

/**
 * Forwards one call's events to the buyer. With `hold`, the end of an answer,
 * from its closing event on, waits until the outcome of the call is known: a
 * usage report can't be taken back once it is sent.
 */
export class AnswerEnd {
  private _held: string[] = [];
  private _failed = false;
  private _done: SerializedHttpResponseChunk | undefined;

  constructor(
    private readonly _requestId: string,
    private readonly _callbacks: ProviderStreamCallbacks,
    private readonly _format: RequestFormat,
    private readonly _hold: boolean,
  ) {}

  event(event: string): void {
    const payload = this._hold ? eventPayload(event) : undefined;
    if (isFailure(payload) || (this._hold && /^event: ?error/m.test(event))) this._failed = true;
    if (this._held.length > 0 || isClosing(payload, this._format)) this._held.push(event);
    else this._send(event);
  }

  /** A chunk without payload: a keep-alive, or the end of the stream. */
  marker(chunk: SerializedHttpResponseChunk): void {
    if (this._held.length > 0 && chunk.done) this._done = chunk;
    else this._callbacks.onResponseChunk(chunk);
  }

  /** Send what is held, through `rewrite` unless the stream reported a failure. */
  release(rewrite?: (held: string[]) => string[]): void {
    for (const event of rewrite && !this._failed ? rewrite(this._held) : this._held) this._send(event);
    this._held = [];
    if (this._done) this._callbacks.onResponseChunk(this._done);
    this._done = undefined;
  }

  private _send(event: string): void {
    this._callbacks.onResponseChunk({ requestId: this._requestId, data: encoder.encode(event), done: false });
  }
}
