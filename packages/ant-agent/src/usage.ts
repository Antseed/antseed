import { extractUsage, parseJsonObject } from '@antseed/api-adapter';
import { usageForBilling, type ProviderStreamCallbacks, type SerializedHttpResponse, type SerializedHttpResponseChunk } from '@antseed/node';
import { answerEvents, failureEvent, SSE_EVENT_DELIMITER } from './sse-parser.js';
import { stripInternalToolCalls, type RequestFormat } from './tools.js';

type Json = Record<string, unknown>;

/** Tokens the way a request is priced: fresh input, cached input and output, counted apart. `written` is the part of `fresh` written to a cache, `reasoning` the part of `output` spent on it: NaN if a call did not say. */
interface Tokens { fresh: number; written: number; cached: number; output: number; reasoning: number }

/** Where each format itemises reasoning in its usage. */
const REASONING: Record<RequestFormat, [details: string, count: string]> = {
  anthropic: ['output_tokens_details', 'thinking_tokens'],
  openai: ['completion_tokens_details', 'reasoning_tokens'],
  'openai-responses': ['output_tokens_details', 'reasoning_tokens'],
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

const parseObject = (body: Uint8Array | string): Json | undefined => parseJsonObject(body) ?? undefined;

/** `text` with every bare CR turned into LF: the reader buyer and seller bill by ends a line at LF only. */
const inLf = (text: string): string => text.replace(/\r(?!\n)/g, '\n');

/** The values of an SSE event's `data:` or `event:` lines. */
const fields = (event: string, name: 'data' | 'event'): string[] =>
  [...event.matchAll(/^(data|event):([^\r\n]*)/gm)].filter((line) => line[1] === name).map((line) => line[2]!.trim());

/** A line of an event's data, other than a `[DONE]`. */
const DATA_LINE = /^data:(?! *\[DONE\])[^\r\n]*(\r\n|\r|\n)/gm;

/** An SSE event's payload, without a `[DONE]` next to it. One that names no type has the type its event is named. */
const payloadOf = (event: string): Json | undefined => {
  const payload = parseObject(fields(event, 'data').filter((line) => line !== '[DONE]').join('\n'));
  return payload && { type: fields(event, 'event').pop(), ...payload };
};

/** Whether a payload, or an event name given as its type, reports a failure. */
const isFailure = (payload: Json | undefined): boolean => Boolean(payload?.error) || /^(error|response\.(failed|cancelled))$/.test(String(payload?.type));

/** Whether a Responses result is final. One that names no status counts as final. */
const isFinal = (result: unknown): boolean => !isObject(result) || /^(completed|incomplete)$/.test(String(result.status ?? 'completed'));

const isReason = (reason: unknown): boolean => typeof reason === 'string' && reason !== '';

/** Whether an event's payload says that the answer reached its end. */
function isEnd(payload: Json | undefined, format: RequestFormat): boolean {
  if (format === 'anthropic') return payload?.type === 'message_stop';
  if (format === 'openai-responses') return (payload?.type === 'response.completed' || payload?.type === 'response.incomplete') && isFinal(payload.response);
  return Array.isArray(payload?.choices) && payload.choices.some((choice) => isObject(choice) && isReason(choice.finish_reason));
}

/** The part of a payload that reports usage: the payload itself, its `response` or its `message`. */
const usageHolder = (payload: Json | undefined): (Json & { usage: Json }) | undefined =>
  [payload, payload?.response, payload?.message].filter(isObject).find((part): part is Json & { usage: Json } => isObject(part.usage));

/** Whether a payload reports tokens, not just the upstream's own estimate of them. */
function reportsTokens(payload: Json | undefined): boolean {
  const usage = usageHolder(payload)?.usage;
  if (!usage || usage.estimated === true) return false;
  const { inputTokens, outputTokens } = extractUsage({ usage });
  return inputTokens > 0 || outputTokens > 0;
}

/** The payloads of a call that completed: it reports tokens and no failure, and a stream has an end signal and no data after its last blank line. */
function completedCall(statusCode: number, text: string, format: RequestFormat): Json[] | undefined {
  const json = parseObject(text);
  if (statusCode >= 400 || isFailure(json)) return undefined;
  if (json) return reportsTokens(json) && (format !== 'openai-responses' || isFinal(json)) ? [json] : undefined;
  const events = text.split(SSE_EVENT_DELIMITER);
  const payloads: Json[] = [];
  let isDone = false;
  let isMetered = false;
  for (const event of events) {
    const lines = fields(event, 'data');
    const payload = payloadOf(event);
    // A failure or a usage report also counts in a single line, as the shared usage reader reads them.
    const parts = payload ? [payload] : lines.map(parseObject);
    if (parts.some(isFailure) || fields(event, 'event').some((type) => isFailure({ type }))) return undefined;
    if (payload) payloads.push(payload);
    isMetered ||= parts.some(reportsTokens);
    isDone ||= format === 'openai' && lines.join('\n') === '[DONE]';
  }
  // Without a `[DONE]`, every chat choice has to finish.
  const choices = payloads.flatMap((payload) => (Array.isArray(payload.choices) ? payload.choices.filter(isObject) : []));
  const finished = new Set(choices.filter((choice) => isReason(choice.finish_reason)).map((choice) => choice.index));
  const ended = isDone || (payloads.some((payload) => isEnd(payload, format)) && choices.every((choice) => finished.has(choice.index)));
  return ended && isMetered && fields(events.at(-1)!, 'data').length === 0 ? payloads : undefined;
}

const responseOf = (payload: Json): Json => (isObject(payload.response) ? payload.response : payload);

/** `total` as the format's own usage. What else `reported` said stays, except token counts at any depth, which cover one call only. */
function usageOf({ fresh, written, cached, output, reasoning }: Tokens, format: RequestFormat, reported?: unknown): Json {
  const kept = JSON.parse(JSON.stringify({ ...(reported as Json | undefined), estimated: undefined }, (key, value: unknown) => (/_tokens$|^cache_creation$/.test(key) ? undefined : value))) as Record<string, Json | undefined>;
  const input = fresh + cached;
  const [details, count] = REASONING[format];
  return {
    ...kept,
    ...(Number.isNaN(reasoning) ? {} : { [details]: { ...kept[details], [count]: reasoning } }),
    ...(format === 'anthropic' ? { input_tokens: fresh - written, cache_creation_input_tokens: written, cache_read_input_tokens: cached, output_tokens: output }
      : format === 'openai' ? { prompt_tokens: input, completion_tokens: output, total_tokens: input + output, prompt_tokens_details: { ...kept.prompt_tokens_details, cached_tokens: cached } }
        : { input_tokens: input, output_tokens: output, total_tokens: input + output, input_tokens_details: { ...kept.input_tokens_details, cached_tokens: cached } }),
  };
}

/** An event with `total` for a call whose last `report` was already sent or hidden. A hidden one can repeat the agent's prompt and tools, so only named fields are taken. */
function usageEvent(total: Tokens, format: RequestFormat, report: Json): string {
  const usage = usageOf(total, format);
  const { id, object, created, created_at, model, status, incomplete_details } = responseOf(report);
  const { output } = stripInternalToolCalls(responseOf(report), format);
  if (format === 'openai') return `data: ${JSON.stringify({ id, object, created, model, choices: [], usage })}\n\n`;
  const [type, rest] = format === 'anthropic'
    ? ['message_delta', { delta: { stop_reason: isObject(report.delta) ? report.delta.stop_reason : null, stop_sequence: null }, usage }]
    : [report.type, { response: { id, object, created_at, model, status, incomplete_details, output, usage } }];
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...rest })}\n\n`;
}

/**
 * Token usage of a whole agent loop. A request is priced from its answer alone, so the answer reports the sum of
 * the calls, each read with the function buyer and seller bill by. One call that did not complete or reported no
 * usage switches the sum off: the answer then stays as the upstream sent it.
 */
export class LoopUsage {
  private _sum: Tokens | undefined = { fresh: 0, written: 0, cached: 0, output: 0, reasoning: 0 };
  calls = 0;

  constructor(private readonly _format: RequestFormat) {}

  /** Count a call. Returns the payload with its last usage report, or for Responses the one that ends the call. */
  add(requestBody: Uint8Array, response: SerializedHttpResponse): Json | undefined {
    this.calls += 1;
    const sum = this._sum;
    this._sum = undefined;
    const text = decoder.decode(response.body);
    const payloads = sum && completedCall(response.statusCode, text, this._format);
    if (!payloads) return undefined;
    const { usage } = usageForBilling(requestBody, { ...response, body: encoder.encode(inLf(text)) });
    // The parts of a billed count are in the report it comes from. Messages itemises cache writes, billed as fresh input.
    const reportsOf = (count: 'inputTokens' | 'outputTokens'): Json[] => payloads.map((payload) => usageHolder(payload)?.usage).filter(isObject)
      .filter((each) => each.estimated !== true && extractUsage({ usage: each })[count] === usage[count]);
    const written = Math.min(usage.freshInputTokens, Math.max(0, Number.parseInt(String(reportsOf('inputTokens').pop()?.cache_creation_input_tokens), 10) || 0));
    const [details, count] = REASONING[this._format];
    const reasoning = Math.floor(reportsOf('outputTokens').map((each) => (each[details] as Json | undefined)?.[count])
      .filter((each): each is number => typeof each === 'number' && each >= 0).pop() ?? NaN);
    this._sum = { fresh: sum.fresh + usage.freshInputTokens, written: sum.written + written, cached: sum.cached + usage.cachedInputTokens, output: sum.output + usage.outputTokens, reasoning: sum.reasoning + reasoning };
    return payloads.filter((payload) => (this._format === 'openai-responses' ? isEnd(payload, this._format) : usageHolder(payload))).pop();
  }

  /** Count the call that ends a loop, and put the sum in the end of its stream or in the JSON answer, `cleaned` if given. A stream returns what was forwarded. */
  finish(requestBody: Uint8Array, response: SerializedHttpResponse, end?: AnswerEnd, cleaned?: Json): SerializedHttpResponse {
    const report = this.calls > 0 ? this.add(requestBody, response) : (this._sum = undefined);
    const json = cleaned ?? parseObject(response.body);
    end?.release(json ? undefined : this._sum, report);
    if (!json) return end?.sent.length && response.statusCode < 400 ? { ...response, body: Buffer.concat(end.sent) } : response;
    const holder = usageHolder(json);
    if (this._sum && holder) holder.usage = usageOf(this._sum, this._format, holder.usage);
    else if (!cleaned) return response;
    return { ...response, body: encoder.encode(JSON.stringify(json)) };
  }
}

/**
 * Forwards one call's events to the buyer. With `hold`, what may be the last usage report or the end of the stream
 * waits for the outcome of the call, or for more of the answer: a sent report can't be taken back.
 */
export class AnswerEnd {
  private readonly _held: { chunk: SerializedHttpResponseChunk; payload?: Json; isReadable: boolean }[] = [];
  /** Whether the call streamed anything, forwarded or not. */
  isUsed = false;

  constructor(
    private readonly _requestId: string,
    private readonly _callbacks: ProviderStreamCallbacks,
    private readonly _format: RequestFormat,
    private readonly _hold: boolean,
    /** Everything forwarded so far by every call of the loop, the start's body first. Empty if no stream started. */
    readonly sent: Uint8Array[],
  ) {}

  private _send(chunk: SerializedHttpResponseChunk): void {
    this.sent.push(chunk.data);
    this._callbacks.onResponseChunk(chunk);
  }

  /** A call can answer without events after the stream began. The buyer then gets the events its JSON stands for, or a failure, which is returned as one so that it is not charged. */
  deliver(response: SerializedHttpResponse): SerializedHttpResponse {
    if (this.isUsed) return response;
    const json = parseObject(response.body);
    const isAnswer = json && response.statusCode < 400 && !isFailure(json) && (this._format !== 'openai-responses' || isFinal(json));
    const text = isAnswer ? answerEvents(stripInternalToolCalls(json, this._format), this._format) : failureEvent(this._format);
    // Blank lines first, in case the last event sent did not end in one that every reader sees.
    for (const event of `\n\n${text}`.split(/(?<=\n\n)/)) this.event(event);
    this.marker({ requestId: this._requestId, data: new Uint8Array(0), done: true });
    return isAnswer ? { ...response, body: encoder.encode(text) } : { ...response, statusCode: response.statusCode < 400 ? 502 : response.statusCode };
  }

  event(event: string): void {
    const chunk = { requestId: this._requestId, data: encoder.encode(event), done: false };
    if (!this._hold) return this._send(chunk);
    const data = fields(event, 'data').join('\n');
    const payload = payloadOf(event);
    // A Messages stop reason comes with the last usage report, before the end.
    const isLast = isEnd(payload, this._format) || (isObject(payload?.delta) && isReason(payload.delta.stop_reason));
    const reports = this._format === 'openai' && isObject(payload?.usage);
    const hasChoices = Array.isArray(payload?.choices) && payload.choices.length > 0;
    this._held.push({ chunk, payload, isReadable: Boolean(payload) || data === '' || data === '[DONE]' });
    // A choice that finishes is not the end: other choices may go on.
    const holds = hasChoices ? isLast && reports : isLast || reports || data === '[DONE]' || this._held.length > 1;
    if (!holds) this.release();
  }

  /** A chunk to send as it is. The end of the stream waits for the outcome of the call. */
  marker(chunk: SerializedHttpResponseChunk): void {
    if (this._hold && chunk.done) this._held.push({ chunk, isReadable: true });
    else this._send(chunk);
  }

  /** Send the event with the total in lines that end in LF, apart from what was sent before, so that every reader finds it. */
  private _sendTotal(event: string): void {
    const before = this.sent.filter((data) => data.length > 0).pop();
    const gap = before && before.at(-1) !== 10 ? '\n\n' : '';
    this._send({ requestId: this._requestId, data: encoder.encode(gap + inLf(event)), done: false });
  }

  /** Send what is held, with `total` in its last usage report, else in the end of a Responses answer, else in an event of its own, unless held data can't be read. */
  release(total?: Tokens, report?: Json): void {
    const held = this._held.splice(0);
    const adds = total && report && held.every(({ isReadable }) => isReadable);
    const lastOf = (holds: (payload?: Json) => unknown) => (adds ? held.filter(({ payload }) => holds(payload)).pop() : undefined);
    const last = lastOf(usageHolder) ?? lastOf((payload) => this._format === 'openai-responses' && isEnd(payload, this._format));
    if (adds && !last) this._sendTotal(usageEvent(total, this._format, report));
    for (const each of held) {
      if (total && each === last && each.payload) {
        const holder: Json = usageHolder(each.payload) ?? responseOf(each.payload);
        holder.usage = usageOf(total, this._format, holder.usage);
        // One data line takes the place of the event's data lines. Its other lines stay.
        const event = decoder.decode(each.chunk.data);
        const first = event.search(DATA_LINE);
        this._sendTotal(event.replace(DATA_LINE, (_line, eol: string, at: number) => (at === first ? `data: ${JSON.stringify(each.payload)}${eol}` : '')));
      } else this._send(each.chunk);
    }
  }
}
