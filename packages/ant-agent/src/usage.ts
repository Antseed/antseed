import { extractReportedUsage, extractUsage, reasoningUsageFields, saysItFailed, type ReasoningUsageProtocol, type TokenUsage } from '@antseed/api-adapter';
import { boundedUsage, outputBudget, requestedMaxOutputTokens, usageForBilling, type ProviderStreamCallbacks, type SerializedHttpResponse, type SerializedHttpResponseChunk } from '@antseed/node';
import { answerEvents, createSseEventBuffer, eventsOf, eventText, failureEvent, isEventStream, isFragment, isItem, parseObject, parseSSEResponse, readEvent, resultOf, withLineFeeds, type Item as Json, type ReadText, type SseEvent } from './sse-parser.js';
import { callsOnlyAgentTools, chatCallName, isInternal, stripInternalToolCalls, type RequestFormat } from './tools.js';

/** Tokens the way a request is priced: fresh input, cached input and output, counted apart. `written` is the part of `fresh` written to a cache, `reasoning` the part of `output` spent on it: NaN if a call did not say. */
interface Tokens { fresh: number; written: number; cached: number; output: number; reasoning: number }

const PROTOCOLS: Record<RequestFormat, ReasoningUsageProtocol> = { anthropic: 'anthropic-messages', openai: 'openai-chat-completions', 'openai-responses': 'openai-responses' };

/** Where each format lists what the model answered. */
const ANSWER_LIST: Record<RequestFormat, string> = { anthropic: 'content', openai: 'choices', 'openai-responses': 'output' };

/** How each format writes the tokens it is priced by. `kept` is what else its usage said. */
const WRITTEN: Record<RequestFormat, (tokens: Tokens, kept: Record<string, Json | undefined>) => Json> = {
  anthropic: ({ fresh, written, cached, output }) => ({ input_tokens: fresh - written, cache_creation_input_tokens: written, cache_read_input_tokens: cached, output_tokens: output }),
  openai: ({ fresh, cached, output }, kept) => ({ prompt_tokens: fresh + cached, completion_tokens: output, total_tokens: fresh + cached + output, prompt_tokens_details: { ...kept.prompt_tokens_details, cached_tokens: cached } }),
  'openai-responses': ({ fresh, cached, output }, kept) => ({ input_tokens: fresh + cached, output_tokens: output, total_tokens: fresh + cached + output, input_tokens_details: { ...kept.input_tokens_details, cached_tokens: cached } }),
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** `event` with `payload` as its data, in one line. Its other lines stay, and a `[DONE]` next to the data follows in an event of its own: readers take an event's data as one JSON value. */
export function withPayload(event: string, payload: Json): string {
  let line = `data: ${JSON.stringify(payload)}`;
  const text = event.replace(/^data:[^\r\n]*(\r\n?|\n|$)/gm, (_line, eol: string) => {
    const first = line && line + eol;
    line = '';
    return first;
  });
  const eol = /\r\n?|\n/.exec(event)?.[0] ?? '\n';
  return readEvent(event).data.includes('[DONE]') ? `${text}data: [DONE]${eol}${eol}` : text;
}

/** `event` with every payload changed by `change`, or as it is if that changes none. Data lines that don't form one payload are read one by one, as buyer and seller read them to bill. */
function changePayloads(event: string, change: (payload: Json) => Json): ReadText {
  const read = readEvent(event);
  if (read.payload) {
    const payload = change(read.payload);
    return payload === read.payload ? { text: event, read } : { text: withPayload(event, payload), read: { ...read, payload, payloads: [payload] } };
  }
  const text = event.replace(/^data:([^\r\n]*)/gm, (line, data: string) => {
    const each = parseObject(data);
    const changed = each && change(each);
    return changed === each ? line : `data: ${JSON.stringify(changed)}`;
  });
  return { text, read: text === event ? read : readEvent(text) };
}

/** An event of a Responses stream that repeats the request, with the buyer's own `instructions` and without the agent's tools. Any other stays as it is. */
export const withoutAgentRequest = (event: string, instructions: unknown): string => changePayloads(event, (payload) => {
  const response = resultOf(payload);
  const tools = Array.isArray(response.tools) ? response.tools.filter((tool) => !(isItem(tool) && isInternal(tool))) : undefined;
  const repeatsTools = tools !== undefined && tools.length < (response.tools as unknown[]).length;
  const repeatsPrompt = Boolean(response.instructions) && response.instructions !== instructions;
  if (!repeatsTools && !repeatsPrompt) return payload;
  const cleaned = { ...response, ...(repeatsTools ? { tools } : {}), ...(repeatsPrompt ? { instructions: instructions ?? null } : {}) };
  return response === payload ? cleaned : { ...payload, response: cleaned };
}).text;

/** Whether an SSE event opens an answer, by its own name or type: its text can quote either. */
export function isStart({ names, payloads }: SseEvent): boolean {
  const isOpening = (type: unknown): boolean => type === 'message_start' || type === 'response.created';
  return isOpening(names.at(-1)) || (payloads.length > 0 && payloads.every(({ type }) => isOpening(type)));
}

/** Whether an event that was sent is more than the opening of an answer, so that no other answer can follow it. */
export function hasContent(event: string): boolean {
  const { data, payload } = readEvent(event);
  if (data.every((line) => line === '')) return false;
  if (!payload || payload.error) return true;
  // A chat stream opens with a chunk that has only a role.
  if (Array.isArray(payload.choices)) return payload.choices.some((choice) => isItem(choice) && (isReason(choice.finish_reason) || Object.entries(choice.delta ?? {}).some(([name, value]) => name !== 'role' && value !== null && value !== '')));
  return !/^(ping|message_start|response\.(created|queued|in_progress))$/.test(String(payload.type));
}

/** Whether a payload's type, or an event's name, is that of a failure. */
export const isFailureType = (type: unknown): boolean => /^(error|response\.(failed|cancelled))$/.test(String(type));

/** Whether a chat choice reports an error or finishes with one, which some upstreams send in place of an error of the whole answer. */
const hasFailedChoice = (payload: Json | undefined): boolean => Array.isArray(payload?.choices) && payload.choices.some((choice) => isItem(choice) && (choice.finish_reason === 'error' || isItem(choice.error)));

/** Whether a stream event's payload reports a failure. */
const isFailure = (payload: Json | undefined): boolean => Boolean(payload?.error) || isFailureType(payload?.type) || hasFailedChoice(payload);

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

/** `payload` with its token counts marked as an estimate: buyer and seller bill one only if no other report follows. */
function asEstimate(payload: Json): Json {
  return reportsTokens(payload) ? withUsage(payload, { ...usageHolder(payload)?.usage, estimated: true }) : payload;
}

/** The cache writes a usage report itemises. Messages reports them, billed as fresh input. */
const writtenIn = (usage: Json | undefined, fresh: number): number => Math.min(fresh, Math.max(0, Number.parseInt(String(usage?.cache_creation_input_tokens), 10) || 0));

/** The reasoning a usage report itemises, or NaN. */
const reasoningIn = (usage: Json, format: RequestFormat): number => extractReportedUsage({ usage }, PROTOCOLS[format]).reasoningTokens ?? NaN;

/** Whether a payload reports tokens, not just the upstream's own estimate of them. */
function reportsTokens(payload: Json | undefined): boolean {
  const usage = usageHolder(payload)?.usage;
  if (!usage || usage.estimated === true) return false;
  const { inputTokens, outputTokens } = extractUsage({ usage });
  return inputTokens > 0 || outputTokens > 0;
}

/** Whether a JSON answer says that the call failed. */
const saysFailure = (json: Json, format: RequestFormat): boolean => isFailureType(json.type) || saysItFailed(json, PROTOCOLS[format]) || hasFailedChoice(json) || (format === 'openai-responses' && !isFinal(json));

/** Whether a JSON body is the result of a call that did not fail: it reports tokens or has the list its format answers in. */
const isResult = (json: Json, format: RequestFormat): boolean => !saysFailure(json, format) && (reportsTokens(json) || Array.isArray(json[ANSWER_LIST[format]]));

/** The payloads of a call that completed: it says no failure, and a stream has an end signal and no data after its last blank line. */
function completedCall(statusCode: number, text: string, format: RequestFormat): Json[] | undefined {
  const json = parseObject(text);
  if (statusCode >= 400) return undefined;
  if (json) return isResult(json, format) ? [json] : undefined;
  const events = eventsOf(text);
  // A failure also counts in a single line, as the shared usage reader reads it.
  if (events.some(({ names, payloads }) => names.some(isFailureType) || payloads.some(isFailure))) return undefined;
  const payloads = events.map(({ payload }) => payload).filter(isItem);
  const isDone = format === 'openai' && events.some(({ data, payload }) => data.includes('[DONE]') && (payload || data.every((line) => line === '[DONE]')));
  // Without a `[DONE]`, every chat choice has to finish.
  const choices = payloads.flatMap((payload) => (Array.isArray(payload.choices) ? payload.choices.filter(isItem) : []));
  const finished = new Set(choices.filter((choice) => isReason(choice.finish_reason)).map((choice) => choice.index));
  const ended = isDone || (payloads.some((payload) => isEnd(payload, format)) && choices.every((choice) => finished.has(choice.index)));
  return ended && payloads.length > 0 && events.at(-1)!.data.length === 0 ? payloads : undefined;
}

/** Where a part of an answer, or a piece of one that is streamed, has what a buyer can read. */
const READABLE = ['text', 'content', 'thinking', 'reasoning', 'reasoning_content', 'reasoning_details', 'summary', 'refusal', 'transcript', 'images', 'tool_calls'];

/** Types that say nothing to a buyer without a readable field: arguments of a call, reasoning that is not shown, and parts that are only opened. */
const SAYS_NOTHING = /^(input_json_delta|signature_delta|redacted_thinking|reasoning\.encrypted|text|output_text|output_audio|thinking|reasoning|message)$/;

/** Whether a name is that of a call the buyer gets. */
const isBuyersName = (name: unknown): boolean => typeof name === 'string' && name !== '' && !isInternal({ name });

/** Whether the buyer gets anything from a part of an answer: text that is not blank, a call of its own tool, or data such as an image or a result. */
function isShown(part: unknown): boolean {
  if (typeof part === 'string') return part.trim() !== '';
  if (Array.isArray(part)) return part.some(isShown);
  if (!isItem(part)) return false;
  const type = typeof part.type === 'string' ? part.type : '';
  if (isItem(part.function) || /^(function|custom|tool_use|function_call)$/.test(type)) {
    return isBuyersName(chatCallName(part) ?? part.name);
  }
  // The older field for a call in chat, and sound, which can come without a transcript. Other data can be reasoning that is not shown.
  if (isItem(part.function_call) && isBuyersName(part.function_call.name)) return true;
  const sound = type === 'output_audio' ? part : part.audio;
  if (isItem(sound) && (isShown(sound.data) || isShown(sound.transcript))) return true;
  const readable = READABLE.filter((field) => field in part);
  return readable.length > 0 ? readable.some((field) => isShown(part[field])) : type !== '' && !SAYS_NOTHING.test(type);
}

/** The parts of an answer in a payload: a stream's event, or the whole answer in JSON. */
function partsIn(payload: Json, format: RequestFormat): unknown[] {
  if (format === 'openai') return (Array.isArray(payload.choices) ? payload.choices.filter(isItem) : []).flatMap(({ message, delta }) => [message, delta]);
  if (format === 'anthropic') return [payload.content, payload.content_block, payload.delta];
  const type = typeof payload.type === 'string' ? payload.type : '';
  // What a call is made with comes with the item that names it.
  const isInput = /^response\.(\w+_arguments|custom_tool_call_input)\./.test(type);
  // An event that ends a text repeats it whole, and can be the only one that tells it.
  const whole = type.endsWith('.done') ? [payload.text, payload.refusal, payload.transcript] : [];
  return [resultOf(payload).output, payload.item, payload.part, ...(isInput ? [] : [payload.delta, ...whole])];
}

/** Whether a call's answer ends the loop with something for the buyer: it doesn't only call the agent's tools, which the buyer never sees. One that can't be read does not. */
function isAnswer(payloads: Json[], body: Uint8Array, format: RequestFormat): boolean {
  if (payloads.some((payload) => partsIn(payload, format).some(isShown))) return true;
  try {
    return !callsOnlyAgentTools(parseSSEResponse(body, format), format);
  } catch {
    return false;
  }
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
 * a report that is sent while its call goes on is marked as an estimate: the call can still fail.
 */
export class LoopUsage {
  private _sum: Tokens = { fresh: 0, written: 0, cached: 0, output: 0, reasoning: 0 };
  /** Whether a report was sent with other tokens than its call's, or as an estimate, so that the last one has to say what the request costs. */
  private _needsSum = false;
  calls = 0;
  /** The buyer's clock starts earlier and stops later, so its bound is never the lower one. */
  private readonly _startedAt = Date.now();

  private readonly _outputLimit: number;

  constructor(private readonly _format: RequestFormat, private readonly _buyerRequestBody: Uint8Array) {
    this._outputLimit = requestedMaxOutputTokens(_buyerRequestBody);
  }

  /** What a call that completed says and is billed. `requestBody` is what a call without a usage report is estimated from. */
  private _read(response: SerializedHttpResponse, requestBody: Uint8Array): { payloads: Json[]; tokens: Tokens } | undefined {
    const text = withLineFeeds(decoder.decode(response.body));
    const payloads = completedCall(response.statusCode, text, this._format);
    if (!payloads) return undefined;
    const { usage } = usageForBilling(requestBody, { statusCode: response.statusCode, body: encoder.encode(text) });
    const { written, reasoning } = partsOf(usage, reportsIn(payloads), this._format);
    return { payloads, tokens: { fresh: usage.freshInputTokens, written, cached: usage.cachedInputTokens, output: usage.outputTokens, reasoning } };
  }

  private _add({ fresh, written, cached, output, reasoning }: Tokens): void {
    const sum = this._sum;
    this._sum = { fresh: sum.fresh + fresh, written: sum.written + written, cached: sum.cached + cached, output: sum.output + output, reasoning: sum.reasoning + reasoning };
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
    if (counted === tokens) return payload;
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

  /** `event` of a call that goes on, with its usage as an estimate. */
  provisionalEvent(event: string): string {
    return this._withReports(event, asEstimate).text;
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
    const end = !sentEnd?.isUsed && response.statusCode < 400 && isEventStream(response.body) ? this._returnedStream(response) : sentEnd;
    const answer = parseObject(response.body);
    const json = answer && stripInternalToolCalls(answer, this._format);
    // Also after rounds that all failed: the buyer may have seen what they reported.
    const call = this._needsSum || this.calls > 0 ? this._read(original, this._buyerRequestBody) : undefined;
    const isSum = call !== undefined && isAnswer(call.payloads, original.body, this._format);
    if (isSum) this._add(call.tokens);
    // An answer without a sum costs its own call. The last report of a Messages stream has to say so: it can leave out the input, and a round before can have reported more.
    const tokens = isSum ? this._sum : this._format === 'anthropic' && !json ? call?.tokens : undefined;
    const payloads = original === response ? call?.payloads : eventsOf(decoder.decode(response.body)).flatMap((event) => event.payloads);
    const report = payloads?.filter(usageHolder).pop() ?? payloads?.at(-1);
    const total = tokens && report && tokens.fresh + tokens.cached + tokens.output > 0 ? this._bounded(tokens) : undefined;
    end?.release(json || !end.isUsed ? undefined : total, report);
    if (end?.isUsed && end.sent.length > 0) return { ...response, body: Buffer.concat(end.sent) };
    if (!json) return response;
    const result = total ? withUsage(json, usageOf(total, this._format, usageHolder(json)?.usage)) : this._boundedPayload(json);
    return result === answer ? response : { ...response, body: encoder.encode(JSON.stringify(result)) };
  }
}

/**
 * Forwards one call's events to the buyer. What may be the last usage report or the end of the stream waits for the
 * outcome of the call, or for more of the answer: a sent report can't be taken back. Once more of the answer follows, a
 * report is sent as an estimate.
 */
export class AnswerEnd {
  private readonly _held: { chunk: SerializedHttpResponseChunk; payload?: Json; isReadable: boolean }[] = [];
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
    this.hasContent ||= chunk.done || hasContent(decoder.decode(chunk.data));
    this.sent.push(chunk.data);
    this._callbacks.onResponseChunk(chunk);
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
    const { text, read: { data: lines, payload } } = this._usage.boundedEvent(withLineFeeds(received));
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
    if (!holds) this.goOn();
  }

  /** A chunk to send as it is. The end of the stream waits for the outcome of the call. */
  marker(chunk: SerializedHttpResponseChunk): void {
    if (chunk.done) this._held.push({ chunk, isReadable: true });
    else this._send(chunk);
  }

  /** Send what is held while the call goes on, or once it turned out to be a tool round. */
  goOn(): void {
    for (const { chunk } of this._held.splice(0)) this._send(this._provisional(chunk));
  }

  private _provisional(chunk: SerializedHttpResponseChunk): SerializedHttpResponseChunk {
    return { ...chunk, data: encoder.encode(this._usage.provisionalEvent(decoder.decode(chunk.data))) };
  }

  /** Send what is held, with `total` in its last usage report, else in the event that ends a Responses answer or has the stop reason of a Messages one, else in an event of its own before the end. Not if JSON that can't be read follows the last report: it could be a later one. */
  release(total?: Tokens, report?: Json): void {
    const held = this._held.splice(0);
    const lastReport = held.map(({ payload }) => Boolean(usageHolder(payload))).lastIndexOf(true);
    const adds = total && report && held.slice(lastReport + 1).every(({ isReadable }) => isReadable);
    // The last report of a Messages stream can leave out the input, which was sent as an estimate: without the total it is one too.
    if (!adds && this._format === 'anthropic') held.forEach((each) => { each.chunk = this._provisional(each.chunk); });
    const lastOf = (holds: (payload?: Json) => unknown) => (adds ? held.filter(({ payload }) => holds(payload)).pop() : undefined);
    const last = lastOf(usageHolder) ?? lastOf((payload) => payload?.type === 'message_delta' || (this._format === 'openai-responses' && isEnd(payload, this._format)));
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
