import { extractUsage, saysItFailed, type ServiceApiProtocol } from '@antseed/api-adapter';
import { boundedUsage, requestedMaxOutputTokens, usageForBilling, type ProviderStreamCallbacks, type SerializedHttpResponse, type SerializedHttpResponseChunk } from '@antseed/node';
import { answerEvents, failureEvent, fields, isItem, parseObject, parseSSEResponse, payloadOf, separateEvents, SSE_EVENT_DELIMITER, type Item as Json } from './sse-parser.js';
import { inspectResponse, isInternal, stripInternalToolCalls, TOOL_PREFIX, type RequestFormat } from './tools.js';

/** Tokens the way a request is priced: fresh input, cached input and output, counted apart. `written` is the part of `fresh` written to a cache, `reasoning` the part of `output` spent on it: NaN if a call did not say. */
interface Tokens { fresh: number; written: number; cached: number; output: number; reasoning: number }

/** Where each format itemises reasoning in its usage. */
const REASONING: Record<RequestFormat, [details: string, count: string]> = {
  anthropic: ['output_tokens_details', 'thinking_tokens'],
  openai: ['completion_tokens_details', 'reasoning_tokens'],
  'openai-responses': ['output_tokens_details', 'reasoning_tokens'],
};

const PROTOCOLS: Record<RequestFormat, ServiceApiProtocol> = { anthropic: 'anthropic-messages', openai: 'openai-chat-completions', 'openai-responses': 'openai-responses' };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** `event` with `payload` as its data, in one line. Its other lines stay, and a `[DONE]` next to the data follows in an event of its own: readers take an event's data as one JSON value. */
function withPayload(event: string, payload: Json): string {
  let line = `data: ${JSON.stringify(payload)}`;
  const text = event.replace(/^data:[^\r\n]*(\r\n?|\n|$)/gm, (_line, eol: string) => {
    const first = line && line + eol;
    line = '';
    return first;
  });
  const eol = /\r\n?|\n/.exec(event)?.[0] ?? '\n';
  return fields(event, 'data').includes('[DONE]') ? `${text}data: [DONE]${eol}${eol}` : text;
}

/** Whether an event of a Responses stream has a call of one of the agent's tools. The tool's name alone is none: an upstream can repeat the request's tools in its events. */
export function hasInternalCall(event: string): boolean {
  const payload = payloadOf(event);
  // Data that can't be read is not taken apart: a name in it hides it.
  if (!payload) return event.includes(`"name":"${TOOL_PREFIX}`) || event.includes(`"name": "${TOOL_PREFIX}`);
  const { output } = isItem(payload.response) ? payload.response : payload;
  // Any event of a call can be the first that names the tool.
  return [payload, payload.item, ...(Array.isArray(output) ? output : [])].some((item) => isItem(item) && isInternal(item));
}

/** An event of a Responses stream that repeats the request, with the buyer's own `instructions` and without the agent's tools. Any other stays as it is. */
export function withoutAgentRequest(event: string, instructions: unknown): string {
  const payload = payloadOf(event);
  const response = isItem(payload?.response) ? payload.response : payload;
  if (!payload || !response) return event;
  const tools = Array.isArray(response.tools) ? response.tools.filter((tool) => !(isItem(tool) && isInternal(tool))) : undefined;
  const repeatsTools = tools !== undefined && tools.length < (response.tools as unknown[]).length;
  const repeatsPrompt = Boolean(response.instructions) && response.instructions !== instructions;
  if (!repeatsTools && !repeatsPrompt) return event;
  const cleaned = { ...response, ...(repeatsTools ? { tools } : {}), ...(repeatsPrompt ? { instructions: instructions ?? null } : {}) };
  return withPayload(event, response === payload ? cleaned : { ...payload, response: cleaned });
}

/** Whether an SSE event opens an answer, by its own name or type: its text can quote either. */
export const isStart = (event: string): boolean => [fields(event, 'event').pop(), payloadOf(event)?.type].some((type) => type === 'message_start' || type === 'response.created');

/** Whether an event that was sent is more than the opening of an answer, so that no other answer can follow it. */
export function hasContent(event: string): boolean {
  if (fields(event, 'data').every((line) => line === '')) return false;
  const payload = payloadOf(event);
  if (!payload || payload.error) return true;
  // A chat stream opens with a chunk that has only a role.
  if (Array.isArray(payload.choices)) return payload.choices.some((choice) => isItem(choice) && (isReason(choice.finish_reason) || Object.entries(choice.delta ?? {}).some(([name, value]) => name !== 'role' && value !== null && value !== '')));
  return !/^(ping|message_start|response\.(created|queued|in_progress))$/.test(String(payload.type));
}

/** Whether a payload's type, or an event's name, is that of a failure. */
const isFailureType = (type: unknown): boolean => /^(error|response\.(failed|cancelled))$/.test(String(type));

/** Whether a chat choice finishes with an error, which some upstreams send in place of an error event. */
const hasFailedChoice = (payload: Json | undefined): boolean => Array.isArray(payload?.choices) && payload.choices.some((choice) => isItem(choice) && choice.finish_reason === 'error');

/** Whether a stream event's payload reports a failure. */
const isFailure = (payload: Json | undefined): boolean => Boolean(payload?.error) || isFailureType(payload?.type) || hasFailedChoice(payload);

/** Whether a Responses result is final. One that names no status counts as final. */
const isFinal = (result: Json): boolean => /^(completed|incomplete)$/.test(String(result.status ?? 'completed'));

const isReason = (reason: unknown): boolean => typeof reason === 'string' && reason !== '';

/** Whether an event's payload says that the answer reached its end. */
function isEnd(payload: Json | undefined, format: RequestFormat): boolean {
  if (format === 'anthropic') return payload?.type === 'message_stop';
  if (format === 'openai-responses') return (payload?.type === 'response.completed' || payload?.type === 'response.incomplete') && isItem(payload.response) && isFinal(payload.response);
  return Array.isArray(payload?.choices) && payload.choices.some((choice) => isItem(choice) && isReason(choice.finish_reason));
}

/** The part of a payload that reports usage: the payload itself, its `response` or its `message`. */
const usageHolder = (payload: Json | undefined): (Json & { usage: Json }) | undefined =>
  [payload, payload?.response, payload?.message].filter(isItem).find((part): part is Json & { usage: Json } => isItem(part.usage));

/** `payload` with another usage in the part that reports it. */
function withUsage(payload: Json, usage: Json): Json {
  const holder = usageHolder(payload);
  if (!holder || holder === payload) return { ...payload, usage };
  return { ...payload, [holder === payload.response ? 'response' : 'message']: { ...holder, usage } };
}

/** The cache writes a usage report itemises. Messages reports them, billed as fresh input. */
const writtenIn = (usage: Json | undefined, fresh: number): number => Math.min(fresh, Math.max(0, Number.parseInt(String(usage?.cache_creation_input_tokens), 10) || 0));

/** The reasoning a usage report itemises, or NaN. */
function reasoningIn(usage: Json, format: RequestFormat): number {
  const [details, count] = REASONING[format];
  const reasoning = (usage[details] as Json | undefined)?.[count];
  return typeof reasoning === 'number' && reasoning >= 0 ? Math.floor(reasoning) : NaN;
}

/** Whether a payload reports tokens, not just the upstream's own estimate of them. */
function reportsTokens(payload: Json | undefined): boolean {
  const usage = usageHolder(payload)?.usage;
  if (!usage || usage.estimated === true) return false;
  const { inputTokens, outputTokens } = extractUsage({ usage });
  return inputTokens > 0 || outputTokens > 0;
}

/** Whether a JSON answer says that the call failed. */
const saysFailure = (json: Json, format: RequestFormat): boolean => isFailureType(json.type) || saysItFailed(json, PROTOCOLS[format]) || (format === 'openai-responses' && !isFinal(json));

/** The payloads of a call that completed: it reports tokens and no failure, and a stream has an end signal and no data after its last blank line. A bare CR line ending is not enough: the reader buyer and seller bill by ends a line at LF only. */
function completedCall(statusCode: number, text: string, format: RequestFormat): Json[] | undefined {
  const json = parseObject(text);
  if (statusCode >= 400 || /\r(?!\n)/.test(text)) return undefined;
  if (json) return !saysFailure(json, format) && !hasFailedChoice(json) && reportsTokens(json) ? [json] : undefined;
  const events = text.split(SSE_EVENT_DELIMITER).flatMap(separateEvents);
  const payloads: Json[] = [];
  let isDone = false;
  let isMetered = false;
  for (const event of events) {
    const lines = fields(event, 'data');
    const payload = payloadOf(event);
    // A failure or a usage report also counts in a single line, as the shared usage reader reads them.
    const parts = payload ? [payload] : lines.map(parseObject);
    if (parts.some(isFailure) || fields(event, 'event').some(isFailureType)) return undefined;
    if (payload) payloads.push(payload);
    isMetered ||= parts.some(reportsTokens);
    isDone ||= format === 'openai' && lines.includes('[DONE]') && (Boolean(payload) || lines.every((line) => line === '[DONE]'));
  }
  // Without a `[DONE]`, every chat choice has to finish.
  const choices = payloads.flatMap((payload) => (Array.isArray(payload.choices) ? payload.choices.filter(isItem) : []));
  const finished = new Set(choices.filter((choice) => isReason(choice.finish_reason)).map((choice) => choice.index));
  const ended = isDone || (payloads.some((payload) => isEnd(payload, format)) && choices.every((choice) => finished.has(choice.index)));
  return ended && isMetered && fields(events.at(-1)!, 'data').length === 0 ? payloads : undefined;
}

/** Whether a call's answer ends the loop: it doesn't only call the agent's tools, also with arguments that are cut off. One that can't be read does not. */
export function isAnswer(body: Uint8Array, format: RequestFormat): boolean {
  try {
    const parsed = JSON.stringify(parseSSEResponse(body, format), (key, value: unknown) => (key === 'arguments' ? '{}' : value));
    return inspectResponse(JSON.parse(parsed) as Json, format).type === 'done';
  } catch {
    return false;
  }
}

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

/**
 * Token usage of a whole agent loop. A request is priced from its answer alone, so the answer reports the sum of
 * the calls, each read with the function buyer and seller bill by. A call that did not complete or reported no usage
 * adds nothing. If that is the answer, or if the loop hides the answer, there is no sum and its bytes stay as the
 * upstream sent them. No report is more than the buyer counts for one request, not even one that is sent before the
 * sum: the buyer takes the largest, and what it does not count would leave the seller unpaid and the next requests refused.
 */
export class LoopUsage {
  private _sum: Tokens = { fresh: 0, written: 0, cached: 0, output: 0, reasoning: 0 };
  /** How many calls the sum holds. */
  private _counted = 0;
  calls = 0;
  /** The buyer's clock starts earlier and stops later, so its bound is never the lower one. */
  private readonly _startedAt = Date.now();

  private readonly _outputLimit: number;

  constructor(private readonly _format: RequestFormat, private readonly _buyerRequestBody: Uint8Array) {
    this._outputLimit = requestedMaxOutputTokens(_buyerRequestBody);
  }

  /** Count a call. Returns the payload with its last usage report. */
  add(requestBody: Uint8Array, response: SerializedHttpResponse): Json | undefined {
    this.calls += 1;
    const sum = this._sum;
    const payloads = completedCall(response.statusCode, decoder.decode(response.body), this._format);
    if (!payloads) return undefined;
    const { usage } = usageForBilling(requestBody, response);
    // The parts of a billed count are in the report it comes from.
    const reportsOf = (count: 'inputTokens' | 'outputTokens'): Json[] => payloads.map((payload) => usageHolder(payload)?.usage).filter(isItem)
      .filter((each) => each.estimated !== true && extractUsage({ usage: each })[count] === usage[count]);
    const written = writtenIn(reportsOf('inputTokens').pop(), usage.freshInputTokens);
    const reasoning = reportsOf('outputTokens').map((each) => reasoningIn(each, this._format)).filter((each) => !Number.isNaN(each)).pop() ?? NaN;
    this._counted += 1;
    this._sum = { fresh: sum.fresh + usage.freshInputTokens, written: sum.written + written, cached: sum.cached + usage.cachedInputTokens, output: sum.output + usage.outputTokens, reasoning: sum.reasoning + reasoning };
    return payloads.filter(usageHolder).pop();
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

  /** `event` with no more usage than the buyer counts at this moment. */
  boundedEvent(event: string): string {
    const payload = payloadOf(event);
    if (payload) {
      const bounded = this._boundedPayload(payload);
      return bounded === payload ? event : withPayload(event, bounded);
    }
    // The reader buyer and seller bill by reads data lines that don't form one payload one by one.
    return event.replace(/^data:([^\r\n]*)/gm, (line, data: string) => {
      const each = parseObject(data);
      const bounded = each && this._boundedPayload(each);
      return bounded === each ? line : `data: ${JSON.stringify(bounded)}`;
    });
  }

  /** Count the call that ends a loop, and put the sum in the end of its stream or in the JSON answer, which loses its calls of the agent's tools. There is no sum if the answer `isHidden` or only calls those, or if no other call counted and no report of its stream was cut. A stream returns what was forwarded. */
  finish(requestBody: Uint8Array, response: SerializedHttpResponse, end?: AnswerEnd, isHidden = false): SerializedHttpResponse {
    const isSum = this._counted > 0 || Boolean(end?.isCut);
    const report = isSum && !isHidden && isAnswer(response.body, this._format) ? this.add(requestBody, response) : undefined;
    const total = report && this._bounded(this._sum);
    const answer = parseObject(response.body);
    const json = answer && stripInternalToolCalls(answer, this._format);
    // A stream the provider returned without sending it stays as it is.
    end?.release(json || !end.isUsed ? undefined : total, report);
    if (end?.isUsed && end.sent.length > 0) return { ...response, body: Buffer.concat(end.sent) };
    if (!json) return response;
    const result = total ? withUsage(json, usageOf(total, this._format, usageHolder(json)?.usage)) : this._boundedPayload(json);
    return result === answer ? response : { ...response, body: encoder.encode(JSON.stringify(result)) };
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
  /** Whether the buyer got more of this call than the opening of an answer. */
  hasContent = false;
  /** Whether a usage report was cut to what the buyer counts at that moment. The end is held from then on, for the final count. */
  isCut = false;
  /** The start of a call that answers in JSON. It waits with its body for the outcome: the body can call the agent's tools, and a stream may have begun. */
  jsonStart?: SerializedHttpResponse;

  constructor(
    private readonly _requestId: string,
    private readonly _callbacks: ProviderStreamCallbacks,
    private readonly _format: RequestFormat,
    private readonly _usage: LoopUsage,
    private _hold: boolean,
    /** Everything forwarded so far by every call of the loop, the start's body first. Empty if no stream started. */
    readonly sent: Uint8Array[],
  ) {}

  private _send(chunk: SerializedHttpResponseChunk): void {
    this.hasContent ||= chunk.done || hasContent(decoder.decode(chunk.data));
    this.sent.push(chunk.data);
    this._callbacks.onResponseChunk(chunk);
  }

  /** Send a call's JSON body to a buyer whose stream has begun: as the events it stands for, or as a failure if it is no answer. Returns what was sent. */
  deliver({ statusCode, body }: SerializedHttpResponse): Uint8Array {
    const json = statusCode < 400 ? parseObject(body) : undefined;
    const text = json && !saysFailure(json, this._format) ? answerEvents(stripInternalToolCalls(json, this._format), this._format) : failureEvent(this._format);
    this.isUsed = true;
    // A blank line first, in case the round before did not end in one.
    for (const event of `\n\n${text}`.split(/(?<=\n\n)/)) this.event(event);
    this.marker({ requestId: this._requestId, data: new Uint8Array(0), done: true });
    return encoder.encode(text);
  }

  event(received: string): void {
    const event = this._usage.boundedEvent(received);
    if (event !== received) this.isCut = this._hold = true;
    const chunk = { requestId: this._requestId, data: encoder.encode(event), done: false };
    if (!this._hold) return this._send(chunk);
    const lines = fields(event, 'data');
    const isDone = lines.includes('[DONE]');
    const payload = payloadOf(event);
    // A Messages stop reason comes with the last usage report, before the end.
    const hasStopReason = (each?: Json): boolean => isItem(each?.delta) && isReason(each.delta.stop_reason);
    const isLast = isEnd(payload, this._format) || hasStopReason(payload);
    const reports = isItem(payload?.usage) && (this._format === 'openai' || payload.type === 'message_delta');
    const hasChoices = Array.isArray(payload?.choices) && payload.choices.length > 0;
    // Content after a usage report without a stop reason: the answer goes on.
    const goesOn = /^content_block_/.test(String(payload?.type)) && !this._held.some((each) => hasStopReason(each.payload));
    this._held.push({ chunk, payload, isReadable: Boolean(payload) || lines.every((line) => line === '' || line === '[DONE]') });
    // A choice that finishes is not the end: other choices may go on.
    const holds = isDone || (hasChoices ? isLast && reports : !goesOn && (isLast || reports || this._held.length > 1));
    if (!holds) this.release();
  }

  /** A chunk to send as it is. The end of the stream waits for the outcome of the call. */
  marker(chunk: SerializedHttpResponseChunk): void {
    if (this._hold && chunk.done) this._held.push({ chunk, isReadable: true });
    else this._send(chunk);
  }

  /** Send what is held, with `total` in its last usage report, else in the event that ends a Responses answer or has the stop reason of a Messages one, else in an event of its own before the end, unless held data can't be read. */
  release(total?: Tokens, report?: Json): void {
    const held = this._held.splice(0);
    const adds = total && report && held.every(({ isReadable }) => isReadable);
    const lastOf = (holds: (payload?: Json) => unknown) => (adds ? held.filter(({ payload }) => holds(payload)).pop() : undefined);
    const last = lastOf(usageHolder) ?? lastOf((payload) => payload?.type === 'message_delta' || (this._format === 'openai-responses' && isEnd(payload, this._format)));
    if (adds && !last && this._format !== 'openai-responses') {
      const usage = usageOf(total, this._format, usageHolder(report)?.usage);
      const text = this._format === 'openai' ? `data: ${JSON.stringify({ ...report, choices: [], usage })}` : `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: null, stop_sequence: null }, usage })}`;
      this._send({ requestId: this._requestId, data: encoder.encode(`${text}\n\n`), done: false });
    }
    for (const each of held) {
      if (total && each === last && each.payload) {
        const holder: Json = usageHolder(each.payload) ?? (isItem(each.payload.response) ? each.payload.response : each.payload);
        holder.usage = usageOf(total, this._format, holder.usage);
        this._send({ ...each.chunk, data: encoder.encode(withPayload(decoder.decode(each.chunk.data), each.payload)) });
      } else this._send(each.chunk);
    }
  }
}
