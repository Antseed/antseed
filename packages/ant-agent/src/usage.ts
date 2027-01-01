import { extractReportedUsage, extractUsage, extractUsageBeforeDetailsSubset, reasoningUsageFields, saysItFailed, type ReasoningUsageProtocol, type TokenUsage } from '@antseed/api-adapter';
import { boundedUsage, outputBudget, requestedMaxOutputTokens, usageForBilling, type ProviderStreamCallbacks, type SerializedHttpResponse, type SerializedHttpResponseChunk } from '@antseed/node';
import { answerEvents, ChoiceReader, createSseEventBuffer, DATA_LINES, eventsOf, eventText, failureEvent, isEventStream, isFailureType, isFragment, isItem, parseObject, readEvent, resultOf, withLineFeeds, withPayload, type Item as Json, type ReadText, type SseEvent } from './sse-parser.js';
import { isInternal, stripInternalToolCalls, type RequestFormat } from './tools.js';
import { readAnswer } from './visibility.js';

/** Tokens the way a request is priced: fresh input, cached input and output, counted apart. `written` is the part of `fresh` written to a cache, `reasoning` the part of `output` spent on it: NaN if a call did not say. */
interface Tokens { fresh: number; written: number; cached: number; output: number; reasoning: number }

const PROTOCOLS: Record<RequestFormat, ReasoningUsageProtocol> = { anthropic: 'anthropic-messages', openai: 'openai-chat-completions', 'openai-responses': 'openai-responses' };

/** How each format writes the tokens it is priced by. `kept` is what else its usage said. */
const WRITTEN: Record<RequestFormat, (tokens: Tokens, kept: Record<string, Json | undefined>) => Json> = {
  anthropic: ({ fresh, written, cached, output }) => ({ input_tokens: fresh - written, cache_creation_input_tokens: written, cache_read_input_tokens: cached, output_tokens: output }),
  openai: ({ fresh, cached, output }, kept) => ({ prompt_tokens: fresh + cached, completion_tokens: output, total_tokens: fresh + cached + output, prompt_tokens_details: { ...kept.prompt_tokens_details, cached_tokens: cached } }),
  'openai-responses': ({ fresh, cached, output }, kept) => ({ input_tokens: fresh + cached, output_tokens: output, total_tokens: fresh + cached + output, input_tokens_details: { ...kept.input_tokens_details, cached_tokens: cached } }),
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** `event` with every payload changed by `change`, or as it is if that changes none. Data lines that don't form one payload are read one by one, as buyer and seller read them to bill. */
function changePayloads(event: string, change: (payload: Json) => Json): ReadText {
  const read = readEvent(event);
  if (read.payload) {
    const payload = change(read.payload);
    return payload === read.payload ? { text: event, read } : { text: withPayload(event, payload), read: { ...read, payload, payloads: [payload] } };
  }
  const text = event.replace(DATA_LINES, (line, data: string) => {
    const each = parseObject(data);
    const changed = each && change(each);
    return changed === each ? line : `data: ${JSON.stringify(changed)}`;
  });
  return { text, read: text === event ? read : readEvent(text) };
}

/** A payload of Responses that repeats the request, with the buyer's own `instructions` and without the agent's tools. Any other stays as it is. */
function withBuyerRequest(payload: Json, instructions: unknown): Json {
  const response = resultOf(payload);
  const tools = Array.isArray(response.tools) ? response.tools.filter((tool) => !(isItem(tool) && isInternal(tool))) : undefined;
  const repeatsTools = tools !== undefined && tools.length < (response.tools as unknown[]).length;
  const repeatsPrompt = Boolean(response.instructions) && response.instructions !== instructions;
  if (!repeatsTools && !repeatsPrompt) return payload;
  const cleaned = { ...response, ...(repeatsTools ? { tools } : {}), ...(repeatsPrompt ? { instructions: instructions ?? null } : {}) };
  return response === payload ? cleaned : { ...payload, response: cleaned };
}

/** An event of a Responses stream without the agent's part of the request. */
export const withoutAgentRequest = (event: string, instructions: unknown): string => changePayloads(event, (payload) => withBuyerRequest(payload, instructions)).text;

/** A whole answer, in JSON or events, without the agent's part of the request. Only Responses repeats it. */
export function answerWithoutAgentRequest(response: SerializedHttpResponse, format: RequestFormat, instructions: unknown): SerializedHttpResponse {
  if (format !== 'openai-responses') return response;
  const json = parseObject(response.body);
  if (json) {
    const own = withBuyerRequest(json, instructions);
    return own === json ? response : { ...response, body: encoder.encode(JSON.stringify(own)) };
  }
  const buffer = createSseEventBuffer();
  const events = [...buffer.push(response.body), ...buffer.flush()];
  const own = events.map((event) => withoutAgentRequest(event, instructions));
  return own.every((event, index) => event === events[index]) ? response : { ...response, body: encoder.encode(own.join('')) };
}

/** Whether an SSE event opens an answer, by its own name or type: its text can quote either. */
export function isStart({ names, payloads }: SseEvent): boolean {
  const isOpening = (type: unknown): boolean => type === 'message_start' || type === 'response.created';
  return isOpening(names.at(-1)) || (payloads.length > 0 && payloads.every(({ type }) => isOpening(type)));
}

/** Whether a part of a chat answer has a value at any depth, other than its role, its type or its place. */
const hasValue = (part: object): boolean => Object.entries(part)
  .some(([name, value]: [string, unknown]) => !/^(role|type|index)$/.test(name) && (typeof value === 'object' && value !== null ? hasValue(value) : value !== undefined && value !== null && value !== ''));

/** Whether a chat choice says anything: a reason why it ended, an error, or more than its role. */
const isAnswered = (choice: unknown): boolean => isItem(choice) && (isReason(choice.finish_reason) || isItem(choice.error) || Boolean(choice.text)
  || [choice.message, choice.delta].some((part) => isItem(part) && hasValue(part)));

/** Whether an event that was sent is more than the opening of an answer, so that no other answer can follow it. */
export function hasContent(event: string): boolean {
  const { data, payload } = readEvent(event);
  if (data.every((line) => line === '')) return false;
  if (!payload || payload.error) return true;
  // A chat stream opens with a chunk that has only a role.
  if (Array.isArray(payload.choices)) return payload.choices.some(isAnswered);
  return !/^(ping|message_start|response\.(created|queued|in_progress))$/.test(String(payload.type));
}

/** Whether a chat choice reports an error or finishes with one, which some upstreams send in place of an error of the whole answer. */
const hasFailedChoice = (payload: Json | undefined): boolean => Array.isArray(payload?.choices) && payload.choices.some((choice) => isItem(choice) && (choice.finish_reason === 'error' || isItem(choice.error)));

/** Whether a stream event's payload reports a failure. */
const isFailure = (payload: Json | undefined): boolean => Boolean(payload?.error) || isFailureType(payload?.type) || hasFailedChoice(payload);

/** Whether a stream event reports a failure, by its name or in a payload. */
export const isFailedEvent = ({ names, payloads }: SseEvent): boolean => names.some(isFailureType) || payloads.some(isFailure);

/** Whether a Responses result is final. One that names no status counts as final. */
const isFinal = (result: Json): boolean => /^(completed|incomplete)$/.test(String(result.status ?? 'completed'));

const isReason = (reason: unknown): boolean => typeof reason === 'string' && reason !== '';

/** Whether an event's payload says that the answer reached its end. */
function isEnd(payload: Json | undefined, format: RequestFormat): boolean {
  if (format === 'anthropic') return payload?.type === 'message_stop';
  if (format === 'openai-responses') return (payload?.type === 'response.completed' || payload?.type === 'response.incomplete') && isFinal(resultOf(payload));
  return Array.isArray(payload?.choices) && payload.choices.some((choice) => isItem(choice) && isReason(choice.finish_reason));
}

/** The part of a payload that reports usage: the payload itself, its `response` or its `message`. */
const usageHolder = (payload: Json | undefined): (Json & { usage: Json }) | undefined =>
  [payload, payload?.response, payload?.message].filter(isItem).find((part): part is Json & { usage: Json } => isItem(part.usage));

/** `payload` with another usage in the part that reports it, or that would. */
function withUsage(payload: Json, usage: Json): Json {
  const holder = usageHolder(payload) ?? resultOf(payload);
  if (holder === payload) return { ...payload, usage };
  return { ...payload, [holder === payload.response ? 'response' : 'message']: { ...holder, usage } };
}

/** `usage` with zeros for its token counts, at any depth. Undefined if it has none. */
function withoutTokens(usage: Json): Json | undefined {
  let hasTokens = false;
  const zeros = JSON.parse(JSON.stringify(usage, (key, value: unknown) => {
    if (!/_tokens$/.test(key) || isItem(value) || !value) return value;
    hasTokens = true;
    return 0;
  })) as Json;
  return hasTokens ? zeros : undefined;
}

/** `payload` with zeros for its token counts, also those that only an older reader counts. */
function asZeros(payload: Json): Json {
  const usage = usageHolder(payload)?.usage;
  const zeros = usage && withoutTokens(usage);
  return zeros ? withUsage(payload, zeros) : payload;
}

/** The cache writes a usage report itemises. Messages reports them, billed as fresh input. */
const writtenIn = (usage: Json | undefined, fresh: number): number => Math.min(fresh, Math.max(0, Number.parseInt(String(usage?.cache_creation_input_tokens), 10) || 0));

/** The reasoning a usage report itemises, or NaN. */
const reasoningIn = (usage: Json, format: RequestFormat): number => extractReportedUsage({ usage }, PROTOCOLS[format]).reasoningTokens ?? NaN;

/** Whether a payload reports tokens, not just the upstream's own estimate of them. */
export function reportsTokens(payload: Json | undefined): boolean {
  const usage = usageHolder(payload)?.usage;
  if (!usage || usage.estimated === true) return false;
  const { inputTokens, outputTokens } = extractUsage({ usage });
  return inputTokens > 0 || outputTokens > 0;
}

/** Whether a payload is some of a chat answer: a choice that says anything, or how many tokens it cost. */
const isChatAnswer = (payload: Json): boolean => reportsTokens(payload) || (Array.isArray(payload.choices) && payload.choices.some(isAnswered));

/** Whether a JSON answer says that the call failed. */
const saysFailure = (json: Json, format: RequestFormat): boolean => isFailureType(json.type) || saysItFailed(json, PROTOCOLS[format]) || hasFailedChoice(json) || (format === 'openai-responses' && !isFinal(json));

/** Whether an entry of a Messages answer is a block that events can bring to the buyer: it has a type, and a text or thinking block has its text. */
const isBlock = (block: unknown): boolean => isItem(block) && typeof block.type === 'string' && block.type !== '' && ((block.type !== 'text' && block.type !== 'thinking') || typeof block[block.type] === 'string');

/** Whether the content of a Messages answer is a text or a list of blocks, which can be empty. Between blocks, `null` says nothing. */
const isContent = (content: unknown): boolean => typeof content === 'string'
  || (Array.isArray(content) && (content.length === 0 || content.some(isBlock)) && content.every((block) => block === null || isBlock(block)));

/** Whether a JSON body is the result of a call that did not fail: it has the content its format answers in, or outside of Messages reports tokens. */
const isResult = (json: Json, format: RequestFormat): boolean => !saysFailure(json, format)
  && (format === 'openai' ? isChatAnswer(json) : format === 'anthropic' ? isContent(json.content) : reportsTokens(json) || Array.isArray(json.output));

/** Whether each of the `requested` choices of a chat stream finished. Not if the stream has another choice than those, or if it is unclear which one did: two entries of a chunk share an index, or a choice goes on or ends in another way after its end. */
function allFinished(payloads: Json[], requested: number): boolean {
  const reader = new ChoiceReader(requested);
  const reasons = new Map<unknown, unknown>();
  for (const payload of payloads) {
    const choices = reader.read(payload);
    const keys = new Set(choices.map((choice) => reader.keyOf(choice)));
    if (keys.size < choices.length) return false;
    for (const choice of choices) {
      const key = reader.keyOf(choice);
      if (typeof key !== 'number' || key >= requested) return false;
      const reason = reasons.get(key);
      const isEnding = isReason(choice.finish_reason);
      if (reason !== undefined && (isAnswered({ ...choice, finish_reason: null }) || (isEnding && choice.finish_reason !== reason))) return false;
      if (isEnding) reasons.set(key, choice.finish_reason);
    }
  }
  return !reader.isUnclear && reasons.size === requested;
}

/** The payloads of a call that completed: it says no failure, and a stream has an end signal and no data after its last blank line. */
function completedCall(statusCode: number, text: string, format: RequestFormat, requestedChoices: number): Json[] | undefined {
  const json = parseObject(text);
  if (statusCode >= 400) return undefined;
  if (json) return isResult(json, format) ? [json] : undefined;
  const events = eventsOf(text);
  // A failure also counts in a single line, as the shared usage reader reads it.
  if (events.some(isFailedEvent)) return undefined;
  const payloads = events.map(({ payload }) => payload).filter(isItem);
  const isDone = format === 'openai' && events.some(({ data, payload }) => data.includes('[DONE]') && (payload || data.every((line) => line === '[DONE]')));
  if (format === 'openai' && !events.some((event) => event.payloads.some(isChatAnswer))) return undefined;
  const ended = isDone || (format === 'openai' ? allFinished(payloads, requestedChoices) : payloads.some((payload) => isEnd(payload, format)));
  return ended && payloads.length > 0 && events.at(-1)!.data.length === 0 ? payloads : undefined;
}

/** A usage report with the tokens it is billed as. */
interface Report { usage: Json; counts: TokenUsage }

/** The usage reports in a call's payloads, without the upstream's estimates. */
const reportsIn = (payloads: Json[]): Report[] => payloads.map((payload) => usageHolder(payload)?.usage).filter(isItem)
  .filter((usage) => usage.estimated !== true).map((usage) => ({ usage, counts: extractUsage({ usage }) }));

/** The parts that a call's reports itemise of its billed counts, each from the latest report with that count. */
function partsOf(billed: TokenUsage, reports: Report[], format: RequestFormat): Pick<Tokens, 'written' | 'reasoning'> {
  const input = reports.filter(({ counts }) => counts.inputTokens === billed.inputTokens).at(-1);
  const reasoning = reports.filter(({ counts }) => counts.outputTokens === billed.outputTokens)
    .map(({ usage }) => reasoningIn(usage, format)).filter((count) => !Number.isNaN(count)).at(-1);
  return { written: writtenIn(input?.usage, billed.freshInputTokens), reasoning: reasoning ?? NaN };
}

/** `total` as the format's own usage. What else `reported` said stays, except token counts at any depth, which cover one call only. */
function usageOf(tokens: Tokens, format: RequestFormat, reported?: unknown): Json {
  const kept = JSON.parse(JSON.stringify({ ...(reported as Json | undefined), estimated: undefined }, (key, value: unknown) => (/_tokens$|^cache_creation$/.test(key) ? undefined : value))) as Record<string, Json | undefined>;
  const reasoningTokens = Number.isNaN(tokens.reasoning) ? undefined : tokens.reasoning;
  const itemised = Object.entries(reasoningUsageFields({ reasoningTokens }, PROTOCOLS[format]));
  return { ...kept, ...Object.fromEntries(itemised.map(([details, count]) => [details, { ...kept[details], ...(count as Json) }])), ...WRITTEN[format](tokens, kept) };
}

/**
 * Token usage of a whole agent loop. A request is priced from its answer alone, so the answer reports the sum of
 * the calls that completed, each read with the function buyer and seller bill by. That function also counts a chat call
 * that reported nothing: by an upstream's own estimate, or by one made of a request and the call's text. A tool round is
 * estimated from the request the upstream got, the answer from the buyer's, like that of a seller without an agent.
 * If the answer did not complete, or if the loop hides all of it, there is no sum and its bytes stay as the upstream sent them.
 * No report is more than the buyer counts for one request, not even one that is sent before the sum: the buyer takes the
 * largest, and what it does not count would leave the seller unpaid and the next requests refused. For the same reason
 * a report that is sent while its call goes on says zeros, which a buyer takes for none: the call can still fail, and the
 * last call can end without any tokens. If the answer breaks off, what its own call costs comes at the end, as an estimate.
 */
export class LoopUsage {
  private _sum: Tokens = { fresh: 0, written: 0, cached: 0, output: 0, reasoning: 0 };
  /** Whether a report was sent with other tokens than its call's, or as an estimate, so that the last one has to say what the request costs. */
  private _needsSum = false;
  calls = 0;
  /** The number that the next event of a Responses stream needs at least. */
  private _nextNumber = 0;
  /** The buyer's clock starts earlier and stops later, so its bound is never the lower one. */
  private readonly _startedAt = Date.now();

  private readonly _outputLimit: number;

  /** `_requestedChoices` is how many answers a chat request asks for. */
  constructor(private readonly _format: RequestFormat, private readonly _buyerRequestBody: Uint8Array, private readonly _requestedChoices = 1) {
    this._outputLimit = requestedMaxOutputTokens(_buyerRequestBody);
  }

  /** What a call that completed says and is billed. `requestBody` is what a call without a usage report is estimated from. */
  private _read(response: SerializedHttpResponse, requestBody: Uint8Array): { payloads: Json[]; tokens: Tokens } | undefined {
    const text = withLineFeeds(decoder.decode(response.body));
    const payloads = completedCall(response.statusCode, text, this._format, this._requestedChoices);
    if (!payloads) return undefined;
    const { usage } = usageForBilling(requestBody, { statusCode: response.statusCode, body: encoder.encode(text) });
    const { written, reasoning } = partsOf(usage, reportsIn(payloads), this._format);
    return { payloads, tokens: { fresh: usage.freshInputTokens, written, cached: usage.cachedInputTokens, output: usage.outputTokens, reasoning } };
  }

  private _add({ fresh, written, cached, output, reasoning }: Tokens): void {
    const sum = this._sum;
    this._sum = { fresh: sum.fresh + fresh, written: sum.written + written, cached: sum.cached + cached, output: sum.output + output, reasoning: sum.reasoning + reasoning };
  }

  /** Whether a call completed, so that it counts. */
  isComplete({ statusCode, body }: SerializedHttpResponse): boolean {
    return completedCall(statusCode, withLineFeeds(decoder.decode(body)), this._format, this._requestedChoices) !== undefined;
  }

  /** Count a tool round if it completed. */
  add(response: SerializedHttpResponse, requestBody: Uint8Array): void {
    this.calls += 1;
    const call = this._read(response, requestBody);
    if (call) this._add(call.tokens);
  }

  /** Whether the buyer pays for a tool round and an answer after it, each as long as the request allows. The limit of a call is never lowered: any call can be the answer. */
  hasRoomForRound(): boolean {
    const { perCall, total } = outputBudget(this._outputLimit);
    return this._sum.output + 2 * perCall <= total;
  }

  /** `tokens`, or the part of them that the buyer counts at this moment if it is less. */
  private _bounded(tokens: Tokens): Tokens {
    const { fresh, written, cached, output, reasoning } = tokens;
    const usage = { inputTokens: fresh + cached, freshInputTokens: fresh, cachedInputTokens: cached, outputTokens: output };
    const counted = boundedUsage(usage, this._buyerRequestBody.length, Date.now() - this._startedAt, this._outputLimit);
    if (counted === usage) return tokens;
    return { fresh: counted.freshInputTokens, written: Math.min(written, counted.freshInputTokens), cached: counted.cachedInputTokens, output: counted.outputTokens, reasoning: Math.min(reasoning, counted.outputTokens) };
  }

  private _boundedPayload(payload: Json): Json {
    const usage = usageHolder(payload)?.usage;
    if (!usage) return payload;
    const { freshInputTokens: fresh, cachedInputTokens: cached, outputTokens: output } = extractUsage({ usage });
    const tokens = { fresh, written: writtenIn(usage, fresh), cached, output, reasoning: reasoningIn(usage, this._format) };
    const counted = this._bounded(tokens);
    // Older releases add the cache field of another format to the input. Written in its own format, a report costs the same everywhere.
    if (counted === tokens && extractUsageBeforeDetailsSubset({ usage }).inputTokens === fresh + cached) return payload;
    return withUsage(payload, { ...usageOf(counted, this._format, usage), ...(usage.estimated === true ? { estimated: true } : {}) });
  }

  /** `event` with its usage changed by `change`. The last report then has to say what the request costs. */
  private _withReports(event: string, change: (payload: Json) => Json): ReadText {
    const changed = changePayloads(event, change);
    this._needsSum ||= changed.text !== event;
    return changed;
  }

  /** `event` with no more usage than the buyer counts at this moment. */
  boundedEvent(event: string): ReadText {
    return this._withReports(event, (payload) => this._boundedPayload(payload));
  }

  /** `event` of a call that goes on, with a usage that does not count. */
  provisionalEvent(event: string): string {
    return this._withReports(event, asZeros).text;
  }

  /** `event` as the next one that the buyer gets. Each call numbers its Responses events from the start, but the buyer reads one stream, in which the numbers only go up. */
  numbered(event: string): string {
    if (this._format !== 'openai-responses') return event;
    return changePayloads(event, (payload) => {
      if (typeof payload.sequence_number !== 'number') return payload;
      const sequence_number = Math.max(payload.sequence_number, this._nextNumber);
      this._nextNumber = sequence_number + 1;
      return sequence_number === payload.sequence_number ? payload : { ...payload, sequence_number };
    }).text;
  }

  /** What the buyer is billed for the event stream `body`. */
  billed(body: Uint8Array): Tokens {
    const { usage } = usageForBilling(this._buyerRequestBody, { statusCode: 200, body });
    return { fresh: usage.freshInputTokens, written: 0, cached: usage.cachedInputTokens, output: usage.outputTokens, reasoning: NaN };
  }

  /** What an answer that broke off costs, by all that the upstream sent of it, or a complete one (not `isBroken`) that can't take the sum. Undefined if the buyer got just that, and nothing before. */
  private _ownCost(original: SerializedHttpResponse, isWhole: boolean, isBroken: boolean): Tokens | undefined {
    const billed = this.billed(original.body);
    // A chat stream without an answer costs nothing: the buyer would estimate the request alone.
    if (isBroken && this._format === 'openai' && billed.output === 0 && !eventsOf(decoder.decode(original.body)).some(({ payloads }) => payloads.some((payload) => isChatAnswer(payload) || extractUsage({ usage: usageHolder(payload)?.usage }).inputTokens > 0))) {
      return { fresh: 0, written: 0, cached: 0, output: 0, reasoning: NaN };
    }
    const tokens = this._bounded(billed);
    return isWhole && tokens === billed ? undefined : tokens;
  }

  /** The end of a stream that a provider returned whole, without sending it: read like one that was sent, so that its last report can take the sum. */
  private _returnedStream({ requestId, body }: SerializedHttpResponse): AnswerEnd {
    const end = new AnswerEnd(requestId, { onResponseStart: () => {}, onResponseChunk: () => {} }, this._format, this, []);
    end.isUsed = true;
    const buffer = createSseEventBuffer();
    for (const event of [...buffer.push(body), ...buffer.flush()]) end.event(event);
    return end;
  }

  /** Count the call that ends a loop, and put the sum in the end of its stream or in the JSON answer, which loses its calls of the agent's tools. There is no sum if the buyer gets nothing of the answer because it only calls those, or if it is the only call and every report of its stream was sent as it came. A stream returns what was forwarded, or itself with the sum if the provider did not send it. `original` is what the upstream answered, if `response` is made from it: that is what counts, also the part that the buyer does not see. */
  finish(response: SerializedHttpResponse, sentEnd?: AnswerEnd, original = response): SerializedHttpResponse {
    // Nothing can be left of a stream without the calls of the agent's tools.
    const end = !sentEnd?.isUsed && response.statusCode < 400 && isEventStream(original.body) ? this._returnedStream(response) : sentEnd;
    if (end && original.body !== response.body) end.hidesCalls = true;
    const answer = parseObject(response.body);
    const json = answer && stripInternalToolCalls(answer, this._format);
    // Also after rounds that all failed: the buyer may have seen what they reported.
    const isCounted = this._needsSum || this.calls > 0;
    // Only a chat call without a usage report is billed by its text.
    const call = isCounted || this._format === 'openai' ? this._read(original, this._buyerRequestBody) : undefined;
    const seen = call && readAnswer(withLineFeeds(decoder.decode(original.body)), this._format, this._requestedChoices);
    const isSum = isCounted && call !== undefined && seen?.isAnswer === true;
    if (isSum) this._add(call.tokens);
    // The text of a hidden call can't be estimated from what the buyer gets, so the answer has to say it. So it does if the buyer got a report before, which would count instead.
    const saysOwn = this._needsSum || (this._format === 'openai' && seen?.hidesCalls === true && !call?.payloads.some(reportsTokens));
    // An answer without a sum costs its own call. The last report of a Messages stream has to say so: it can leave out the input, and a round before can have reported more.
    const tokens = isSum ? this._sum : saysOwn || (this._format === 'anthropic' && !json) ? call?.tokens : undefined;
    const payloads = original === response ? call?.payloads : eventsOf(decoder.decode(response.body)).flatMap((event) => event.payloads);
    const report = payloads?.filter(usageHolder).pop() ?? payloads?.at(-1) ?? call?.payloads.at(-1);
    const total = tokens && report && tokens.fresh + tokens.cached + tokens.output > 0 ? this._bounded(tokens) : undefined;
    // An answer that broke off costs what its own call does. A complete one says it itself, also that it has no tokens.
    const isBroken = end?.isUsed === true && response.statusCode < 400 && (isCounted || this._format === 'openai') && call === undefined;
    end?.release(json || !end.isUsed ? undefined : total, report, () => (isBroken || (total && end.isUsed) ? this._ownCost(original, !isCounted && !end.hidesCalls, isBroken) : undefined));
    if (end?.isUsed && end.sent.length > 0) return { ...response, body: Buffer.concat(end.sent) };
    if (!json) return response;
    const result = total ? withUsage(json, usageOf(total, this._format, usageHolder(json)?.usage)) : this._boundedPayload(json);
    return result === answer ? response : { ...response, body: encoder.encode(JSON.stringify(result)) };
  }
}

/**
 * Forwards one call's events to the buyer. What may be the last usage report or the end of the stream waits for the
 * outcome of the call, or for more of the answer: a sent report can't be taken back. Once more of the answer follows, a
 * report is sent so that it does not count.
 */
export class AnswerEnd {
  private readonly _held: { chunk: SerializedHttpResponseChunk; payload?: Json; isReadable: boolean }[] = [];
  /** The last payload of this call, or the last that reported usage: what a report of its own is written like. */
  private _pattern: Json = {};
  /** Whether the buyer got a failure of this call. */
  private _isFailed = false;
  /** Whether the buyer may not get all of this call, because of the agent's tools that it calls. */
  hidesCalls = false;
  /** Whether the call streamed anything, forwarded or not. */
  isUsed = false;
  /** Whether the buyer got more of this call than the opening of an answer. */
  hasContent = false;
  /** The start of a call that answers in JSON. It waits with its body for the outcome: the body can call the agent's tools, and a stream may have begun. */
  jsonStart?: SerializedHttpResponse;

  constructor(
    private readonly _requestId: string,
    private readonly _callbacks: ProviderStreamCallbacks,
    private readonly _format: RequestFormat,
    private readonly _usage: LoopUsage,
    /** Everything forwarded so far by every call of the loop, the start's body first. Empty if no stream started. */
    readonly sent: Uint8Array[],
  ) {}

  private _send(chunk: SerializedHttpResponseChunk): void {
    const event = decoder.decode(chunk.data);
    this.hasContent ||= chunk.done || hasContent(event);
    const text = this._usage.numbered(event);
    const sent = text === event ? chunk : { ...chunk, data: encoder.encode(text) };
    this.sent.push(sent.data);
    this._callbacks.onResponseChunk(sent);
  }

  /** Send a call's JSON body to a buyer whose stream has begun: as the events it stands for, or as a failure if it is no answer. `opens` if the buyer has the headers only. Returns the response with what was sent, and with a failure's status if it is one: the seller charges nothing for that. */
  deliver(response: SerializedHttpResponse, opens: boolean): SerializedHttpResponse {
    const isFailed = response.statusCode >= 400;
    const json = isFailed ? undefined : parseObject(response.body);
    const answer = json && isResult(json, this._format) ? json : undefined;
    const text = answer ? answerEvents(stripInternalToolCalls(answer, this._format), this._format, opens) : failureEvent(this._format);
    this.isUsed = true;
    // A blank line first, in case the round before did not end in one.
    for (const event of `\n\n${text}`.split(/(?<=\n\n)/)) this.event(event);
    this.marker({ requestId: this._requestId, data: new Uint8Array(0), done: true });
    return { ...response, statusCode: answer || isFailed ? response.statusCode : 502, body: encoder.encode(text) };
  }

  event(received: string): void {
    const { text, read } = this._usage.boundedEvent(withLineFeeds(received));
    const { data: lines, payload, payloads } = read;
    this._note(payloads);
    const chunk = { requestId: this._requestId, data: encoder.encode(text), done: false };
    const isDone = lines.includes('[DONE]');
    // A Messages stop reason comes with the last usage report, before the end.
    const hasStopReason = (each?: Json): boolean => isItem(each?.delta) && isReason(each.delta.stop_reason);
    const isLast = isEnd(payload, this._format) || hasStopReason(payload);
    const reports = isItem(payload?.usage) && (this._format === 'openai' || payload.type === 'message_delta');
    const hasChoices = Array.isArray(payload?.choices) && payload.choices.length > 0;
    // Content after a usage report without a stop reason: the answer goes on.
    const goesOn = /^content_block_/.test(String(payload?.type)) && !this._held.some((each) => hasStopReason(each.payload));
    this._held.push({ chunk, payload, isReadable: Boolean(payload) || !lines.some(isFragment) });
    // A choice that finishes is not the end: other choices may go on.
    const holds = isDone || (hasChoices ? isLast && reports : !goesOn && (isLast || reports || this._held.length > 1));
    // What an answer costs that broke off goes before its failure, or before an event without its end.
    const isFailed = isFailedEvent(read);
    this.hasContent ||= isFailed;
    this._isFailed ||= isFailed;
    if (!holds && !isFailed && /\n\r?\n$/.test(text)) this.goOn();
  }

  /** A chunk to send as it is. The end of the stream waits for the outcome of the call. */
  marker(chunk: SerializedHttpResponseChunk): void {
    if (chunk.done) this._held.push({ chunk, isReadable: true });
    else this._send(chunk);
  }

  /** Take note of an event that the buyer does not get. What it reports, the last report has to say. */
  keep(event: string): void {
    this._note(readEvent(event).payloads);
    this._usage.provisionalEvent(event);
  }

  private _note(payloads: Json[]): void {
    for (const payload of payloads) if (usageHolder(payload) || !usageHolder(this._pattern)) this._pattern = payload;
  }

  /** Send what is held while the call goes on, or once it turned out to be a tool round. */
  goOn(): void {
    for (const { chunk } of this._held.splice(0)) this._send(this._provisional(chunk));
  }

  /**
   * Make an answer that broke off cost `own`, also if the buyer has text of the rounds before or did not get all of this
   * call. The held reports stay as they are if they say that. Else the last of them says it, or an event before the rest,
   * and no other report counts. A chat answer that costs nothing can't say so, because a buyer estimates it: it ends as a failure.
   */
  private _sayOwn(held: { chunk: SerializedHttpResponseChunk; payload?: Json }[], own: Tokens): void {
    const say = (text: string): void => this._send({ requestId: this._requestId, data: encoder.encode(text), done: false });
    if (own.fresh + own.cached + own.output === 0) {
      if (this._format === 'openai' && !this._isFailed) say(failureEvent(this._format));
      return;
    }
    if (held.some(({ payload }) => reportsTokens(payload))) {
      const said = this._usage.billed(Buffer.concat(held.map(({ chunk }) => chunk.data)));
      if (said.fresh === own.fresh && said.cached === own.cached && said.output === own.output) return;
    }
    for (const each of held) each.chunk = this._provisional(each.chunk);
    const usageLike = (reported?: Json): Json => ({ ...usageOf(own, this._format, reported), estimated: true });
    const last = held.filter(({ payload }) => usageHolder(payload)).pop();
    if (last) {
      last.chunk = { ...last.chunk, data: encoder.encode(withPayload(decoder.decode(last.chunk.data), withUsage(last.payload!, usageLike(usageHolder(last.payload)!.usage)))) };
      return;
    }
    const said = usageLike(usageHolder(this._pattern)?.usage);
    say(this._format === 'anthropic' ? eventText('message_delta', { delta: { stop_reason: null, stop_sequence: null }, usage: said })
      : this._format === 'openai' ? eventText(null, { ...withUsage(this._pattern, said), choices: [] })
        : eventText('response.in_progress', { ...withUsage(this._pattern, said), type: 'response.in_progress' }));
  }

  private _provisional(chunk: SerializedHttpResponseChunk): SerializedHttpResponseChunk {
    return { ...chunk, data: encoder.encode(this._usage.provisionalEvent(decoder.decode(chunk.data))) };
  }

  /** Send what is held, with `total` in its last usage report, else in the event that ends a Responses answer or has the stop reason of a Messages one, else in an event of its own before the end. Not if JSON that can't be read follows the last report: it could be a later one. Without a `total`, an answer that broke off says its `ownCost`. */
  release(total?: Tokens, report?: Json, ownCost?: () => Tokens | undefined): void {
    const held = this._held.splice(0);
    let lastReport = -1;
    let lastEnd = -1;
    for (const [index, { payload }] of held.entries()) {
      if (usageHolder(payload)) lastReport = index;
      else if (payload?.type === 'message_delta' || (this._format === 'openai-responses' && isEnd(payload, this._format))) lastEnd = index;
    }
    const adds = total && report && held.slice(lastReport + 1).every(({ isReadable }) => isReadable);
    const own = adds ? undefined : ownCost?.();
    if (own) this._sayOwn(held, own);
    const last = adds ? held[lastReport] ?? held[lastEnd] : undefined;
    if (adds && !last && this._format !== 'openai-responses') {
      const usage = usageOf(total, this._format, usageHolder(report)?.usage);
      const text = this._format === 'openai' ? eventText(null, { ...report, choices: [], usage }) : eventText('message_delta', { delta: { stop_reason: null, stop_sequence: null }, usage });
      this._send({ requestId: this._requestId, data: encoder.encode(text), done: false });
    }
    for (const each of held) {
      if (total && each === last && each.payload) {
        const payload = withUsage(each.payload, usageOf(total, this._format, usageHolder(each.payload)?.usage));
        this._send({ ...each.chunk, data: encoder.encode(withPayload(decoder.decode(each.chunk.data), payload)) });
      } else this._send(each.chunk);
    }
  }
}
