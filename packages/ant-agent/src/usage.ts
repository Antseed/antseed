import { boundedUsage, chatOutputLimit, estimateTokensFromBytesSampled, outputBudget, readStreamEvents, tryParseJsonObject, usageForBilling, type SerializedHttpResponse, type SerializedHttpResponseChunk } from '@antseed/node';
import { isAgentTool, stripInternalToolCalls, type RequestFormat } from './tools.js';

type Json = Record<string, unknown>;

/** Tokens of one or more model calls. `written` (cache writes) is a part of `fresh`, `reasoning` a part of `output`. `writtenFor` splits `written` by how long the cache keeps it, in the fields of a Messages answer. */
interface Tokens { fresh: number; written: number; writtenFor: Record<string, number>; cached: number; output: number; reasoning: number }

const plus = (a: Tokens, b: Tokens): Tokens => {
  const writtenFor = { ...a.writtenFor };
  for (const [field, tokens] of Object.entries(b.writtenFor)) writtenFor[field] = (writtenFor[field] ?? 0) + tokens;
  return { fresh: a.fresh + b.fresh, written: a.written + b.written, writtenFor, cached: a.cached + b.cached, output: a.output + b.output, reasoning: a.reasoning + b.reasoning };
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const count = (value: unknown): number => Math.max(0, Math.floor(Number(value)) || 0);

// ─── Reading events ─────────────────────────────────────────────

/** An event, a whole stream or a JSON answer, read with the reader that buyer and seller bill by. In `text` no line ends in a bare CR: that reader does not know it. `types` and `closed` say for each payload its type, or the name of its event if it has none, and whether a blank line ends its event: a client never gets to see one without. */
interface ReadText { text: string; payloads: Json[]; types: unknown[]; closed: boolean[]; isJson: boolean; isDone: boolean; isError: boolean }

/** After a blank line, which ends an event for the billing reader, also one of only spaces. */
const EVENT_END = /(?<=\n[^\S\n]*\n)/;

const withoutBareCr = (text: string): string => text.replace(/\r(?!\n)/g, '\n');

export function read(raw: string): ReadText {
  const text = withoutBareCr(raw);
  const events = [...readStreamEvents(text)];
  const json = events.every(({ data }) => data === '') ? tryParseJsonObject(text) : null;
  const parts = json
    ? [{ payload: json, type: json.type, isClosed: true }]
    : events.flatMap(({ names, values, closed }) => values.filter(isObject).map((payload) => ({ payload, type: payload.type ?? names.at(-1), isClosed: closed })));
  return {
    text,
    payloads: parts.map(({ payload }) => payload),
    types: parts.map(({ type }) => type),
    closed: parts.map(({ isClosed }) => isClosed),
    isJson: json !== null,
    // The reader leaves out an event that is nothing else.
    isDone: /^[^\S\r\n]*data:[^\S\r\n]*\[DONE\][^\S\r\n]*$/m.test(text),
    isError: events.some(({ names }) => names.includes('error')),
  };
}

/** `event` with its payloads changed, each on one line in place of its data lines. Everything else stays, blank lines and `[DONE]` included. */
function rewrite(event: ReadText, change: (payload: Json) => Json): ReadText {
  const payloads = event.payloads.map(change);
  if (payloads.every((payload, at) => payload === event.payloads[at])) return event;
  if (event.isJson) return { ...event, payloads, text: JSON.stringify(payloads[0]) };
  const parts = event.text.split(EVENT_END);
  if (parts.length > 1) return { ...event, payloads, text: parts.map((part) => rewrite(read(part), change).text).join('') };
  let rest = payloads.map((payload) => JSON.stringify(payload));
  const text = event.text.split(/(?<=\n)/).map((line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:') || trimmed.slice(5).trim() === '[DONE]') return line;
    const lineEnd = line.replace(/[^\r\n]/g, '');
    const written = rest.map((data) => `data: ${data}${lineEnd}`).join('');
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

/** Whether a payload of `type` says that the call failed. */
const saysFailure = ({ error, status }: Json, type: unknown): boolean =>
  Boolean(error) || /^(error|response\.(failed|cancelled))$/.test(String(type)) || status === 'failed' || status === 'cancelled';

/** The events that end an answer in Messages and Responses. */
const isAnswerEnd = (type: unknown): boolean => type === 'message_stop' || type === 'response.completed' || type === 'response.incomplete';

const isFailedChoice = (choice: unknown): boolean => isObject(choice) && (Boolean(choice.error) || /^(error|failed|cancell?ed)$/.test(String(choice.finish_reason)));
const isFinishedChoice = (choice: unknown): boolean => isObject(choice) && typeof choice.finish_reason === 'string' && choice.finish_reason !== '';

/** Whether a call completed: an answer that reached its end, in an event that is closed, with no failure in it. Each of the `choiceCount` choices a chat request asks for has to, `[DONE]` alone is no end. */
function isComplete({ payloads, types, closed, isJson, isError }: ReadText, format: RequestFormat, choiceCount: number): boolean {
  if (isError || payloads.some((payload, at) => saysFailure(payload, types[at]))) return false;
  if (format !== 'openai') {
    if (!isJson) return types.some((type, at) => isAnswerEnd(type) && closed[at]);
    return payloads.every((json) => Array.isArray(format === 'anthropic' ? json.content : json.output) && !['in_progress', 'queued'].includes(String(json.status)));
  }
  const finished = new Map<unknown, boolean>();
  for (const [part, { choices }] of payloads.entries()) {
    if (!Array.isArray(choices)) continue;
    if (choices.some(isFailedChoice)) return false;
    choices.forEach((choice: unknown, at) => {
      const index = isObject(choice) && choice.index !== undefined ? choice.index : at;
      finished.set(index, finished.get(index) || (closed[part] === true && isFinishedChoice(choice)));
    });
  }
  for (let index = 0; index < choiceCount; index += 1) if (!finished.get(index)) return false;
  return [...finished.values()].every(Boolean);
}

const objectsIn = (list: unknown): Json[] => (Array.isArray(list) ? list.filter(isObject) : []);

/** The tool calls in an answer or in one event of it, a list for each choice. */
function callsIn({ content_block, item, content, output, response, choices }: Json): Json[][] {
  const parts = [...objectsIn([content_block, item]), ...objectsIn(content), ...objectsIn(output), ...objectsIn(isObject(response) && response.output)];
  const messages = objectsIn(choices).flatMap(({ delta, message }) => objectsIn([delta, message]));
  return [parts.filter(({ type }) => type === 'tool_use' || type === 'function_call'), ...messages.map(({ tool_calls }) => objectsIn(tool_calls))];
}

// ─── Writing usage ──────────────────────────────────────────────

/** `tokens` as the usage object of `format`. What else `reported` says stays. */
function usageOf({ fresh, written, writtenFor, cached, output, reasoning }: Tokens, format: RequestFormat, reported: Json = {}): Json {
  const kept = JSON.parse(JSON.stringify({ ...reported, estimated: undefined }, (key, value: unknown) => (/_tokens$|^cache_creation$/.test(key) ? undefined : value))) as Record<string, Json | undefined>;
  if (format === 'anthropic') {
    const split = Object.values(writtenFor);
    return {
      ...kept, input_tokens: fresh - written, cache_creation_input_tokens: written, cache_read_input_tokens: cached, output_tokens: output,
      // Left out if it says more than the whole, which the buyer's limit can have cut.
      ...(split.length > 0 && split.reduce((sum, tokens) => sum + tokens, 0) <= written ? { cache_creation: writtenFor } : {}),
      ...(reasoning > 0 ? { output_tokens_details: { ...kept.output_tokens_details, thinking_tokens: reasoning } } : {}),
    };
  }
  const [input, out] = format === 'openai' ? ['prompt_tokens', 'completion_tokens'] as const : ['input_tokens', 'output_tokens'] as const;
  return {
    ...kept, [input]: fresh + cached, [out]: output, total_tokens: fresh + cached + output,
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

/** What the buyer is told in place of an answer. Nothing the upstream says is in it. */
const failure = (format: RequestFormat, statusCode: number): { message: string; type: string } => ({
  message: 'The answer could not be delivered.',
  type: statusCode === 429 ? 'rate_limit_error' : format === 'anthropic' ? 'api_error' : 'server_error',
});

/** An event that says an answer failed. Nothing else makes a chat answer free once the buyer has text, because both sides estimate an answer without usage from its text. */
export function failureEvent(format: RequestFormat, statusCode = 502): string {
  const error = failure(format, statusCode);
  if (format === 'openai') return `\n\ndata: ${JSON.stringify({ error })}\n\n`;
  return `\n\nevent: error\ndata: ${JSON.stringify({ type: 'error', ...(format === 'anthropic' ? { error } : { code: error.type, message: error.message, param: null }) })}\n\n`;
}

const NONE: Tokens = { fresh: 0, written: 0, writtenFor: {}, cached: 0, output: 0, reasoning: 0 };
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
  readonly choiceCount: number;

  /** `request` is `_requestBody` parsed, as the buyer sent it. `_signal` aborts when the buyer cancels it. */
  constructor(readonly format: RequestFormat, private readonly _requestBody: Uint8Array, request = tryParseJsonObject(_requestBody), private readonly _signal?: AbortSignal) {
    this.choiceCount = Math.max(1, count(request?.n));
    // The limit the buyer bounds the answer by: that of a Responses request, read like one of chat, else that of chat or Messages.
    this._outputLimit = chatOutputLimit({ max_tokens: request?.max_output_tokens }) || chatOutputLimit(request);
  }

  get isCancelled(): boolean {
    return this._signal?.aborted === true;
  }

  /** What one call is billed as. `requestBody` is what a chat call without usage is estimated from. */
  private _read({ statusCode, body }: SerializedHttpResponse, requestBody: Uint8Array): { tokens: Tokens; estimated: boolean; isComplete: boolean; isFailed: boolean } {
    const answer = read(decoder.decode(body));
    const { usage, estimated } = usageForBilling(requestBody, { statusCode, body: encoder.encode(answer.text) });
    // The largest count that any report of the call has.
    let written = 0;
    let reasoning = 0;
    const writtenFor: Record<string, number> = {};
    for (const payload of answer.payloads) {
      const report = usageIn(payload);
      if (!report) continue;
      const { completion_tokens_details: chat, output_tokens_details: other, cache_creation: split } = report;
      const details = isObject(chat) ? chat : isObject(other) ? other : {};
      written = Math.max(written, count(report.cache_creation_input_tokens));
      reasoning = Math.max(reasoning, count(details.reasoning_tokens ?? details.thinking_tokens));
      if (!isObject(split)) continue;
      for (const [field, tokens] of Object.entries(split)) if (field.endsWith('_tokens')) writtenFor[field] = Math.max(writtenFor[field] ?? 0, count(tokens));
    }
    return {
      tokens: {
        fresh: usage.freshInputTokens,
        written: Math.min(written, usage.freshInputTokens),
        writtenFor,
        cached: usage.cachedInputTokens,
        output: usage.outputTokens,
        reasoning: Math.min(reasoning, usage.outputTokens),
      },
      estimated,
      isComplete: statusCode < 400 && isComplete(answer, this.format, this.choiceCount),
      isFailed: answer.isError || answer.payloads.some((payload, at) => saysFailure(payload, answer.types[at])),
    };
  }

  private _bounded(tokens: Tokens): Tokens {
    const usage = { inputTokens: tokens.fresh + tokens.cached, freshInputTokens: tokens.fresh, cachedInputTokens: tokens.cached, outputTokens: tokens.output };
    const counted = boundedUsage(usage, this._requestBody.length, Date.now() - this._startedAt, this._outputLimit);
    if (counted === usage) return tokens;
    const { freshInputTokens: fresh, cachedInputTokens: cached, outputTokens: output } = counted;
    return { ...tokens, fresh, written: Math.min(tokens.written, fresh), cached, output, reasoning: Math.min(tokens.reasoning, output) };
  }

  /** No more than the buyer counts for a request it cancelled: its own prompt, without what the agent added, and its output limit once. */
  private _boundedOnce(tokens: Tokens): Tokens {
    const bounded = this._bounded(tokens);
    const input = Math.min(bounded.fresh + bounded.cached, estimateTokensFromBytesSampled(this._requestBody));
    const cached = Math.min(bounded.cached, input);
    const fresh = Math.min(bounded.fresh, input - cached);
    const output = Math.min(bounded.output, this._outputLimit || Infinity);
    return { ...bounded, fresh, written: Math.min(bounded.written, fresh), cached, output, reasoning: Math.min(bounded.reasoning, output) };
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
   * `part`, nothing if `none`. Undefined if what it says itself is right (not if it `isChanged`). `requestBody` is
   * the request of that call, with what the agent added. If the buyer cancelled the request, only its own call counts.
   */
  total(answer: SerializedHttpResponse, requestBody: Uint8Array, isChanged = false, delivered: 'all' | 'part' | 'none' = 'all'): Tokens | undefined {
    if (answer.statusCode >= 400) return undefined;
    const own = this._read(answer, requestBody);
    const isWhole = delivered === 'all' && own.isComplete && !this.isCancelled;
    const total = delivered === 'none' ? NONE : isWhole ? plus(this._sum, own.tokens) : own.tokens;
    const bounded = this.isCancelled ? this._boundedOnce(total) : this._bounded(total);
    if (!this.isCancelled && this.calls === 0 && !isChanged && delivered === 'all' && (own.estimated || bounded === total)) return undefined;
    // An error in place of the answer gets no usage.
    if (own.estimated && own.isFailed && this.sent.length === 0) return undefined;
    return bounded;
  }

  /** Whether buyer and seller bill what was sent, with `events` after it. */
  isBilled(events: ReadText[]): boolean {
    const { usage } = usageForBilling(this._requestBody, { statusCode: 200, body: Buffer.concat([...this.sent, encoder.encode(events.map(({ text }) => text).join(''))]) });
    return usage.inputTokens + usage.outputTokens > 0;
  }

  /**
   * An answer that was not streamed, without calls of the agent's tools and with the total in it. If such a call is all
   * that a choice ends in, the model was not done: the buyer pays at most this call, for what else it says. If it says
   * nothing else the answer is an error, because both sides estimate a chat answer without usage.
   */
  finish(response: SerializedHttpResponse, requestBody: Uint8Array): SerializedHttpResponse {
    const raw = decoder.decode(response.body);
    const json = tryParseJsonObject(raw);
    const cleaned = json && withoutAgentCalls(json, this.format);
    const isCut = json !== null && callsIn(json).some((calls) => calls.length > 0 && calls.every(isAgentTool));
    if (isCut && response.statusCode < 400 && !(cleaned && saysAnything(cleaned))) {
      const error = failure(this.format, 502);
      const body = encoder.encode(JSON.stringify(this.format === 'anthropic' ? { type: 'error', error } : { error }));
      return { requestId: response.requestId, statusCode: 502, headers: { 'content-type': 'application/json' }, body };
    }
    const reported = this.total(response, requestBody, false, isCut ? 'part' : 'all');
    const total = reported && !isNone(reported) ? reported : undefined;
    if (cleaned) {
      const text = JSON.stringify(total ? withUsage(cleaned, usageOf(total, this.format, usageIn(cleaned))) : cleaned);
      return text === JSON.stringify(json) ? response : { ...response, body: encoder.encode(text) };
    }
    const { text, payloads } = read(raw);
    if (!total) return text === raw || payloads.length === 0 ? response : { ...response, body: encoder.encode(text) };
    const sent: Uint8Array[] = [];
    const stream = new AnswerStream(this, ({ data }) => sent.push(data));
    stream.event(text);
    stream.finish(response, requestBody);
    return { ...response, body: Buffer.concat(sent) };
  }
}

/** `json` without the calls of the agent's tools. One that is not shaped as its format says stays as it is. */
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
const isEnding = ({ payloads, types, isJson, isDone, isError }: ReadText): boolean => isError || isDone || isJson
  || payloads.some((payload, at) => saysFailure(payload, types[at]) || isAnswerEnd(types[at]) || types[at] === 'message_delta' || (Array.isArray(payload.choices) && Boolean(usageIn(payload)) && !isAnswer(payload)));

/**
 * Sends the events of one model call to the buyer as they come. Only the call's usage and its end wait for the outcome:
 * if the loop goes on they are dropped, else the total goes into the usage. Usage that can't wait is sent as zero.
 * From the first call of an agent's tool on, nothing of that choice is sent, and of the model call once that is so for
 * every choice. Only chat has more than one. The loop runs the calls of the first choice only, so after one of them the
 * rest waits for the outcome too.
 */
export class AnswerStream {
  /** Whether the call streamed anything that can reach the buyer. */
  isUsed = false;
  private _isCut = false;
  /** The chat choices that called a tool of the agent. */
  private readonly _cutChoices = new Set<unknown>();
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

  /** `event` without the choices that called a tool of the agent, which still end. Undefined if nothing is left of it. */
  private _withoutCutChoices(event: ReadText): ReadText | undefined {
    const indexOf = (choice: unknown, at: number): unknown => (isObject(choice) ? choice.index ?? at : at);
    for (const { choices } of event.payloads) {
      if (!Array.isArray(choices)) continue;
      choices.forEach((choice: unknown, at) => {
        if (callsIn({ choices: [choice] }).flat().some(isAgentTool)) this._cutChoices.add(indexOf(choice, at));
      });
    }
    if (this._cutChoices.size === 0) return event;
    const kept = rewrite(event, (payload) => {
      if (!Array.isArray(payload.choices) || !payload.choices.some((choice, at) => this._cutChoices.has(indexOf(choice, at)))) return payload;
      const choices = payload.choices.flatMap((choice: unknown, at) => {
        const index = indexOf(choice, at);
        if (!this._cutChoices.has(index)) return [choice];
        if (!isObject(choice) || !isFinishedChoice(choice)) return [];
        return [{ index, delta: {}, finish_reason: choice.finish_reason === 'tool_calls' ? 'stop' : choice.finish_reason }];
      });
      return { ...payload, choices };
    });
    const isEmpty = kept !== event && !kept.isDone && kept.payloads.every((payload) => !usageIn(payload) && Array.isArray(payload.choices) && payload.choices.length === 0);
    return isEmpty ? undefined : kept;
  }

  private _isEveryChoiceCut(): boolean {
    for (let index = 0; index < this._usage.choiceCount; index += 1) if (!this._cutChoices.has(index)) return false;
    return true;
  }

  private _take(whole: ReadText): void {
    const isChat = this._usage.format === 'openai';
    const event = isChat ? this._withoutCutChoices(whole) : whole;
    this._isCut ||= isChat
      ? this._isEveryChoiceCut()
      : whole.payloads.some((payload) => callsIn(payload).flat().some(isAgentTool));
    if (this._isCut || !event) return;
    this._hasAnswer ||= event.payloads.some(isAnswer);
    const isIdle = event.types.every((type) => type === 'ping');
    if (isEnding(event) || (isIdle && this._held.length > 0) || this._cutChoices.has(0)) {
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

  /** End the buyer's stream with this call, the answer to `requestBody`. If it was cut, the upstream's own end was not passed on either. */
  finish(response: SerializedHttpResponse, requestBody: Uint8Array): void {
    let held = this._held.splice(0);
    const isWhole = !this._isCut && this._cutChoices.size === 0;
    const total = this._usage.total(response, requestBody, this._isChanged, isWhole ? 'all' : this._hasAnswer ? 'part' : 'none');
    // Nothing of the answer is left, so the buyer has to be told: the end of the call is hidden too.
    const isLost = this._isCut && !this._hasAnswer;
    const { isCancelled } = this._usage;
    if (isLost || (total && isNone(total))) {
      held = held.map(withoutCounts);
      // A buyer who cancelled is not waiting for it, and for the seller it would be a failure of the upstream.
      if (!isCancelled && (isLost || this._usage.isBilled(held))) held.unshift(read(failureEvent(this._usage.format)));
    } else if (total) {
      const { format } = this._usage;
      const lastWith = (has: (payload: Json, type: unknown) => unknown): number => {
        for (let index = held.length - 1; index >= 0; index -= 1) if (held[index]?.payloads.some((payload, part) => has(payload, held[index]?.types[part]))) return index;
        return -1;
      };
      let at = lastWith(usageIn);
      if (at < 0) at = lastWith(({ response: result }, type) => type === 'message_delta' || (isObject(result) && !saysFailure(result, type)));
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
    if (this._done || this._isCut || response.statusCode >= 400) this._send(this._done ?? { requestId: this._requestId, data: new Uint8Array(0), done: true });
  }
}
