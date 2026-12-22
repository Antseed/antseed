import { usageForBilling, type ProviderStreamCallbacks, type SerializedHttpResponse, type SerializedHttpResponseChunk } from '@antseed/node';
import { SSE_EVENT_DELIMITER } from './sse-parser.js';
import { stripInternalToolCalls, type RequestFormat } from './tools.js';

type Json = Record<string, unknown>;

/** Tokens the way a request is priced: fresh input, cached input and output, counted apart. `written` is the part of `fresh` written to a cache. */
interface Tokens { fresh: number; written: number; cached: number; output: number }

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

const isReason = (reason: unknown): boolean => typeof reason === 'string' && reason !== '';

/** Whether an event's payload says that the answer reached its end. */
function isEnd(payload: Json | undefined, format: RequestFormat): boolean {
  if (format === 'anthropic') return payload?.type === 'message_stop' || (payload?.type === 'message_delta' && isObject(payload.delta) && isReason(payload.delta.stop_reason));
  if (format === 'openai-responses') return (payload?.type === 'response.completed' || payload?.type === 'response.incomplete') && isFinal(payload.response);
  return Array.isArray(payload?.choices) && payload.choices.some((choice) => isObject(choice) && isReason(choice.finish_reason));
}

/** The payloads of a call that completed: it reports no failure, and a stream has an end signal and no data after its last blank line. */
function completedCall({ statusCode, body }: SerializedHttpResponse, format: RequestFormat): Json[] | undefined {
  const text = decoder.decode(body);
  const json = parseObject(text);
  if (statusCode >= 400 || isFailure(json)) return undefined;
  if (json) return format !== 'openai-responses' || isFinal(json) ? [json] : undefined;
  const events = text.split(SSE_EVENT_DELIMITER);
  const payloads: Json[] = [];
  let ended = false;
  for (const event of events) {
    const lines = fields(event, 'data');
    const payload = parseObject(lines.join('\n'));
    // A failure also counts in a single line or next to a `[DONE]`, as the shared usage reader reads them.
    const parts = payload ? [payload] : [lines.filter((line) => line !== '[DONE]').join('\n'), ...lines].map(parseObject);
    if (parts.some(isFailure) || fields(event, 'event').some((type) => isFailure({ type }))) return undefined;
    if (payload) payloads.push(payload);
    ended ||= isEnd(payload, format) || (format === 'openai' && lines.join('\n') === '[DONE]');
  }
  return ended && fields(events.at(-1)!, 'data').length === 0 ? payloads : undefined;
}

/** The part of a payload that reports usage: the payload itself, its `response` or its `message`. */
const usageHolder = (payload: Json | undefined): (Json & { usage: Json }) | undefined =>
  [payload, payload?.response, payload?.message].filter(isObject).find((part): part is Json & { usage: Json } => isObject(part.usage));

const without = (object: unknown, dropped: RegExp): Json => Object.fromEntries(Object.entries(isObject(object) ? object : {}).filter(([key]) => !dropped.test(key)));

/** `payload` with `total` as its format's own usage. What else the upstream said there stays, except counts that `total` makes wrong. */
function withUsage(payload: Json, { fresh, written, cached, output }: Tokens, format: RequestFormat): string {
  const holder = usageHolder(payload)!;
  const { prompt_tokens_details, input_tokens_details = prompt_tokens_details, ...rest } = holder.usage;
  const details = { ...without(input_tokens_details, /cache|^text_tokens$/), cached_tokens: cached };
  const input = fresh + cached;
  holder.usage = {
    ...without(rest, /_tokens$|cache|^estimated$/),
    ...(format === 'anthropic' ? { input_tokens: fresh - written, cache_creation_input_tokens: written, cache_read_input_tokens: cached, output_tokens: output }
      : format === 'openai' ? { prompt_tokens: input, completion_tokens: output, total_tokens: input + output, prompt_tokens_details: details }
        : { input_tokens: input, output_tokens: output, total_tokens: input + output, input_tokens_details: details }),
  };
  return JSON.stringify(payload);
}

/**
 * Token usage of a whole agent loop. A request is priced from its answer alone, so the answer reports the sum of
 * the calls, each read with the function buyer and seller bill by. One call that did not complete or reported no
 * usage switches the sum off: the answer then stays as the upstream sent it.
 */
export class LoopUsage {
  private _sum: Tokens | undefined = { fresh: 0, written: 0, cached: 0, output: 0 };
  calls = 0;

  constructor(private readonly _format: RequestFormat) {}

  /** Count a call. Returns its payloads if the sum still holds. */
  add(requestBody: Uint8Array, response: SerializedHttpResponse): Json[] {
    this.calls += 1;
    const sum = this._sum;
    this._sum = undefined;
    const payloads = sum && completedCall(response, this._format);
    if (!payloads) return [];
    const { usage, estimated } = usageForBilling(requestBody, response);
    if (estimated || (usage.inputTokens <= 0 && usage.outputTokens <= 0)) return [];
    // Messages itemises cache writes, billed as fresh input. Their count is in the report that the billed input comes from.
    const inputOf = (report: Json): number => usageForBilling(requestBody, { statusCode: 200, body: encoder.encode(JSON.stringify({ usage: report })) }).usage.inputTokens;
    const report = (this._format === 'anthropic' ? payloads : []).map((payload) => usageHolder(payload)?.usage).filter(isObject).filter((each) => inputOf(each) === usage.inputTokens).pop();
    const written = Math.min(usage.freshInputTokens, Math.max(0, Number.parseInt(String(report?.cache_creation_input_tokens), 10) || 0));
    this._sum = { fresh: sum.fresh + usage.freshInputTokens, written: sum.written + written, cached: sum.cached + usage.cachedInputTokens, output: sum.output + usage.outputTokens };
    return payloads;
  }

  /** Count the call that ends a loop, and put the sum in the end of its stream or in the JSON `body` to return. A stream returns what was forwarded. */
  finish(requestBody: Uint8Array, response: SerializedHttpResponse, end?: AnswerEnd, body = response.body): SerializedHttpResponse {
    const payloads = this.calls > 0 ? this.add(requestBody, response) : [];
    const total = this.calls > 0 ? this._sum : undefined;
    const json = parseObject(decoder.decode(body));
    end?.release(json ? undefined : total, payloads);
    if (json) return { ...response, body: total && usageHolder(json) ? encoder.encode(withUsage(json, total, this._format)) : body };
    return { ...response, body: end?.sent.length ? Buffer.concat(end.sent) : body };
  }
}

/**
 * Forwards one call's events to the buyer. With `hold`, what may be the last usage report or the end of the stream
 * waits for the outcome of the call, or for more of the answer: a sent report can't be taken back.
 */
export class AnswerEnd {
  private readonly _held: { chunk: SerializedHttpResponseChunk; payload?: Json; isReadable: boolean }[] = [];

  constructor(
    private readonly _requestId: string,
    private readonly _callbacks: ProviderStreamCallbacks,
    private readonly _format: RequestFormat,
    private readonly _hold: boolean,
    /** Everything forwarded so far, by every call of the loop. */
    readonly sent: Uint8Array[],
  ) {}

  private _send(chunk: SerializedHttpResponseChunk): void {
    this.sent.push(chunk.data);
    this._callbacks.onResponseChunk(chunk);
  }

  event(event: string): void {
    const chunk = { requestId: this._requestId, data: encoder.encode(event), done: false };
    if (!this._hold) return this._send(chunk);
    const data = fields(event, 'data').join('\n');
    const payload = parseObject(data);
    const isLast = isEnd(payload, this._format);
    const reports = this._format === 'openai' && isObject(payload?.usage);
    const hasChoices = Array.isArray(payload?.choices) && payload.choices.length > 0;
    this._held.push({ chunk, payload, isReadable: Boolean(payload) || data === '' || data === '[DONE]' });
    // A choice that finishes is not the end: other choices may go on.
    if (!(hasChoices ? isLast && reports : isLast || reports || data === '[DONE]' || this._held.length > 1)) this.release();
  }

  /** A chunk to send as it is. The end of the stream waits for the outcome of the call. */
  marker(chunk: SerializedHttpResponseChunk): void {
    if (this._hold && chunk.done) this._held.push({ chunk, isReadable: true });
    else this._send(chunk);
  }

  /**
   * Send what is held, with `total` in place of its last usage report, unless held data can't be read. If that report
   * was already sent or hidden, an event made from the last one in `payloads`, without any tool call, comes first.
   */
  release(total?: Tokens, payloads: Json[] = []): void {
    const held = this._held.splice(0);
    const last = held.filter(({ payload }) => usageHolder(payload)).pop();
    const report = payloads.filter((payload) => usageHolder(payload) && !payload.message).pop();
    if (total && held.every(({ isReadable }) => isReadable)) {
      if (last) {
        // One data line takes the place of the event's data lines. Its other lines and its line endings stay.
        const event = decoder.decode(last.chunk.data);
        const first = event.search(/^data:/m);
        const data = `data: ${withUsage(last.payload!, total, this._format)}`;
        last.chunk.data = encoder.encode(event.replace(/^data:[^\r\n]*(\r\n|\r|\n)/gm, (_line, eol: string, at: number) => (at === first ? data + eol : '')));
      } else if (report) {
        const clean = stripInternalToolCalls(report, this._format);
        if (clean.choices) clean.choices = [];
        if (isObject(clean.response)) clean.response = stripInternalToolCalls(clean.response, this._format);
        const data = `${clean.type ? `event: ${String(clean.type)}\n` : ''}data: ${withUsage(clean, total, this._format)}\n\n`;
        this._send({ requestId: this._requestId, data: encoder.encode(data), done: false });
      }
    }
    for (const { chunk } of held) this._send(chunk);
  }
}
