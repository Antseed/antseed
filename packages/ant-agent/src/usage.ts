import { boundedUsage, outputBudget, readStreamEvents, requestedMaxOutputTokens, usageForBilling, type SerializedHttpResponse, type SerializedHttpResponseChunk } from '@antseed/node';
import { stripInternalToolCalls, TOOL_PREFIX, type RequestFormat } from './tools.js';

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

/** An event, a whole stream or a JSON answer, read with the reader that buyer and seller bill by. In `text` no line ends in a bare CR: that reader does not know it. */
interface ReadText { text: string; payloads: Json[]; isJson: boolean; isDone: boolean; isError: boolean }

/** After a blank line, which ends an event for the billing reader, also one of only spaces. */
const EVENT_END = /(?<=\n[^\S\n]*\n)/;

const withoutBareCr = (text: string): string => text.replace(/\r(?!\n)/g, '\n');

function read(raw: string): ReadText {
  const text = withoutBareCr(raw);
  const events = [...readStreamEvents(text)];
  const json = events.every(({ data }) => data === '') ? parse(text) : undefined;
  return {
    text,
    payloads: json ? [json] : events.flatMap(({ values }) => values).filter(isObject),
    isJson: json !== undefined,
    // The reader leaves out an event that is nothing else.
    isDone: /^[^\S\r\n]*data:[^\S\r\n]*\[DONE\][^\S\r\n]*$/m.test(text),
    isError: events.some(({ names }) => names.includes('error')),
  };
}

/** `event` with its payloads changed, each on one line in place of its data lines. Everything else stays, blank lines and `[DONE]` included. */
function rewrite(event: ReadText, change: (payload: Json) => Json): ReadText {
  const payloads = event.payloads.map(change);
  if (payloads.every((payload, at) => payload === event.payloads[at])) return event;
  let rest = payloads.map((payload) => JSON.stringify(payload));
  if (event.isJson) return { ...event, payloads, text: rest[0]! };
  const parts = event.text.split(EVENT_END);
  if (parts.length > 1) return { ...event, payloads, text: parts.map((part) => rewrite(read(part), change).text).join('') };
  const text = event.text.split(/(?<=\n)/).map((line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:') || trimmed.slice(5).trim() === '[DONE]') return line;
    const written = rest.map((data) => `data: ${data}${/[\r\n]*$/.exec(line)![0]}`).join('');
    rest = [];
    return written;
  }).join('');
  return { ...event, payloads, text };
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

/** An event with zeros for the tokens it reports. Buyer and seller bill the largest report of a stream, so one that comes before the loop has ended must not count. */
const withoutCounts = (event: ReadText): ReadText => rewrite(event, (payload) => {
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

/** The events that end an answer in Messages and Responses. */
const isAnswerEnd = ({ type }: Json): boolean => type === 'message_stop' || type === 'response.completed' || type === 'response.incomplete';

const isFailedChoice = (choice: unknown): boolean => isObject(choice) && (Boolean(choice.error) || /^(error|failed|cancell?ed)$/.test(String(choice.finish_reason)));
const isFinishedChoice = (choice: unknown): boolean => isObject(choice) && typeof choice.finish_reason === 'string' && choice.finish_reason !== '';

/** Whether a call completed: an answer that reached its end, with no failure in it. Each of the `choiceCount` choices a chat request asks for has to, `[DONE]` alone is no end. */
function isComplete({ payloads, isJson, isError }: ReadText, format: RequestFormat, choiceCount: number): boolean {
  if (isError || payloads.some(saysFailure)) return false;
  if (format !== 'openai') {
    if (!isJson) return payloads.some(isAnswerEnd);
    return payloads.every((json) => Array.isArray(format === 'anthropic' ? json.content : json.output) && !['in_progress', 'queued'].includes(String(json.status)));
  }
  const finished = new Map<unknown, boolean>();
  for (const { choices } of payloads) {
    if (!Array.isArray(choices)) continue;
    if (choices.some(isFailedChoice)) return false;
    choices.forEach((choice: unknown, at) => {
      const index = isObject(choice) && choice.index !== undefined ? choice.index : at;
      finished.set(index, finished.get(index) || isFinishedChoice(choice));
    });
  }
  for (let index = 0; index < choiceCount; index += 1) if (!finished.get(index)) return false;
  return [...finished.values()].every(Boolean);
}

const objectsIn = (list: unknown): Json[] => (Array.isArray(list) ? list.filter(isObject) : []);

/** Whether a tool, a choice of one or a call is of the agent's own tools. */
export function isAgentTool(tool: unknown): boolean {
  const { name, function: fn } = (isObject(tool) ? tool : {}) as { name?: unknown; function?: { name?: unknown } | null };
  return String(fn?.name ?? name).startsWith(TOOL_PREFIX);
}

/** The tool calls in an answer or in one event of it, a list for each choice. */
function callsIn({ content_block, item, content, output, response, choices }: Json): Json[][] {
  const parts = [...objectsIn([content_block, item]), ...objectsIn(content), ...objectsIn(output), ...objectsIn(isObject(response) && response.output)];
  const messages = objectsIn(choices).flatMap(({ delta, message }) => objectsIn([delta, message]));
  return [parts.filter(({ type }) => type === 'tool_use' || type === 'function_call'), ...messages.map(({ tool_calls }) => objectsIn(tool_calls))];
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

/** An event that says a chat answer failed: nothing else makes one free once the buyer has text, because both sides estimate an answer without usage from its text. */
const CHAT_FAILURE = `\n\ndata: ${JSON.stringify({ error: { message: 'The answer could not be delivered.', type: 'server_error' } })}\n\n`;

const NONE: Tokens = { fresh: 0, written: 0, cached: 0, output: 0, reasoning: 0 };
const isNone = ({ fresh, cached, output }: Tokens): boolean => fresh + cached + output === 0;

/**
 * Token usage of a whole agent loop. Buyer and seller price a request from its answer alone, so the answer has to
 * report the sum of the calls that completed. Each is read with the function they bill by, which estimates a chat call
 * without usage. The sum is never more than the buyer counts for one request.
 */
export class LoopUsage {
  /** Tool rounds so far, also those that do not count. */
  calls = 0;
  /** What the buyer got of the stream so far. */
  readonly sent: Uint8Array[] = [];
  private _sum = NONE;
  private readonly _startedAt = Date.now();
  private readonly _outputLimit: number;
  /** The answers a chat request asks for. */
  private readonly _choiceCount: number;

  constructor(readonly format: RequestFormat, private readonly _requestBody: Uint8Array) {
    this._choiceCount = Math.max(1, count(parse(decoder.decode(_requestBody))?.n));
    this._outputLimit = requestedMaxOutputTokens(_requestBody);
  }

  /** What one call is billed as. `requestBody` is what a chat call without usage is estimated from. */
  private _read({ statusCode, body }: SerializedHttpResponse, requestBody: Uint8Array): { tokens: Tokens; estimated: boolean; isComplete: boolean } {
    const answer = read(decoder.decode(body));
    const { usage, estimated } = usageForBilling(requestBody, { statusCode, body: encoder.encode(answer.text) });
    const reports = answer.payloads.map(usageIn).filter(isObject);
    const most = (field: (report: Json) => unknown, limit: number): number => Math.min(limit, Math.max(0, ...reports.map((report) => count(field(report)))));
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
      isComplete: statusCode < 400 && isComplete(answer, this.format, this._choiceCount),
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

  /**
   * What the answer has to report: every call if it completed and the buyer got `all` of it, its own call if only a
   * `part`, nothing if `none`. Undefined if what it says itself is right (not if it `isChanged`).
   */
  total(answer: SerializedHttpResponse, isChanged = false, delivered: 'all' | 'part' | 'none' = 'all'): Tokens | undefined {
    if (answer.statusCode >= 400) return undefined;
    const own = this._read(answer, this._requestBody);
    const isWhole = delivered === 'all' && own.isComplete;
    const total = delivered === 'none' ? NONE : isWhole ? plus(this._sum, own.tokens) : own.tokens;
    const bounded = this._bounded(total);
    if (this.calls === 0 && !isChanged && delivered === 'all' && (own.estimated || bounded === total)) return undefined;
    // Without earlier text on the wire, buyer and seller estimate the same themselves.
    if (own.estimated && !own.isComplete && this.sent.length === 0) return undefined;
    return bounded;
  }

  /** Whether buyer and seller bill what was sent, with `events` after it. */
  isBilled(events: ReadText[]): boolean {
    const { usage } = usageForBilling(this._requestBody, { statusCode: 200, body: Buffer.concat([...this.sent, encoder.encode(events.map(({ text }) => text).join(''))]) });
    return usage.inputTokens + usage.outputTokens > 0;
  }

  /**
   * An answer that was not streamed, without calls of the agent's tools and with the total in it. If such a call is all
   * that a choice ends in, the model was not done: the buyer pays at most this call, for what else it says.
   */
  finish(response: SerializedHttpResponse): SerializedHttpResponse {
    const raw = decoder.decode(response.body);
    const json = parse(raw);
    const cleaned = json && withoutAgentCalls(json, this.format);
    const isCut = json !== undefined && callsIn(json).some((calls) => calls.length > 0 && calls.every(isAgentTool));
    const reported = this.total(response, false, !isCut ? 'all' : cleaned && saysAnything(cleaned) ? 'part' : 'none');
    const total = reported && (isCut || !isNone(reported)) ? reported : undefined;
    if (cleaned) {
      const text = JSON.stringify(total ? withUsage(cleaned, usageOf(total, this.format, usageIn(cleaned))) : cleaned);
      return text === JSON.stringify(json) ? response : { ...response, body: encoder.encode(text) };
    }
    const { text, payloads } = read(raw);
    if (!total) return text === raw || payloads.length === 0 ? response : { ...response, body: encoder.encode(text) };
    const sent: Uint8Array[] = [];
    const stream = new AnswerStream(this, ({ data }) => sent.push(data));
    stream.event(text);
    stream.finish(response);
    return { ...response, body: Buffer.concat(sent) };
  }
}

function withoutAgentCalls(json: Json, format: RequestFormat): Json {
  try {
    return stripInternalToolCalls(json, format);
  } catch {
    return json;
  }
}

/** Whether a part of an answer has anything for the buyer: a text, a call, more than its type or its role. */
function says(part: unknown): boolean {
  if (typeof part === 'string') return part !== '';
  return typeof part === 'object' && part !== null && Object.entries(part).some(([key, value]) => !/^(type|id|call_id|role|status|stop_reason|stop_sequence)$/.test(key) && says(value));
}

/** Whether a JSON answer has anything for the buyer. */
const saysAnything = ({ choices, content, output }: Json): boolean =>
  says([content, output]) || (Array.isArray(choices) && choices.some((choice) => isObject(choice) && says(choice.message)));

/** Whether an event brings the buyer a part of the answer itself. */
const isAnswer = ({ choices, delta, content_block, item, part }: Json): boolean =>
  (Array.isArray(choices) && choices.some((choice) => isObject(choice) && says(choice.delta))) || [delta, content_block, item, part].some(says);

/** Whether an event reports the usage of a call or ends it, and has nothing else for the buyer. */
const isEnding = ({ payloads, isJson, isDone, isError }: ReadText): boolean => isError || isDone || isJson
  || payloads.some((payload) => saysFailure(payload) || isAnswerEnd(payload) || payload.type === 'message_delta' || (Array.isArray(payload.choices) && Boolean(usageIn(payload)) && !isAnswer(payload)));

/**
 * Sends the events of one model call to the buyer as they come. Only the call's usage and its end wait for the outcome:
 * if the loop goes on they are dropped, else the total goes into the usage. Usage that can't wait is sent as zero.
 * From the first call of an agent's tool on, nothing of the model call is sent.
 */
export class AnswerStream {
  /** Whether the call streamed anything that can reach the buyer. */
  isUsed = false;
  private _isCut = false;
  private _held: ReadText[] = [];
  private _done?: SerializedHttpResponseChunk;
  private _isChanged = false;
  private _hasAnswer = false;

  constructor(private readonly _usage: LoopUsage, private readonly _send: (chunk: SerializedHttpResponseChunk) => void, private readonly _requestId = '') {}

  private _forward({ text }: ReadText): void {
    if (text !== '') this._send({ requestId: this._requestId, data: encoder.encode(text), done: false });
  }

  private _forwardUncounted(event: ReadText): void {
    const uncounted = withoutCounts(event);
    this._isChanged ||= uncounted !== event;
    this._forward(uncounted);
  }

  /** Take one event or more, whole ones. */
  event(text: string): void {
    this.isUsed = true;
    for (const part of withoutBareCr(text).split(EVENT_END)) this._take(read(part));
  }

  private _take(event: ReadText): void {
    this._isCut ||= event.payloads.some((payload) => callsIn(payload).flat().some(isAgentTool));
    if (this._isCut) return;
    this._hasAnswer ||= event.payloads.some(isAnswer);
    const isIdle = event.payloads.every(({ type }) => type === 'ping');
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
    if (this._isCut) return;
    if (chunk.done) this._done = chunk;
    else this._send(chunk);
  }

  /** End the buyer's stream with this call. If it was cut, the upstream's own end was not passed on either. */
  finish(response: SerializedHttpResponse): void {
    let held = this._held.splice(0);
    const total = this._usage.total(response, this._isChanged, !this._isCut ? 'all' : this._hasAnswer ? 'part' : 'none');
    if (total && isNone(total)) {
      held = held.map(withoutCounts);
      if (this._usage.isBilled(held)) held.unshift(read(CHAT_FAILURE));
    } else if (total) {
      const { format } = this._usage;
      const lastWith = (has: (payload: Json) => unknown): number => held.map(({ payloads }) => payloads.some(has)).lastIndexOf(true);
      let at = lastWith(usageIn);
      if (at < 0) at = lastWith(({ type, response: result }) => type === 'message_delta' || (isObject(result) && !saysFailure(result)));
      if (at < 0) {
        held.unshift(read(usageEvent(usageOf(total, format), format, read(decoder.decode(response.body)).payloads[0] ?? {})));
        at = 0;
      }
      held = held.map((event, index) => {
        if (index !== at) return withoutCounts(event);
        return rewrite(event, (payload) => withUsage(payload, usageOf(total, format, usageIn(payload))));
      });
    }
    // A failed call is not charged, whatever it reports.
    for (const event of held) this._forward(response.statusCode >= 400 ? withoutCounts(event) : event);
    if (this._done || this._isCut) this._send(this._done ?? { requestId: this._requestId, data: new Uint8Array(0), done: true });
  }
}
