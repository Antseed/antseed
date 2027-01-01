/**
 * Parse raw SSE bytes from a streaming response into a structured response
 * object matching the non-streaming format. Handles both OpenAI and Anthropic SSE.
 */

import { parseJsonObject } from '@antseed/api-adapter';
import { readEventData } from '@antseed/node';
import type { RequestFormat } from './tools.js';

export type Item = Record<string, unknown>;

const decoder = new TextDecoder();

export const isItem = (value: unknown): value is Item => typeof value === 'object' && value !== null && !Array.isArray(value);
const listOf = (value: unknown): Item[] => (Array.isArray(value) ? value.filter(isItem) : []);

/** What a line of an event begins with. Buyer and seller also bill a line that is indented. `^` also matches after U+2028 and U+2029, so they are left out: a long run of them would take minutes. */
const INDENT = '^[^\\S\\r\\n\\u2028\\u2029]*';
const FIELD_LINES = new RegExp(`${INDENT}(data|event):([^\\r\\n]*)`, 'gm');
const EVENT_LINES = new RegExp(`${INDENT}event:[^\\r\\n]*(?:\\r\\n?|\\n)`, 'gm');
/** The data lines of an event without their ends, each with its value. */
export const DATA_LINES = new RegExp(`${INDENT}data:([^\\r\\n]*)`, 'gm');
const isDataLine = (line: string): boolean => line.trimStart().startsWith('data:');

export const parseObject = (body: Uint8Array | string): Item | undefined => parseJsonObject(body) ?? undefined;

/**
 * A blank line ends an SSE event. Lines end in CRLF, LF or CR (SSE spec), so
 * match two consecutive line endings in any mix. A CR followed by LF is one
 * CRLF ending, never two.
 */
export const SSE_EVENT_DELIMITER = /(?:\r\n|\n|\r(?!\n))(?:\r\n|\n|\r(?!\n))/;

/** A text in which no line ends with a bare CR, but with LF: buyers released before 0.2.217 read only LF and CRLF. */
export const withLineFeeds = (text: string): string => text.replace(/\r(?!\n)/g, '\n');

/** An SSE event as the loop reads it. */
export interface SseEvent {
  /** The values of its `event:` lines. */
  names: string[];
  /** The values of its `data:` lines. */
  data: string[];
  /** What its data lines say together, without a `[DONE]` next to them. A payload that names no type has the type its event is named. */
  payload?: Item;
  /** The JSON objects in its data, as buyer and seller read them to bill: `payload`, or if there is none, each that is written in lines of its own. */
  payloads: Item[];
  /** What `payloads` leaves out: data that is not JSON, or a text that is no event at all. */
  unreadable: string;
}

/** Whether a data line that can't be read looks like a part of JSON, not like text. */
export const isFragment = (line: string): boolean => line !== '[DONE]' && /[{["]/.test(line);

/** An event's text, and how it reads. */
export interface ReadText { text: string; read: SseEvent }

/** The JSON objects in an event's data lines, each with the indexes of the lines it is written in. */
function objectsIn(data: string[]): { value: Item; lines: number[] }[] {
  const indexes = data.flatMap((line, index) => (line === '' || line === '[DONE]' ? [] : [index]));
  return readEventData(indexes.map((index) => data[index]!)).flatMap(({ value, lines }) => (isItem(value) ? [{ value, lines: lines.map((line) => indexes[line]!) }] : []));
}

export function readEvent(event: string): SseEvent {
  const names: string[] = [];
  const data: string[] = [];
  for (const [, field, value] of event.matchAll(FIELD_LINES)) (field === 'data' ? data : names).push(value!.trim());
  const objects = objectsIn(data);
  const payloads = objects.map(({ value }): Item => ({ ...value, type: typeof value.type === 'string' ? value.type : names.at(-1) }));
  const readable = new Set(objects.flatMap(({ lines }) => lines));
  if (payloads.length === 1 && data.every((line, index) => readable.has(index) || line === '' || line === '[DONE]')) return { names, data, payload: payloads[0]!, payloads, unreadable: '' };
  let index = 0;
  const unreadable = event.replace(DATA_LINES, (line) => (readable.has(index++) ? '' : line));
  return { names, data, payloads, unreadable };
}

/** Whether a payload's type, or an event's name, is that of a failure. */
export const isFailureType = (type: unknown): boolean => /^(error|response\.(failed|cancelled))$/.test(String(type));

/** Whether an event reports a failure in plain text, as a relay does that could not read its upstream's stream to the end. An error that the upstream sends is JSON. */
export function isReadFailure({ names, data }: SseEvent): boolean {
  return names.at(-1) === 'error' && data.length > 0 && readEventData(data).length === 0;
}

/** `event` with `payload` as its data, in one line. Its other lines stay, and a `[DONE]` next to the data follows in an event of its own: readers take an event's data as one JSON value. */
export function withPayload(event: string, payload: Item): string {
  let line = `data: ${JSON.stringify(payload)}`;
  const text = event.replace(new RegExp(`${DATA_LINES.source}(\\r\\n?|\\n|$)`, 'gm'), (_line, _value, eol: string) => {
    const first = line && line + eol;
    line = '';
    return first;
  });
  const eol = /\r\n?|\n/.exec(event)?.[0] ?? '\n';
  return readEvent(event).data.includes('[DONE]') ? `${text}data: [DONE]${eol}${eol}` : text;
}

/** The Responses result an event carries: some upstreams send its fields without a `response` around them. */
export const resultOf = (payload: Item): Item => (isItem(payload.response) ? payload.response : payload);

/**
 * The events in a text without a blank line. It is more than one if the upstream left out the blank lines between them,
 * or wrote JSON next to other text: each JSON object is an event of its own then, so that one can be hidden or changed
 * without the others. Data after a `[DONE]` stays with it: the stream would end before it.
 */
export function separateEvents(event: string): string[] {
  const lines = event.match(/[^\r\n]*(?:\r\n?|\n)|[^\r\n]+$/g) ?? [];
  const data = lines.filter(isDataLine).map((line) => line.trimStart().slice('data:'.length).trim());
  if (data.length < 2) return [event];
  const objects = objectsIn(data);
  if (objects.length === 0) return [event];
  // The data lines that begin a piece: the first of each object, the one after it, and a `[DONE]`.
  const starts = new Set(objects.flatMap(({ lines: written }) => [written[0]!, written.at(-1)! + 1]));
  const inObject = new Set(objects.flatMap(({ lines: written }) => Array.from({ length: written.at(-1)! - written[0]! }, (_, at) => written[0]! + at + 1)));
  data.forEach((line, index) => { if (line === '[DONE]' && !inObject.has(index)) starts.add(index); });
  const begins = (index: number): boolean => index > 0 && index < data.length && starts.has(index) && data[index - 1] !== '[DONE]';
  const pieces: string[] = [];
  let piece = '';
  let hasData = false;
  let index = 0;
  for (const line of lines) {
    // A line that is no data belongs to the data after it.
    if (hasData && begins(index)) {
      pieces.push(piece);
      piece = '';
      hasData = false;
    }
    if (isDataLine(line)) {
      hasData = true;
      index += 1;
    }
    piece += line;
  }
  pieces.push(piece);
  if (pieces.length === 1) return [event];
  // An object without a type has the type its event is named.
  let name = '';
  for (const [at, each] of pieces.entries()) {
    const own = each.match(EVENT_LINES)?.at(-1);
    if (!own && name && readEvent(each).payloads.some(({ type }) => type === undefined)) pieces[at] = name + each;
    name = own ?? name;
  }
  const eol = /\r\n?|\n/.exec(event)![0];
  return pieces.map((each, at) => (at < pieces.length - 1 ? each + eol : each));
}

export interface SseEventBuffer {
  /** The events that `data` completes. */
  push: (data: Uint8Array) => string[];
  /** What is left at the end of the stream. */
  flush: () => string[];
}

/**
 * Re-frame raw network chunks into complete SSE events.
 *
 * Network chunk boundaries don't align with SSE event boundaries, so a chunk
 * can end in the middle of an event. Suppression and message-envelope checks
 * must only ever see (and forward) whole events: buffering partial events
 * across chunks prevents a truncated event from reaching the buyer and a
 * legitimate event tail from being glued to (or dropped with) the next chunk.
 * Events without a blank line between them are taken apart.
 */
export function createSseEventBuffer(): SseEventBuffer {
  const streamDecoder = new TextDecoder();
  let buffer = '';

  function drain(final: boolean): string[] {
    const events: string[] = [];
    for (;;) {
      const match = SSE_EVENT_DELIMITER.exec(buffer);
      if (!match) break;
      const end = match.index + match[0].length;
      // A trailing CR may be the first half of a CRLF split across chunks;
      // wait for the next chunk so its LF stays with this event.
      if (!final && end === buffer.length && buffer.endsWith('\r')) break;
      events.push(buffer.slice(0, end));
      buffer = buffer.slice(end);
    }
    if (final && buffer.length > 0) {
      events.push(buffer);
      buffer = '';
    }
    return events.flatMap(separateEvents);
  }

  return {
    push: (data: Uint8Array): string[] => {
      buffer += streamDecoder.decode(data, { stream: true });
      return drain(false);
    },
    flush: (): string[] => {
      buffer += streamDecoder.decode();
      return drain(true);
    },
  };
}

/** What came of a stream before the failure to read it that a relay added at its end. Undefined if it added none. */
export function beforeReadFailure(body: Uint8Array): Uint8Array | undefined {
  const buffer = createSseEventBuffer();
  const last = [...buffer.push(body), ...buffer.flush()].at(-1);
  return last !== undefined && isReadFailure(readEvent(last)) ? body.subarray(0, body.length - Buffer.byteLength(last)) : undefined;
}

/** The events of a whole stream. */
export const eventsOf = (text: string): SseEvent[] => text.split(SSE_EVENT_DELIMITER).flatMap(separateEvents).map(readEvent);

const payloadsOf = (text: string): Item[] => eventsOf(text).flatMap(({ payloads }) => payloads);

/** Whether a body is an event stream, not JSON or plain text. */
export const isEventStream = (body: Uint8Array): boolean => !parseObject(body) && decoder.decode(body).search(DATA_LINES) >= 0;

/** Tells the choices of a chat stream apart, of which the request asks for `requested`. */
export class ChoiceReader {
  private _hasMany: boolean;
  private _isMissing = false;
  private _isInvalid = false;

  constructor(private readonly _requested = 1) {
    this._hasMany = _requested > 1;
  }

  /** Whether some part of the stream does not say which choice it is of. If there is only one, a part can leave it out. */
  get isUnclear(): boolean {
    return this._isInvalid || (this._isMissing && this._hasMany);
  }

  /** The choices of a chunk. */
  read(chunk: Item): Item[] {
    const choices = Array.isArray(chunk.choices) ? chunk.choices.filter(isItem) : [];
    this._hasMany ||= choices.length > 1;
    for (const choice of choices) {
      this._isMissing ||= choice.index === undefined;
      this._isInvalid ||= choice.index !== undefined && !this.isPlaced(choice);
      this._hasMany ||= this.isPlaced(choice) && choice.index !== 0;
    }
    return choices;
  }

  /** Whether a choice names its index. */
  isPlaced({ index }: Item): boolean {
    return Number.isInteger(index) && (index as number) >= 0;
  }

  /** What a choice is known by: its index, which is 0 if it is left out and the request asks for one. Anything else is a choice of its own. */
  keyOf({ index }: Item): unknown {
    return index === undefined ? (this._requested > 1 ? 'none' : 0) : index;
  }
}

interface ChatToolCall { id: string; type: string; function: { name: string; arguments: string } }

/** A part of a tool call in a chat stream. */
interface ChatCallDelta { index: number; id?: string; type?: string; function?: { name?: string; arguments?: string } }

/** What the parts of a tool call said so far: its first name that is not blank, and whether it has arguments. */
interface KnownCall { name: string; hasArguments: boolean; hasId: boolean; toolCall?: ChatToolCall }

/**
 * Parse OpenAI SSE format into a non-streaming response object.
 *
 * OpenAI SSE lines look like:
 *   data: {"id":"...","choices":[{"delta":{"content":"Hi"}}]}
 *   data: [DONE]
 *
 * Reads one choice, the first that the stream names, and throws if it is not clear what a tool call of it asks for:
 * nothing may run then. That is a part without an index, a call that comes again with another name or after it has
 * arguments, a new id at an index whose last call has no end, or without a name after any call there, a call that comes
 * after its choice ended, and any call if not every part says which of several choices it is of.
 */
function parseOpenAISSE(sseText: string, requestedChoices: number): Record<string, unknown> {
  let id = '';
  let model = '';
  let content = '';
  let finishReason = '';
  const reader = new ChoiceReader(requestedChoices);
  let selected: unknown;
  const toolCalls: ChatToolCall[] = [];
  const byId = new Map<string, KnownCall>();
  const lastAt = new Map<number, KnownCall>();

  const readCall = (tc: ChatCallDelta): void => {
    const { index, id: callId } = tc;
    const name = tc.function?.name ?? '';
    const args = tc.function?.arguments ?? '';
    const isNamed = name.trim() !== '';
    const last = lastAt.get(index);
    const key = `${index} ${callId}`;
    // An id can come after the first part of its call.
    const known = callId ? byId.get(key) ?? (last?.hasId ? undefined : last) : last;
    // Some upstreams send a whole call again.
    if (callId && known?.toolCall?.id === callId && known.name === name && args === known.toolCall.function.arguments && parseObject(args) && !finishReason) return;
    const isOther = isNamed && known !== undefined && known.name !== '' && known.name !== name;
    // More of the last call can come under a new id, also with its name.
    const isMore = callId && !known && last && (!isNamed || (last.hasArguments && !parseObject(last.toolCall?.function.arguments ?? '')));
    if (typeof index !== 'number' || isOther || (callId && known?.hasArguments) || isMore || finishReason) throw new Error(`Tool call ${index} is ambiguous`);
    const call = known ?? { name: '', hasArguments: false, hasId: false };
    if (isNamed) call.name = name;
    call.hasArguments ||= args !== '';
    lastAt.set(index, call);
    if (callId) {
      call.hasId = true;
      byId.set(key, call);
      if (!call.toolCall) toolCalls.push(call.toolCall = { id: callId, type: 'function', function: { name, arguments: args } });
      Object.assign(call.toolCall, { type: tc.type ?? 'function', function: { name, arguments: args } });
    } else if (call.toolCall) call.toolCall.function.arguments += args;
  };

  for (const chunk of payloadsOf(sseText)) {
    if (chunk.id) id = chunk.id as string;
    if (chunk.model) model = chunk.model as string;

    for (const choice of reader.read(chunk) as { index?: number; delta?: Record<string, unknown>; finish_reason?: string }[]) {
      selected ??= reader.keyOf(choice);
      if (reader.keyOf(choice) !== selected) continue;
      if (typeof choice.delta?.content === 'string') content += choice.delta.content;
      (choice.delta?.tool_calls as ChatCallDelta[] | undefined)?.forEach(readCall);
      if (choice.finish_reason) finishReason = choice.finish_reason;
    }
  }
  if (toolCalls.length > 0 && reader.isUnclear) throw new Error('The choice of a tool call is ambiguous');

  const message: Record<string, unknown> = { role: 'assistant' };
  if (toolCalls.length > 0) {
    message.content = content || null;
    message.tool_calls = toolCalls;
  } else {
    message.content = content;
  }

  return {
    id,
    model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
  };
}

/** The Messages calls that a stream ended with their arguments written out, also if these are `{}`: nothing of them is cut off. */
const writtenOut = new WeakSet<object>();
export const isWrittenOut = (block: object): boolean => writtenOut.has(block);

/**
 * Parse Anthropic SSE format into a non-streaming response object.
 *
 * Anthropic SSE uses event types:
 *   event: content_block_start / content_block_delta / content_block_stop
 *   event: message_delta / message_stop
 */
function parseAnthropicSSE(sseText: string): Record<string, unknown> {
  let id = '';
  let model = '';
  let stopReason = '';
  const contentBlocks: Record<string, unknown>[] = [];

  // Track in-progress blocks by index
  const blockBuilders: Map<number, Record<string, unknown>> = new Map();

  for (const data of payloadsOf(sseText)) {
    const event = data.type;
    if (event === 'message_start') {
      const msg = data.message as Record<string, unknown> | undefined;
      if (msg) {
        if (msg.id) id = msg.id as string;
        if (msg.model) model = msg.model as string;
      }
    } else if (event === 'content_block_start') {
      const idx = data.index as number;
      const block = data.content_block as Record<string, unknown>;
      if (block) {
        blockBuilders.set(idx, { ...block });
      }
    } else if (event === 'content_block_delta') {
      const idx = data.index as number;
      const delta = data.delta as Record<string, unknown> | undefined;
      const builder = blockBuilders.get(idx);
      if (delta && builder) {
        if (delta.type === 'text_delta' && typeof delta.text === 'string') {
          builder.text = ((builder.text as string) ?? '') + delta.text;
        } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
          builder.input_json = ((builder.input_json as string) ?? '') + delta.partial_json;
        }
      }
    } else if (event === 'content_block_stop') {
      const idx = data.index as number;
      const builder = blockBuilders.get(idx);
      if (builder) {
        // For tool_use blocks, parse the accumulated input JSON
        if (builder.type === 'tool_use' && typeof builder.input_json === 'string') {
          // Arguments that can't be read stay a text. An empty one stands for no arguments.
          builder.input = builder.input_json === '' ? {} : parseObject(builder.input_json) ?? builder.input_json;
          if (builder.input_json !== '' && isItem(builder.input)) writtenOut.add(builder);
          delete builder.input_json;
        }
        contentBlocks[idx] = builder;
        blockBuilders.delete(idx);
      }
    } else if (event === 'message_delta') {
      const delta = data.delta as Record<string, unknown> | undefined;
      if (delta?.stop_reason) stopReason = delta.stop_reason as string;
    }
  }

  // A tool call whose block did not end is cut off, so its arguments stay a text too.
  for (const [idx, { input_json: input = '', ...block }] of blockBuilders) {
    if (block.type === 'tool_use') contentBlocks[idx] = { ...block, input };
  }

  return {
    id,
    model,
    type: 'message',
    role: 'assistant',
    content: contentBlocks.filter(Boolean),
    stop_reason: stopReason,
  };
}

/**
 * Parse OpenAI Responses API SSE format into a non-streaming response object.
 *
 * Responses SSE uses named events:
 *   event: response.created / response.output_item.added /
 *          response.output_text.delta / response.function_call_arguments.delta /
 *          response.output_item.done / response.completed
 */
function parseOpenAIResponsesSSE(sseText: string): Record<string, unknown> {
  let id = '';
  let model = '';
  // Without the event that ends the answer, nothing says that it is complete.
  let status = 'in_progress';
  const outputItems: Record<string, unknown>[] = [];

  // Track in-progress output items by index
  const builders: Map<number, Record<string, unknown>> = new Map();

  for (const data of payloadsOf(sseText)) {
    const event = data.type;
    if (event === 'response.created' || event === 'response.completed' || event === 'response.incomplete') {
      const response = resultOf(data);
      if (response.id) id = response.id as string;
      if (response.model) model = response.model as string;
      if (event !== 'response.created') status = (response.status as string | undefined) || event.slice('response.'.length);
      // The output of the event that ends the answer is the whole output. Without one, the item events tell it.
      const output = listOf(response.output);
      if (event !== 'response.created' && output.length > 0) return { ...response, output, status };
    } else if (event === 'response.output_item.added') {
      const idx = data.output_index as number;
      const item = data.item as Record<string, unknown>;
      if (item) {
        builders.set(idx, { ...item });
      }
    } else if (event === 'response.output_text.delta') {
      const idx = data.output_index as number;
      const builder = builders.get(idx);
      if (builder && typeof data.delta === 'string') {
        // Accumulate text in the message's content part
        const content = builder.content as { type: string; text: string }[] | undefined;
        if (content && content.length > 0) {
          const part = content[content.length - 1]!;
          part.text = (part.text ?? '') + data.delta;
        }
      }
    } else if (event === 'response.content_part.added') {
      const idx = data.output_index as number;
      const builder = builders.get(idx);
      const part = data.part as Record<string, unknown>;
      if (builder && part) {
        if (!Array.isArray(builder.content)) builder.content = [];
        (builder.content as unknown[]).push({ ...part });
      }
    } else if (event === 'response.function_call_arguments.delta') {
      const idx = data.output_index as number;
      const builder = builders.get(idx);
      if (builder && typeof data.delta === 'string') {
        builder.arguments = ((builder.arguments as string) ?? '') + data.delta;
      }
    } else if (event === 'response.output_item.done') {
      const idx = data.output_index as number;
      const item = data.item as Record<string, unknown>;
      if (item) {
        outputItems[idx] = item;
        builders.delete(idx);
      }
    }
  }

  // Fill in any remaining builders that didn't get a done event
  for (const [idx, builder] of builders) {
    if (!outputItems[idx]) outputItems[idx] = { status: 'in_progress', ...builder };
  }

  return {
    id,
    object: 'response',
    model,
    output: outputItems.filter(Boolean),
    status,
  };
}

/**
 * Parse raw SSE bytes into a structured response object.
 */
export function parseSSEResponse(
  sseBytes: Uint8Array,
  format: RequestFormat,
  requestedChoices = 1,
): Record<string, unknown> {
  // SSE lines may end in CRLF, LF or CR; normalize so the parsers can split on LF.
  const text = decoder.decode(sseBytes).replace(/\r\n?/g, '\n');

  // If the body looks like plain JSON (no SSE markers), parse it directly.
  // This handles cases where the provider returns a non-streaming response
  // from a streaming endpoint (e.g. error responses, or testing mocks).
  if (!text.split('\n').some(l => l.startsWith('data: ') || l.startsWith('event: '))) {
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      // Fall through to SSE parsing
    }
  }

  if (format === 'openai-responses') return parseOpenAIResponsesSSE(text);
  return format === 'openai' ? parseOpenAISSE(text, requestedChoices) : parseAnthropicSSE(text);
}

/** An event with its type and payload, as the streams of every format write it. A chat event has no type. */
export const eventText = (type: string | null, data: Item): string => `${type ? `event: ${type}\n` : ''}data: ${JSON.stringify(type ? { type, ...data } : data)}\n\n`;

/** The event that ends a stream of the format with a failure. It does not say what the upstream answered. */
export function failureEvent(format: RequestFormat): string {
  const error = { type: 'api_error', code: 'server_error', message: 'The model call failed' };
  if (format === 'openai') return eventText(null, { error });
  return format === 'anthropic' ? eventText('error', { error }) : eventText('response.failed', { sequence_number: 0, response: { object: 'response', status: 'failed', error, output: [] } });
}

type AnswerEvent = [type: string | null, data: Item];

function chatAnswerEvents({ id, created, model, service_tier, system_fingerprint, choices: answers, usage }: Item): AnswerEvent[] {
  const chunk = { id, object: 'chat.completion.chunk', created, model, service_tier, system_fingerprint };
  const choices = listOf(answers);
  const deltas = choices.map(({ message, ...choice }) => {
    const { tool_calls, ...delta } = isItem(message) ? message : {};
    // A delta's content is text only, a message's can be a list of parts.
    if (Array.isArray(delta.content)) delta.content = listOf(delta.content).map((part) => (part.type === 'text' || part.type === 'refusal' ? part[part.type] : '')).filter((part) => typeof part === 'string').join('');
    const calls = listOf(tool_calls).map((call, index) => ({ ...call, index }));
    return { ...choice, delta: { ...delta, ...(calls.length > 0 ? { tool_calls: calls } : {}) }, finish_reason: null };
  });
  return [
    [null, { ...chunk, choices: deltas }],
    [null, { ...chunk, choices: choices.map(({ index, finish_reason }) => ({ index, delta: {}, finish_reason })) }],
    ...(usage ? [[null, { ...chunk, choices: [], usage }] satisfies AnswerEvent] : []),
  ];
}

function responsesAnswerEvents({ id, created_at, model, status = 'completed', incomplete_details, service_tier, output: items, output_text, usage }: Item, opens: boolean): AnswerEvent[] {
  const output = listOf(items);
  const events = output.flatMap((item, output_index): AnswerEvent[] => {
    const at = { item_id: item.id, output_index };
    const isCall = item.type === 'function_call';
    const isMessage = item.type === 'message';
    return [
      ['response.output_item.added', { output_index, item: { ...item, ...(isCall ? { status: 'in_progress', arguments: '' } : isMessage ? { status: 'in_progress', content: [] } : {}) } }],
      ...(isCall ? [
        ['response.function_call_arguments.delta', { ...at, delta: item.arguments }],
        ['response.function_call_arguments.done', { ...at, name: item.name, arguments: item.arguments }],
      ] satisfies AnswerEvent[] : []),
      ...(isMessage ? listOf(item.content) : []).flatMap((part, content_index): AnswerEvent[] => {
        const [name, field] = part.type === 'refusal' ? ['refusal', 'refusal'] : ['output_text', 'text'];
        return [
          ['response.content_part.added', { ...at, content_index, part: { ...part, [field]: '' } }],
          [`response.${name}.delta`, { ...at, content_index, delta: part[field] }],
          [`response.${name}.done`, { ...at, content_index, [field]: part[field] }],
          ['response.content_part.done', { ...at, content_index, part }],
        ];
      }),
      ['response.output_item.done', { output_index, item }],
    ];
  });
  const response = { id, object: 'response', created_at, model };
  return [
    ...(opens ? [['response.created', { response: { ...response, status: 'in_progress', output: [] } }] satisfies AnswerEvent] : []),
    ...events,
    [`response.${String(status)}`, { response: { ...response, status, incomplete_details, service_tier, output, output_text, usage } }],
  ];
}

function messagesAnswerEvents({ id, model, content, stop_reason, stop_sequence, usage }: Item, opens: boolean): AnswerEvent[] {
  const start = { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, ...(isItem(usage) ? usage : {}), output_tokens: 0 } };
  // A text as the content is short for one block of text.
  const blocks = typeof content === 'string' && content !== '' ? [{ type: 'text', text: content }] : listOf(content);
  const events = blocks.flatMap((block: Item, index): AnswerEvent[] => {
    const empty: Item = block.type === 'tool_use' ? { input: {} } : block.type === 'text' ? { text: '' } : block.type === 'thinking' ? { thinking: '', signature: '' } : {};
    const deltas = ['text', 'thinking', 'signature'].filter((field) => field in empty && typeof block[field] === 'string').map((field) => ({ type: `${field}_delta`, [field]: block[field] }));
    if (empty.input) deltas.push({ type: 'input_json_delta', partial_json: JSON.stringify(block.input ?? {}) });
    return [
      ['content_block_start', { index, content_block: { ...block, ...empty } }],
      ...deltas.map((delta): AnswerEvent => ['content_block_delta', { index, delta }]),
      ['content_block_stop', { index }],
    ];
  });
  return [
    ...(opens ? [['message_start', { message: start }] satisfies AnswerEvent] : []),
    ...events,
    ['message_delta', { delta: { stop_reason: stop_reason ?? 'end_turn', stop_sequence: stop_sequence ?? null }, usage: usage ?? { output_tokens: 0 } }],
    ['message_stop', {}],
  ];
}

/**
 * A JSON answer as the events of a stream whose headers were sent. `opens` adds the event a Messages or Responses stream
 * starts with, for a buyer that did not get one yet. Of the answer itself only named fields are taken, because it can
 * repeat the request.
 */
export function answerEvents(answer: Item, format: RequestFormat, opens: boolean): string {
  if (format === 'openai') return `${chatAnswerEvents(answer).map(([type, data]) => eventText(type, data)).join('')}data: [DONE]\n\n`;
  if (format === 'anthropic') return messagesAnswerEvents(answer, opens).map(([type, data]) => eventText(type, data)).join('');
  return responsesAnswerEvents(answer, opens).map(([type, data], sequence_number) => eventText(type, { sequence_number, ...data })).join('');
}
