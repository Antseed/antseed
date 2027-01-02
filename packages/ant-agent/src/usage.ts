import { boundedUsage, computeCostUsdc, estimatePromptTokensForChecks, estimateTokensFromBytesSampled, outputBudget, requestedMaxOutputTokens, tryParseJsonObject, usageForBilling, type Provider, type SerializedHttpResponse, type SerializedHttpResponseChunk } from '@antseed/node';
import { EVENT_END, isObject, read, rewrite, withoutBareCr, type Json, type Part, type ReadText } from './sse.js';
import { isAgentTool, stripInternalToolCalls, withOutputLimit, type ChatOutputLimitField, type RequestFormat } from './tools.js';

type Counts = Record<string, number>;

/**
 * Tokens of one or more model calls. `written` (cache writes) is a part of `fresh`, `reasoning` a part of `output`.
 * `writtenFor` splits `written` by how long the cache keeps it, in the fields of a Messages answer. `others` are the
 * counts nobody bills by, such as `prompt_tokens_details.audio_tokens`.
 */
interface Tokens { fresh: number; written: number; writtenFor: Counts; cached: number; output: number; reasoning: number; others: Counts }

const merge = (a: Counts, b: Counts, how: (one: number, other: number) => number): Counts => {
  const merged = { ...a };
  for (const [field, tokens] of Object.entries(b)) merged[field] = how(merged[field] ?? 0, tokens);
  return merged;
};
const sum = (a: number, b: number): number => a + b;

const plus = (a: Tokens, b: Tokens): Tokens => ({
  fresh: a.fresh + b.fresh, written: a.written + b.written, writtenFor: merge(a.writtenFor, b.writtenFor, sum), cached: a.cached + b.cached,
  output: a.output + b.output, reasoning: a.reasoning + b.reasoning, others: merge(a.others, b.others, sum),
});

/** `tokens` with no more cache writes than fresh input, no more reasoning than output, and no other detail above its whole. */
const withinWholes = (tokens: Tokens): Tokens => ({
  ...tokens,
  written: Math.min(tokens.written, tokens.fresh),
  reasoning: Math.min(tokens.reasoning, tokens.output),
  others: Object.fromEntries(Object.entries(tokens.others).map(([path, count]) => [path,
    /^(input|prompt)_tokens_details\./.test(path) ? Math.min(count, tokens.fresh + tokens.cached) : /^(output|completion)_tokens_details\./.test(path) ? Math.min(count, tokens.output) : count])),
});

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const count = (value: unknown): number => Math.max(0, Math.floor(Number(value)) || 0);

/** Where a payload reports usage: in itself, or in its `response` or its `message`. */
type UsagePlace = 'payload' | 'response' | 'message';

const placeOf = (payload: Json): UsagePlace | undefined =>
  (isObject(payload.usage) ? 'payload' : (['response', 'message'] as const).find((key) => isObject(payload[key]) && isObject(payload[key].usage)));

function usageIn(payload: Json): Json | undefined {
  const place = placeOf(payload);
  if (!place) return undefined;
  return (place === 'payload' ? payload : payload[place] as Json).usage as Json;
}

/** `payload` with `usage` where it reports it, or where its format does. */
function withUsage(payload: Json, usage: Json): Json {
  const place = placeOf(payload) ?? (isObject(payload.response) ? 'response' : 'payload');
  return place === 'payload' ? { ...payload, usage } : { ...payload, [place]: { ...(payload[place] as Json), usage } };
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
const saysFailure = ({ payload: { error, status }, type }: Part): boolean =>
  Boolean(error) || /^(error|response\.(failed|cancelled))$/.test(String(type)) || status === 'failed' || status === 'cancelled';

/** The events that end an answer in Messages and Responses. */
const isAnswerEnd = ({ type }: Part): boolean => type === 'message_stop' || type === 'response.completed' || type === 'response.incomplete';

const isFailedChoice = (choice: unknown): boolean => isObject(choice) && (Boolean(choice.error) || /^(error|failed|cancell?ed)$/.test(String(choice.finish_reason)));
const isFinishedChoice = (choice: unknown): boolean => isObject(choice) && typeof choice.finish_reason === 'string' && choice.finish_reason !== '';

/** Whether a call completed: an answer that reached its end, in an event that is closed, with no failure in it. Each of the `choiceCount` choices a chat request asks for has to, `[DONE]` alone is no end. */
function isComplete({ parts, isJson, isError }: ReadText, format: RequestFormat, choiceCount: number): boolean {
  if (isError || parts.some(saysFailure)) return false;
  if (format !== 'openai') {
    if (!isJson) return parts.some((part) => isAnswerEnd(part) && part.isClosed);
    return parts.every(({ payload: json }) => Array.isArray(format === 'anthropic' ? json.content : json.output) && !['in_progress', 'queued'].includes(String(json.status)));
  }
  const finished = new Map<unknown, boolean>();
  for (const { payload: { choices }, isClosed } of parts) {
    if (!Array.isArray(choices)) continue;
    if (choices.some(isFailedChoice)) return false;
    choices.forEach((choice: unknown, at) => {
      const index = isObject(choice) && choice.index !== undefined ? choice.index : at;
      finished.set(index, finished.get(index) || (isClosed && isFinishedChoice(choice)));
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

/** The fields of a usage object that `usageOf` writes itself, those of its details after a dot. */
const WRITTEN = /^((input|output|prompt|completion|total|cache_creation_input|cache_read_input|prompt_cache_hit|prompt_cache_miss)_tokens|cache_creation|estimated|(input|prompt)_tokens_details\.cached_tokens|(output|completion)_tokens_details\.(reasoning|thinking)_tokens)$/;

/** What `report` says besides the fields that `usageOf` writes, with the details that have anything left. */
function otherFields(report: Json): Json {
  const others: Json = {};
  for (const [field, value] of Object.entries(report)) {
    if (WRITTEN.test(field)) continue;
    const isDetails = field.endsWith('_details') && isObject(value);
    const kept = isDetails ? Object.fromEntries(Object.entries(value).filter(([name]) => !WRITTEN.test(`${field}.${name}`))) : value;
    if (!isDetails || Object.keys(kept as Json).length > 0) others[field] = kept;
  }
  return others;
}

/** The token counts in `otherFields`, those of the details under their name after a dot. */
function otherCounts(report: Json): Counts {
  const fields = Object.entries(otherFields(report)).flatMap(([field, value]) =>
    (field.endsWith('_details') && isObject(value) ? Object.entries(value).map(([name, tokens]) => [`${field}.${name}`, tokens] as const) : [[field, value] as const]));
  return Object.fromEntries(fields.filter((entry): entry is readonly [string, number] => entry[0].endsWith('_tokens') && typeof entry[1] === 'number').map(([path, tokens]) => [path, count(tokens)]));
}

/** `tokens` as the usage object of `format`. What else `reported` says stays. */
function usageOf({ fresh, written, writtenFor, cached, output, reasoning, others }: Tokens, format: RequestFormat, reported: Json = {}): Json {
  const kept = otherFields(reported) as Record<string, Json | undefined>;
  for (const [path, tokens] of Object.entries(others)) {
    const [field = '', name] = path.split('.');
    Object.assign(kept, { [field]: name === undefined ? tokens : { ...kept[field], [name]: tokens } });
  }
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
    // The billing reader takes cache hits from here too.
    ...('prompt_cache_hit_tokens' in reported ? { prompt_cache_hit_tokens: cached, prompt_cache_miss_tokens: fresh } : {}),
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

const NONE: Tokens = { fresh: 0, written: 0, writtenFor: {}, cached: 0, output: 0, reasoning: 0, others: {} };
const isNone = ({ fresh, cached, output }: Tokens): boolean => fresh + cached + output === 0;

/** What the seller can still collect for a request from what the buyer locked, in USDC base units, and the price it bills by. */
export interface Reserve { usdc: bigint; pricing: Provider['pricing']['defaults'] }

/** The output to expect of a tool round and of an answer, or the request's limit if that is less. Most requests ask for far more than they use: at their limit, two calls can cost more than a first reserve pays for. */
const TOOL_ROUND_OUTPUT_ESTIMATE = 1_024;
const ANSWER_OUTPUT_ESTIMATE = 4_096;
/** What a tool round leaves for the answer at least, or the request's limit if that is less. Less than the answer is expected to need, because most rounds write far less than they may, and a round can turn out to be the answer. */
const ANSWER_OUTPUT_MINIMUM = 1_024;
/** How much more input than its estimate a model call is expected to have at most: tokenizers differ. */
const INPUT_MARGIN = 1.1;
/** The lowest output limit that every format takes. */
const LOWEST_OUTPUT_LIMIT = 16;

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
  /** How much more input the latest tool round had than its request was estimated at: the next call reads all of it again. */
  private _unestimatedInput = 0;
  /** Whether the upstream only took a call of this request without an output limit of the agent's: the next ones get none either, because a refused call can't be repeated once the buyer has a part of the stream. */
  isLimitRefused = false;
  /** Whether the latest model call was to stay within what the buyer locked. */
  private _isLimited = false;
  private readonly _startedAt = Date.now();
  private readonly _outputLimit: number;
  /** The answers a chat request asks for. */
  readonly choiceCount: number;

  /** `request` is `_requestBody` parsed, as the buyer sent it. `_reserve` is undefined if nothing limits the cost, or if the agent adds no tools and so no model calls, `_signal` aborts when the buyer cancels the request, `chatLimitField` takes the output limit of a chat that has none. */
  constructor(readonly format: RequestFormat, private readonly _requestBody: Uint8Array, request: Json, private readonly _reserve?: Reserve, private readonly _signal?: AbortSignal, public chatLimitField: ChatOutputLimitField = 'max_completion_tokens') {
    this.choiceCount = Math.max(1, count(request.n));
    this._outputLimit = requestedMaxOutputTokens(_requestBody);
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
    let writtenFor: Counts = {};
    let others: Counts = {};
    for (const { payload } of answer.parts) {
      const report = usageIn(payload);
      if (!report) continue;
      const { completion_tokens_details: chat, output_tokens_details: other, cache_creation: split } = report;
      const details = isObject(chat) ? chat : isObject(other) ? other : {};
      written = Math.max(written, count(report.cache_creation_input_tokens));
      reasoning = Math.max(reasoning, count(details.reasoning_tokens ?? details.thinking_tokens));
      others = merge(others, otherCounts(report), Math.max);
      if (!isObject(split)) continue;
      writtenFor = merge(writtenFor, Object.fromEntries(Object.entries(split).filter(([field]) => field.endsWith('_tokens')).map(([field, tokens]) => [field, count(tokens)])), Math.max);
    }
    return {
      tokens: withinWholes({ fresh: usage.freshInputTokens, written, writtenFor, cached: usage.cachedInputTokens, output: usage.outputTokens, reasoning, others }),
      estimated,
      isComplete: statusCode < 400 && isComplete(answer, this.format, this.choiceCount),
      isFailed: answer.isError || answer.parts.some(saysFailure),
    };
  }

  private _bounded(tokens: Tokens): Tokens {
    const usage = { inputTokens: tokens.fresh + tokens.cached, freshInputTokens: tokens.fresh, cachedInputTokens: tokens.cached, outputTokens: tokens.output };
    const counted = boundedUsage(usage, this._requestBody.length, Date.now() - this._startedAt, this._outputLimit);
    if (counted === usage) return tokens;
    const { freshInputTokens: fresh, cachedInputTokens: cached, outputTokens: output } = counted;
    return withinWholes({ ...tokens, fresh, cached, output });
  }

  /**
   * No more than the buyer counts for a request it cancelled (`estimateCostFromPartialResponse`): its own prompt, without
   * what the agent added, and its output limit once, or what it had got if that is more. Only the end of an answer is
   * sent after a cancel, so `sent` is what the buyer had got until then.
   */
  private _boundedOnce(tokens: Tokens): Tokens {
    const bounded = this._bounded(tokens);
    const input = Math.min(bounded.fresh + bounded.cached, estimateTokensFromBytesSampled(this._requestBody));
    const cached = Math.min(bounded.cached, input);
    const fresh = Math.min(bounded.fresh, input - cached);
    const output = Math.min(bounded.output, Math.max(this._outputLimit, estimateTokensFromBytesSampled(Buffer.concat(this.sent))));
    return withinWholes({ ...bounded, fresh, cached, output });
  }

  /** No more than what the buyer locked pays for, if the answer was to stay within it: the upstream can count more than was estimated. What is too much is taken off the input first. */
  private _withinReserve(tokens: Tokens): Tokens {
    if (!this._reserve || !this._isLimited) return tokens;
    const { usdc, pricing } = this._reserve;
    if (computeCostUsdc(tokens.fresh, tokens.output, pricing, tokens.cached) <= usdc) return tokens;
    const { fresh, cached, output } = tokens;
    const kept = { fresh, cached, output };
    const prices = { fresh: pricing.inputUsdPerMillion, cached: pricing.cachedInputUsdPerMillion ?? pricing.inputUsdPerMillion, output: pricing.outputUsdPerMillion };
    let excess = fresh * prices.fresh + cached * prices.cached + output * prices.output - Number(usdc);
    for (const kind of ['fresh', 'cached', 'output'] as const) {
      if (excess <= 0 || prices[kind] <= 0) continue;
      const cut = Math.min(kept[kind], Math.ceil(excess / prices[kind]));
      kept[kind] -= cut;
      excess -= cut * prices[kind];
    }
    return withinWholes({ ...tokens, ...kept });
  }

  /** Count a tool round, if it completed. */
  add(response: SerializedHttpResponse, requestBody: Uint8Array): void {
    this.calls += 1;
    const { tokens, isComplete: counts } = this._read(response, requestBody);
    if (counts) this._sum = plus(this._sum, tokens);
    this._unestimatedInput = Math.max(0, tokens.fresh + tokens.cached - estimatePromptTokensForChecks(tryParseJsonObject(requestBody) ?? {}, requestBody));
  }

  private _inputOf(body: Json): number {
    return Math.ceil((this._unestimatedInput + estimatePromptTokensForChecks(body, encoder.encode(JSON.stringify(body)))) * INPUT_MARGIN);
  }

  /** Whether the buyer pays for another tool round and an answer after it, each as long as the request allows, and has locked enough for what both are expected to cost. `body` is the request of the round. */
  hasRoomForRound(body: Json): boolean {
    const { perCall, total } = outputBudget(this._outputLimit);
    return this._sum.output + 2 * perCall <= total && this.isCovered(body, 2);
  }

  /** Whether what the buyer locked covers the tool rounds so far and `calls` more, the last of them the answer. The first has the request `body`, each after it the output of the one before too. */
  isCovered(body: Json, calls: number): boolean {
    if (!this._reserve) return true;
    const { usdc, pricing } = this._reserve;
    const input = this._inputOf(body);
    const toolOutput = Math.min(this._outputLimit || TOOL_ROUND_OUTPUT_ESTIMATE, TOOL_ROUND_OUTPUT_ESTIMATE);
    const answerOutput = Math.min(this._outputLimit || ANSWER_OUTPUT_ESTIMATE, ANSWER_OUTPUT_ESTIMATE);
    let cost = computeCostUsdc(this._sum.fresh, this._sum.output, pricing, this._sum.cached);
    for (let call = 0; call < calls; call += 1) cost += computeCostUsdc(input + call * toolOutput, call === calls - 1 ? answerOutput : toolOutput, pricing);
    return cost <= usdc;
  }

  /**
   * `body` with an output limit that what the buyer locked pays for, after the tool rounds so far. A tool round
   * (`isRound`) leaves enough for an answer that reads all of it again. The request's own limit stays if it is lower, and
   * so does a request that is answered in one model call: it costs what it does without an agent. Undefined if nothing
   * is left for the call.
   */
  limited(body: Json, isRound: boolean): Json | undefined {
    this._isLimited = this._reserve !== undefined && (isRound || this.calls > 0);
    if (!this._reserve || !this._isLimited) return body;
    const { usdc, pricing: { inputUsdPerMillion: inputPrice, outputUsdPerMillion: outputPrice } } = this._reserve;
    const input = this._inputOf(body);
    // A dollar per million tokens is one base unit of USDC per token.
    const left = Number(usdc - computeCostUsdc(this._sum.fresh, this._sum.output, this._reserve.pricing, this._sum.cached)) - input * inputPrice;
    const answer = isRound ? input * inputPrice + Math.min(this._outputLimit || ANSWER_OUTPUT_MINIMUM, ANSWER_OUTPUT_MINIMUM) * outputPrice : 0;
    const price = outputPrice + (isRound ? inputPrice : 0);
    const affordable = left < answer ? 0 : price > 0 ? (left - answer) / price : Infinity;
    if (affordable >= outputBudget(this._outputLimit).perCall) return body;
    const perAnswer = Math.floor(affordable / this.choiceCount);
    if (perAnswer < LOWEST_OUTPUT_LIMIT) return undefined;
    return this.isLimitRefused ? body : withOutputLimit(body, this.format, perAnswer, this.chatLimitField);
  }

  /** The answer to a request that gets none. */
  failed(requestId: string): SerializedHttpResponse {
    const error = failure(this.format, 502);
    const body = encoder.encode(JSON.stringify(this.format === 'anthropic' ? { type: 'error', error } : { error }));
    return { requestId, statusCode: 502, headers: { 'content-type': 'application/json' }, body };
  }

  /**
   * What the answer has to report: every call if it completed and the buyer got `all` of it, its own call if only a
   * `part`, nothing if `none`. Undefined if what it says itself is right (not if it `isChanged`). `requestBody` is
   * the request of that call, with what the agent added. If the buyer cancelled the request, it is no more than the buyer
   * counts for that, and never more than what the buyer locked pays for.
   */
  total(answer: SerializedHttpResponse, requestBody: Uint8Array, isChanged = false, delivered: 'all' | 'part' | 'none' = 'all'): Tokens | undefined {
    if (answer.statusCode >= 400) return undefined;
    const own = this._read(answer, requestBody);
    const isWhole = delivered === 'all' && own.isComplete;
    const total = delivered === 'none' ? NONE : isWhole ? plus(this._sum, own.tokens) : own.tokens;
    const bounded = this.isCancelled ? this._boundedOnce(total) : this._bounded(total);
    // An error in place of the answer gets no usage.
    if (own.estimated && own.isFailed && this.sent.length === 0) return undefined;
    if (!this.isCancelled && this.calls === 0 && !isChanged && delivered === 'all' && (own.estimated || bounded === total)) {
      // As it is, both sides estimate an answer without usage from the buyer's own request, which has no limit of the agent's.
      const billed = own.estimated ? this._bounded(this._read(answer, this._requestBody).tokens) : bounded;
      const covered = this._withinReserve(billed);
      return covered === billed ? undefined : covered;
    }
    return this._withinReserve(bounded);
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
    if (isCut && response.statusCode < 400 && !(cleaned && saysAnything(cleaned))) return this.failed(response.requestId);
    const reported = this.total(response, requestBody, false, isCut ? 'part' : 'all');
    const total = reported && !isNone(reported) ? reported : undefined;
    if (cleaned) {
      const text = JSON.stringify(total ? withUsage(cleaned, usageOf(total, this.format, usageIn(cleaned))) : cleaned);
      return text === JSON.stringify(json) ? response : { ...response, body: encoder.encode(text) };
    }
    const { text, parts } = read(raw);
    if (!total) return text === raw || parts.length === 0 ? response : { ...response, body: encoder.encode(text) };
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
const isEnding = ({ parts, isJson, isDone, isError }: ReadText): boolean => isError || isDone || isJson
  || parts.some((part) => saysFailure(part) || isAnswerEnd(part) || part.type === 'message_delta' || (Array.isArray(part.payload.choices) && Boolean(usageIn(part.payload)) && !isAnswer(part.payload)));

/**
 * Sends the events of one model call to the buyer as they come. Only the call's usage and its end wait for the outcome:
 * if the loop goes on they are dropped, else the total goes into the usage. Usage that can't wait is sent as zero.
 * From the first call of an agent's tool on, nothing of that choice is sent, and of the model call once that is so for
 * every choice. Only chat has more than one. The loop runs the calls of the first choice only, so after one of them the
 * rest waits for the outcome too. Once the buyer cancelled the request, only its end is sent.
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
    for (const { payload: { choices } } of event.parts) {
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
    const isEmpty = kept !== event && !kept.isDone && kept.parts.every(({ payload }) => !usageIn(payload) && Array.isArray(payload.choices) && payload.choices.length === 0);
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
      : whole.parts.some(({ payload }) => callsIn(payload).flat().some(isAgentTool));
    if (this._isCut || !event) return;
    this._hasAnswer ||= event.parts.some(({ payload }) => isAnswer(payload));
    if (this._usage.isCancelled && !isEnding(event)) return;
    const isIdle = event.parts.every(({ type }) => type === 'ping');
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
      const lastWith = (has: (part: Part) => unknown): number => held.map(({ parts }) => parts.some(has)).lastIndexOf(true);
      let at = lastWith(({ payload }) => usageIn(payload));
      if (at < 0) at = lastWith((part) => part.type === 'message_delta' || (isObject(part.payload.response) && !saysFailure({ ...part, payload: part.payload.response as Json })));
      if (at < 0) {
        held.unshift(read(usageEvent(usageOf(total, format), format, read(decoder.decode(response.body)).parts[0]?.payload ?? {})));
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
