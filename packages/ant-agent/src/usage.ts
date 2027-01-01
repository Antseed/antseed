import { boundedUsage, outputBudget, requestedMaxOutputTokens, usageForBilling, type SerializedHttpResponse, type SerializedHttpResponseChunk } from '@antseed/node';
import type { RequestFormat } from './tools.js';

type Json = Record<string, unknown>;

/** Tokens of one or more model calls. `written` (cache writes) is a part of `fresh`, `reasoning` a part of `output`. */
interface Tokens { fresh: number; written: number; cached: number; output: number; reasoning: number }

const plus = (a: Tokens, b: Tokens): Tokens =>
  ({ fresh: a.fresh + b.fresh, written: a.written + b.written, cached: a.cached + b.cached, output: a.output + b.output, reasoning: a.reasoning + b.reasoning });

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const count = (value: unknown): number => Math.max(0, Math.floor(Number(value)) || 0);

function parse(text: string): Json | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

// ─── Reading events ─────────────────────────────────────────────

const DATA_LINE = /^[ \t]*data:([^\r\n]*)/gm;
const dataOf = (event: string): string[] => [...event.matchAll(DATA_LINE)].map(([, data]) => data!.trim());
const isNamedError = (event: string): boolean => /^[ \t]*event:[ \t]*error[ \t]*$/m.test(event);

/** The JSON in an event, as buyer and seller read it to bill: its data lines together, or else each. A text without data lines can be a whole JSON answer. */
function payloadsOf(event: string): Json[] {
  const data = dataOf(event);
  const whole = parse(data.length > 0 ? data.join('\n') : event);
  return whole ? [whole] : data.map(parse).filter(isObject);
}

/** `event` with its payloads changed. Everything else stays, line ends included. JSON over several data lines becomes one. */
function changePayloads(event: string, change: (payload: Json) => Json): string {
  const data = dataOf(event);
  const whole = data.length === 1 ? undefined : parse(data.length > 0 ? data.join('\n') : event);
  if (!whole) {
    return event.replace(DATA_LINE, (line, text: string) => {
      const payload = parse(text);
      const changed = payload && change(payload);
      return changed === payload ? line : `data: ${JSON.stringify(changed)}`;
    });
  }
  const changed = change(whole);
  if (changed === whole) return event;
  if (data.length === 0) return JSON.stringify(changed);
  let isFirst = true;
  return event.replace(/^[ \t]*data:[^\r\n]*(\r\n?|\n|$)/gm, (_line, end: string) => {
    const line = isFirst ? `data: ${JSON.stringify(changed)}${end}` : '';
    isFirst = false;
    return line;
  });
}

/** The part of a payload that reports usage: itself, its `response` or its `message`. */
const holderOf = (payload: Json): string | undefined =>
  (isObject(payload.usage) ? '' : ['response', 'message'].find((key) => isObject(payload[key]) && isObject((payload[key] as Json).usage)));

function usageIn(payload: Json): Json | undefined {
  const holder = holderOf(payload);
  if (holder === undefined) return undefined;
  return (holder ? payload[holder] as Json : payload).usage as Json;
}

/** `payload` with `usage` where it reports it, or where its format does. */
function withUsage(payload: Json, usage: Json): Json {
  const holder = holderOf(payload) ?? (isObject(payload.response) ? 'response' : '');
  return holder ? { ...payload, [holder]: { ...(payload[holder] as Json), usage } } : { ...payload, usage };
}

/** `event` with zeros for the tokens it reports. Buyer and seller bill the largest report of a stream, so one that comes before the loop has ended must not count. */
const withoutCounts = (event: string): string => changePayloads(event, (payload) => {
  const usage = usageIn(payload);
  let counts = false;
  const zeros = JSON.stringify(usage, (key, value: unknown) => {
    if (!key.endsWith('_tokens') || count(value) === 0) return value;
    counts = true;
    return 0;
  });
  return counts ? withUsage(payload, JSON.parse(zeros) as Json) : payload;
});

/** Whether a payload says that the call failed. */
const saysFailure = ({ type, error, status }: Json): boolean =>
  Boolean(error) || /^(error|response\.(failed|cancelled))$/.test(String(type)) || status === 'failed' || status === 'cancelled';

const isChatEnd = ({ choices }: Json): boolean => Array.isArray(choices) && choices.some((choice) => isObject(choice) && Boolean(choice.finish_reason));
/** The events that end an answer in Messages and Responses. */
const isAnswerEnd = ({ type }: Json): boolean => type === 'message_stop' || type === 'response.completed' || type === 'response.incomplete';

/** Whether a call completed: an answer that reached its end, with no failure in it. */
function isComplete(text: string): boolean {
  const json = parse(text);
  if (json) return !saysFailure(json) && Array.isArray(json.choices ?? json.output ?? json.content) && !['in_progress', 'queued'].includes(String(json.status));
  const events = text.split(/\n\n+/);
  return !events.some((event) => isNamedError(event) || payloadsOf(event).some(saysFailure))
    && events.some((event) => dataOf(event).includes('[DONE]') || payloadsOf(event).some((payload) => isChatEnd(payload) || isAnswerEnd(payload)));
}

// ─── Writing usage ──────────────────────────────────────────────

/** `tokens` as the usage object of `format`. What else `reported` says stays. */
function usageOf({ fresh, written, cached, output, reasoning }: Tokens, format: RequestFormat, reported: Json = {}): Json {
  const kept = JSON.parse(JSON.stringify({ ...reported, estimated: undefined }, (key, value: unknown) => (/_tokens$|^cache_creation$/.test(key) ? undefined : value))) as Record<string, Json | undefined>;
  if (format === 'anthropic') {
    return {
      ...kept, input_tokens: fresh - written, cache_creation_input_tokens: written, cache_read_input_tokens: cached, output_tokens: output,
      ...(reasoning > 0 ? { output_tokens_details: { ...kept.output_tokens_details, thinking_tokens: reasoning } } : {}),
    };
  }
  const [input, out] = format === 'openai' ? ['prompt_tokens', 'completion_tokens'] : ['input_tokens', 'output_tokens'];
  return {
    ...kept, [input!]: fresh + cached, [out!]: output, total_tokens: fresh + cached + output,
    [`${input}_details`]: { ...kept[`${input}_details`], cached_tokens: cached },
    ...(reasoning > 0 ? { [`${out}_details`]: { ...kept[`${out}_details`], reasoning_tokens: reasoning } } : {}),
  };
}

/** An event that only reports `usage`, for an answer that has none to put it in. It starts with a blank line: the answer can have stopped inside an event. */
function usageEvent(usage: Json, format: RequestFormat, { id, object, created, model }: Json): string {
  if (format === 'openai') return `\n\ndata: ${JSON.stringify({ id, object, created, model, choices: [], usage })}\n\n`;
  const [type, data] = format === 'anthropic'
    ? ['message_delta', { delta: { stop_reason: null, stop_sequence: null }, usage }]
    : ['response.in_progress', { response: { object: 'response', status: 'in_progress', output: [], usage } }];
  return `\n\nevent: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
}

/**
 * Token usage of a whole agent loop. Buyer and seller price a request from its answer alone, so the answer has to
 * report the sum of the calls that completed. Each is read with the function they bill by, which estimates a chat call
 * without usage. The sum is never more than the buyer counts for one request.
 */
export class LoopUsage {
  /** Tool rounds so far, also those that do not count. */
  calls = 0;
  private _sum: Tokens = { fresh: 0, written: 0, cached: 0, output: 0, reasoning: 0 };
  private readonly _startedAt = Date.now();
  private readonly _outputLimit: number;

  constructor(readonly format: RequestFormat, private readonly _requestBody: Uint8Array) {
    this._outputLimit = requestedMaxOutputTokens(_requestBody);
  }

  /** What one call is billed as. `requestBody` is what a chat call without usage is estimated from. */
  private _read({ statusCode, body }: SerializedHttpResponse, requestBody: Uint8Array): { tokens: Tokens; estimated: boolean; isComplete: boolean } {
    const text = decoder.decode(body).replace(/\r\n?/g, '\n');
    const { usage, estimated } = usageForBilling(requestBody, { statusCode, body: encoder.encode(text) });
    const reports = (parse(text) ? [text] : text.split(/\n\n+/)).flatMap(payloadsOf).map(usageIn).filter(isObject);
    const most = (read: (report: Json) => unknown, limit: number): number => Math.min(limit, Math.max(0, ...reports.map((report) => count(read(report)))));
    const details = (report: Json): Json => [report.completion_tokens_details, report.output_tokens_details].find(isObject) ?? {};
    return {
      tokens: {
        fresh: usage.freshInputTokens,
        written: most((report) => report.cache_creation_input_tokens, usage.freshInputTokens),
        cached: usage.cachedInputTokens,
        output: usage.outputTokens,
        reasoning: most((report) => details(report).reasoning_tokens ?? details(report).thinking_tokens, usage.outputTokens),
      },
      estimated,
      isComplete: statusCode < 400 && isComplete(text),
    };
  }

  private _bounded(tokens: Tokens): Tokens {
    const usage = { inputTokens: tokens.fresh + tokens.cached, freshInputTokens: tokens.fresh, cachedInputTokens: tokens.cached, outputTokens: tokens.output };
    const counted = boundedUsage(usage, this._requestBody.length, Date.now() - this._startedAt, this._outputLimit);
    if (counted === usage) return tokens;
    const { freshInputTokens: fresh, cachedInputTokens: cached, outputTokens: output } = counted;
    return { fresh, written: Math.min(tokens.written, fresh), cached, output, reasoning: Math.min(tokens.reasoning, output) };
  }

  /** Count a tool round, if it completed. */
  add(response: SerializedHttpResponse, requestBody: Uint8Array): void {
    this.calls += 1;
    const { tokens, isComplete: counts } = this._read(response, requestBody);
    if (counts) this._sum = plus(this._sum, tokens);
  }

  /** Whether the buyer pays for another tool round and an answer after it, each as long as the request allows. */
  hasRoomForRound(): boolean {
    const { perCall, total } = outputBudget(this._outputLimit);
    return this._sum.output + 2 * perCall <= total;
  }

  /** What the answer has to report: every call, or only its own if it did not complete. Undefined if what it says itself is right (not if it `isChanged`). */
  total(answer: SerializedHttpResponse, isChanged: boolean): Tokens | undefined {
    if (answer.statusCode >= 400) return undefined;
    const own = this._read(answer, this._requestBody);
    const total = own.isComplete ? plus(this._sum, own.tokens) : own.tokens;
    const bounded = this._bounded(total);
    if (own.estimated && !own.isComplete) return undefined;
    if (this.calls === 0 && !isChanged && (own.estimated || bounded === total)) return undefined;
    return bounded.fresh + bounded.cached + bounded.output > 0 ? bounded : undefined;
  }

  /** An answer that was not streamed, with the total in it. `cleaned` is its JSON without the calls of the agent's tools. */
  finish(response: SerializedHttpResponse, cleaned?: Json): SerializedHttpResponse {
    const total = this.total(response, false);
    const json = cleaned ?? parse(decoder.decode(response.body));
    if (json) {
      if (!total && !cleaned) return response;
      return { ...response, body: encoder.encode(JSON.stringify(total ? withUsage(json, usageOf(total, this.format, usageIn(json))) : json)) };
    }
    if (!total) return response;
    const sent: Uint8Array[] = [];
    const stream = new AnswerStream(this, ({ data }) => sent.push(data));
    for (const event of decoder.decode(response.body).split(/(?<=\r\n\r\n|\n\n|\r\r)/)) stream.event(event);
    stream.finish(response);
    return { ...response, body: Buffer.concat(sent) };
  }
}

/** Whether a chat chunk writes something, so that it can't wait. */
const writes = ({ choices }: Json): boolean => Array.isArray(choices) && choices.some((choice) =>
  isObject(choice) && isObject(choice.delta) && Object.entries(choice.delta).some(([key, value]) => key !== 'role' && value !== null && value !== '' && !(Array.isArray(value) && value.length === 0)));

/** Whether an event reports the usage of a call or ends it, and has nothing else for the buyer. */
function isEnding(event: string): boolean {
  const data = dataOf(event);
  const payloads = payloadsOf(event);
  if (data.length === 0) return payloads.length > 0;
  return isNamedError(event) || data.includes('[DONE]') || payloads.some((payload) => saysFailure(payload) || isAnswerEnd(payload) || payload.type === 'message_delta' || (Array.isArray(payload.choices) && Boolean(usageIn(payload)) && !writes(payload)));
}

/**
 * Sends the events of one model call to the buyer as they come. Only the call's usage and its end wait for the outcome:
 * if the loop goes on they are dropped, else the total goes into the usage. Usage that can't wait is sent as zero.
 */
export class AnswerStream {
  /** Whether the call streamed anything that can reach the buyer. */
  isUsed = false;
  private _held: string[] = [];
  private _done?: SerializedHttpResponseChunk;
  private _isChanged = false;

  constructor(private readonly _usage: LoopUsage, private readonly _send: (chunk: SerializedHttpResponseChunk) => void, private readonly _requestId = '') {}

  private _forward(event: string): void {
    if (event !== '') this._send({ requestId: this._requestId, data: encoder.encode(event), done: false });
  }

  private _forwardUncounted(event: string): void {
    const uncounted = withoutCounts(event);
    this._isChanged ||= uncounted !== event;
    this._forward(uncounted);
  }

  event(event: string): void {
    this.isUsed = true;
    const isIdle = payloadsOf(event).every(({ type }) => type === 'ping');
    if (isEnding(event) || (isIdle && this._held.length > 0)) {
      this._held.push(event);
      return;
    }
    // More of the answer follows, so what was held did not end it.
    for (const held of this._held.splice(0)) this._forwardUncounted(held);
    this._forwardUncounted(event);
  }

  /** A chunk without events: a keep-alive, or the end of the stream. */
  marker(chunk: SerializedHttpResponseChunk): void {
    this.isUsed = true;
    if (chunk.done) this._done = chunk;
    else this._send(chunk);
  }

  /** End the buyer's stream with this call. `closes` also if the upstream's own end was not passed on. */
  finish(response: SerializedHttpResponse, closes = false): void {
    const held = this._held.splice(0);
    const total = this._usage.total(response, this._isChanged);
    if (total) {
      const { format } = this._usage;
      const lastWith = (has: (payload: Json) => unknown): number => held.map((event) => payloadsOf(event).some(has)).lastIndexOf(true);
      let at = lastWith(usageIn);
      if (at < 0) at = lastWith(({ type, response: result }) => type === 'message_delta' || (isObject(result) && !saysFailure(result)));
      if (at < 0) {
        const last = payloadsOf(decoder.decode(response.body).split(/\r\n\r\n|\n\n|\r\r/).find((event) => payloadsOf(event).length > 0) ?? '')[0];
        held.unshift(usageEvent(usageOf(total, format), format, last ?? {}));
        at = 0;
      }
      held.forEach((event, index) => {
        held[index] = index === at ? changePayloads(event, (payload) => withUsage(payload, usageOf(total, format, usageIn(payload)))) : withoutCounts(event);
      });
    }
    // A failed call is not charged, whatever it reports.
    for (const event of held) this._forward(response.statusCode >= 400 ? withoutCounts(event) : event);
    if (this._done || closes) this._send(this._done ?? { requestId: this._requestId, data: new Uint8Array(0), done: true });
  }
}
