import { extractUsage, parseJsonObject, saysItFailed, type ServiceApiProtocol } from '@antseed/api-adapter';
import { usageForBilling, type ProviderStreamCallbacks, type SerializedHttpResponse, type SerializedHttpResponseChunk } from '@antseed/node';
import { answerEvents, failureEvent, parseSSEResponse, SSE_EVENT_DELIMITER } from './sse-parser.js';
import { inspectResponse, isInternal, stripInternalToolCalls, TOOL_PREFIX, type RequestFormat } from './tools.js';

type Json = Record<string, unknown>;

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

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

const parseObject = (body: Uint8Array | string): Json | undefined => parseJsonObject(body) ?? undefined;

/** The values of an SSE event's `data:` or `event:` lines. */
const fields = (event: string, name: 'data' | 'event'): string[] =>
  [...event.matchAll(/^(data|event):([^\r\n]*)/gm)].filter((line) => line[1] === name).map((line) => line[2]!.trim());

/** An SSE event's payload, without a `[DONE]` next to it. One that names no type has the type its event is named. */
const payloadOf = (event: string): Json | undefined => {
  const payload = parseObject(fields(event, 'data').filter((line) => line !== '[DONE]').join('\n'));
  return payload && { ...payload, type: typeof payload.type === 'string' ? payload.type : fields(event, 'event').pop() };
};

/** The events in a text without a blank line: more than one if the upstream left out the blank lines between them, so that each data line is a payload of its own. A payload after a `[DONE]` stays with it: the stream would end before it. */
export function separateEvents(event: string): string[] {
  const data = fields(event, 'data');
  if (data.length < 2 || (payloadOf(event) && data.at(-1) !== '[DONE]') || !data.every((line) => line === '[DONE]' || parseObject(line))) return [event];
  const eol = /\r\n?|\n/.exec(event)![0];
  const events = event.split(/(?<=^data:[^\r\n]*(?:\r\n?|\n))(?=.)/m);
  return events.map((each, index) => (index < events.length - 1 ? each + eol : each));
}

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
  const { output } = isObject(payload.response) ? payload.response : payload;
  // Any event of a call can be the first that names the tool.
  return [payload, payload.item, ...(Array.isArray(output) ? output : [])].some((item) => isObject(item) && isInternal(item));
}

/** An event of a Responses stream that repeats the request, with the buyer's own `instructions` and without the agent's tools. Any other stays as it is. */
export function withoutAgentRequest(event: string, instructions: unknown): string {
  const payload = payloadOf(event);
  const response = isObject(payload?.response) ? payload.response : payload;
  if (!payload || !response) return event;
  const tools = Array.isArray(response.tools) ? response.tools.filter((tool) => !(isObject(tool) && isInternal(tool))) : undefined;
  const repeatsTools = tools !== undefined && tools.length < (response.tools as unknown[]).length;
  const repeatsPrompt = Boolean(response.instructions) && response.instructions !== instructions;
  if (repeatsTools) response.tools = tools;
  if (repeatsPrompt) response.instructions = instructions ?? null;
  return repeatsTools || repeatsPrompt ? withPayload(event, payload) : event;
}

/** Whether an SSE event opens an answer, by its own name or type: its text can quote either. */
export const isStart = (event: string): boolean => [fields(event, 'event').pop(), payloadOf(event)?.type].some((type) => type === 'message_start' || type === 'response.created');

/** Whether an event that was sent is more than the opening of an answer, so that no other answer can follow it. */
export function hasContent(event: string): boolean {
  if (fields(event, 'data').every((line) => line === '')) return false;
  const payload = payloadOf(event);
  if (!payload || payload.error) return true;
  // A chat stream opens with a chunk that has only a role.
  if (Array.isArray(payload.choices)) return payload.choices.some((choice) => isObject(choice) && (isReason(choice.finish_reason) || Object.entries(choice.delta ?? {}).some(([name, value]) => name !== 'role' && value !== null && value !== '')));
  return !/^(ping|message_start|response\.(created|queued|in_progress))$/.test(String(payload.type));
}

/** Whether a payload's type, or an event's name, is that of a failure. */
const isFailureType = (type: unknown): boolean => /^(error|response\.(failed|cancelled))$/.test(String(type));

/** Whether a chat choice finishes with an error, which some upstreams send in place of an error event. */
const hasFailedChoice = (payload: Json | undefined): boolean => Array.isArray(payload?.choices) && payload.choices.some((choice) => isObject(choice) && choice.finish_reason === 'error');

/** Whether a stream event's payload reports a failure. */
const isFailure = (payload: Json | undefined): boolean => Boolean(payload?.error) || isFailureType(payload?.type) || hasFailedChoice(payload);

/** Whether a Responses result is final. One that names no status counts as final. */
const isFinal = (result: Json): boolean => /^(completed|incomplete)$/.test(String(result.status ?? 'completed'));

const isReason = (reason: unknown): boolean => typeof reason === 'string' && reason !== '';

/** Whether an event's payload says that the answer reached its end. */
function isEnd(payload: Json | undefined, format: RequestFormat): boolean {
  if (format === 'anthropic') return payload?.type === 'message_stop';
  if (format === 'openai-responses') return (payload?.type === 'response.completed' || payload?.type === 'response.incomplete') && isObject(payload.response) && isFinal(payload.response);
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
  const choices = payloads.flatMap((payload) => (Array.isArray(payload.choices) ? payload.choices.filter(isObject) : []));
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

/** The output of one request that every released buyer pays for: `boundedUsage` in `packages/buyer-core/src/estimated-usage.ts` counts four times the request's limit, or this default. A total above it would leave the seller unpaid and its next requests refused. */
const PAID_OUTPUT_LIMITS = 4;
const DEFAULT_OUTPUT_LIMIT = 128_000;
function paidOutput(requestBody: Uint8Array): number {
  const request = parseObject(requestBody);
  const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : 0);
  const chatLimit = Math.max(count(request?.max_completion_tokens), count(request?.max_tokens)) * Math.max(1, count(request?.n));
  return (count(request?.max_output_tokens) || chatLimit || DEFAULT_OUTPUT_LIMIT) * PAID_OUTPUT_LIMITS;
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
 * the calls, each read with the function buyer and seller bill by. One call that did not complete or reported no
 * usage switches the sum off, and so does an answer the loop hides: the bytes then stay as the upstream sent them.
 * The sum has no more output than a buyer pays for on one request.
 */
export class LoopUsage {
  private _sum: Tokens | undefined = { fresh: 0, written: 0, cached: 0, output: 0, reasoning: 0 };
  calls = 0;
  private readonly _maxOutput: number;

  constructor(private readonly _format: RequestFormat, buyerRequestBody: Uint8Array) {
    this._maxOutput = paidOutput(buyerRequestBody);
  }

  /** Count a call. Returns the payload with its last usage report. */
  add(requestBody: Uint8Array, response: SerializedHttpResponse): Json | undefined {
    this.calls += 1;
    const sum = this._sum;
    this._sum = undefined;
    const text = decoder.decode(response.body);
    const payloads = sum && completedCall(response.statusCode, text, this._format);
    if (!payloads) return undefined;
    const { usage } = usageForBilling(requestBody, response);
    // The parts of a billed count are in the report it comes from. Messages itemises cache writes, billed as fresh input.
    const reportsOf = (count: 'inputTokens' | 'outputTokens'): Json[] => payloads.map((payload) => usageHolder(payload)?.usage).filter(isObject)
      .filter((each) => each.estimated !== true && extractUsage({ usage: each })[count] === usage[count]);
    const written = Math.min(usage.freshInputTokens, Math.max(0, Number.parseInt(String(reportsOf('inputTokens').pop()?.cache_creation_input_tokens), 10) || 0));
    const [details, count] = REASONING[this._format];
    const reasoning = Math.floor(reportsOf('outputTokens').map((each) => (each[details] as Json | undefined)?.[count])
      .filter((each): each is number => typeof each === 'number' && each >= 0).pop() ?? NaN);
    const output = Math.min(this._maxOutput, sum.output + usage.outputTokens);
    this._sum = { fresh: sum.fresh + usage.freshInputTokens, written: sum.written + written, cached: sum.cached + usage.cachedInputTokens, output, reasoning: Math.min(output, sum.reasoning + reasoning) };
    return payloads.filter(usageHolder).pop();
  }

  /** Count the call that ends a loop, and put the sum in the end of its stream or in the JSON answer, which loses its calls of the agent's tools. There is no sum if the answer `isHidden` or only calls those. A stream returns what was forwarded. */
  finish(requestBody: Uint8Array, response: SerializedHttpResponse, end?: AnswerEnd, isHidden = false): SerializedHttpResponse {
    const report = this.calls > 0 && !isHidden && isAnswer(response.body, this._format) ? this.add(requestBody, response) : (this._sum = undefined);
    const answer = parseObject(response.body);
    const json = answer && stripInternalToolCalls(answer, this._format);
    // A stream the provider returned without sending it stays as it is.
    end?.release(json || !end.isUsed ? undefined : this._sum, report);
    if (end?.isUsed && end.sent.length > 0) return { ...response, body: Buffer.concat(end.sent) };
    if (!json) return response;
    const holder = usageHolder(json);
    if (this._sum && holder) holder.usage = usageOf(this._sum, this._format, holder.usage);
    else if (json === answer) return response;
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
  /** Whether the buyer got more of this call than the opening of an answer. */
  hasContent = false;
  /** The start of a call that answers in JSON. It waits with its body for the outcome: the body can call the agent's tools, and a stream may have begun. */
  jsonStart?: SerializedHttpResponse;

  constructor(
    private readonly _requestId: string,
    private readonly _callbacks: ProviderStreamCallbacks,
    private readonly _format: RequestFormat,
    private readonly _hold: boolean,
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

  event(event: string): void {
    const chunk = { requestId: this._requestId, data: encoder.encode(event), done: false };
    if (!this._hold) return this._send(chunk);
    const lines = fields(event, 'data');
    const isDone = lines.includes('[DONE]');
    const payload = payloadOf(event);
    // A Messages stop reason comes with the last usage report, before the end.
    const hasStopReason = (each?: Json): boolean => isObject(each?.delta) && isReason(each.delta.stop_reason);
    const isLast = isEnd(payload, this._format) || hasStopReason(payload);
    const reports = isObject(payload?.usage) && (this._format === 'openai' || payload.type === 'message_delta');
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
        const holder: Json = usageHolder(each.payload) ?? (isObject(each.payload.response) ? each.payload.response : each.payload);
        holder.usage = usageOf(total, this._format, holder.usage);
        this._send({ ...each.chunk, data: encoder.encode(withPayload(decoder.decode(each.chunk.data), each.payload)) });
      } else this._send(each.chunk);
    }
  }
}
