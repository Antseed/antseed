/**
 * Give the buyer back their own request fields in an OpenAI Responses answer.
 *
 * A Response object echoes the request it answers. The upstream got the request
 * the agent augmented (`injectSystemPrompt`, `injectTools`), so the echoed
 * `instructions` and `tools` are not the ones the buyer sent.
 *
 * Only what is recognized goes out: JSON is parsed, restored and written anew,
 * and any other text has to be a known kind of line.
 */

import { SSE_LINE_END } from './sse-parser.js';
import { MARKER_TEXT } from './system-prompt.js';
import { TOOL_PREFIX } from './tools.js';

type JsonObject = Record<string, unknown>;

/** One blank line or more, between two events. */
const BLANK_LINES = new RegExp(`(?:${SSE_LINE_END.source}){2,}`);

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInternalTool(tool: unknown): boolean {
  if (!isJsonObject(tool)) return false;
  const names = [tool.name, isJsonObject(tool.function) ? tool.function.name : undefined];
  return names.some(name => typeof name === 'string' && name.startsWith(TOOL_PREFIX));
}

/** Whether a value defines one of the agent's tools. The loop still has to see the calls of them. */
function isInternalDefinition(value: unknown): boolean {
  return isInternalTool(value) && isJsonObject(value)
    && (value.type === undefined || value.type === 'function' || 'description' in value || 'parameters' in value);
}

/** The tool calls the agent answered itself: their ids and what they returned. */
interface InternalCalls {
  ids: Set<string>;
  outputs: Set<unknown>;
}

function isInternalCall(item: unknown): item is JsonObject {
  return isJsonObject(item) && item.type === 'function_call' && isInternalTool(item);
}

function isInternalOutput(item: unknown, calls: InternalCalls): item is JsonObject {
  return isJsonObject(item) && item.type === 'function_call_output'
    && typeof item.call_id === 'string' && calls.ids.has(item.call_id);
}

/** Whether a value is a tool call or its result, whoever's it is. */
function isToolItem(item: unknown): item is JsonObject {
  return isJsonObject(item) && (item.type === 'function_call' || item.type === 'function_call_output');
}

function isInternalItem(item: unknown, calls: InternalCalls): boolean {
  return isInternalCall(item) || isInternalOutput(item, calls);
}

/** Add the agent's own calls in a list of input items. */
function addInternalCalls(items: unknown[], calls: InternalCalls): void {
  for (const item of items) if (isInternalCall(item) && typeof item.call_id === 'string' && item.call_id !== '') calls.ids.add(item.call_id);
  for (const item of items) if (isInternalOutput(item, calls) && item.output !== '') calls.outputs.add(item.output);
}

/** What restoring an answer needs to know of the request it answers. */
export interface AnsweredRequest {
  /** The `instructions` the buyer sent, if any. */
  buyerInstructions: unknown;
  /** The agent's own calls in the request. */
  internalCalls: () => InternalCalls;
}

/** Describe a request to the upstream. Its body is read only if an answer echoes tool results. */
export function answeredRequest(buyerInstructions: unknown, readBody: () => string): AnsweredRequest {
  let calls: InternalCalls | undefined;
  return {
    buyerInstructions,
    internalCalls: () => {
      if (!calls) {
        calls = { ids: new Set(), outputs: new Set() };
        const body = parseJson(readBody());
        if (isJsonObject(body) && Array.isArray(body.input)) addInternalCalls(body.input, calls);
      }
      return calls;
    },
  };
}

/** Whether a string in an echoed request or an error holds something of the agent's. */
function isPrivateText(text: string, calls: InternalCalls): boolean {
  return text.includes(MARKER_TEXT) || text.includes(TOOL_PREFIX) || calls.outputs.has(text)
    || [...calls.ids].some(id => text.includes(id));
}

/**
 * What a value is part of: a Response object, an echoed request (an error may
 * hold one at any depth), a list of tools, one tool, what the model wrote, or
 * anything else.
 */
type Place = 'response' | 'request' | 'tools' | 'tool' | 'output' | 'other';

const ERROR_FIELDS = new Set(['error', 'errors', 'detail', 'details', 'message']);
const OUTPUT_FIELDS = new Set(['output', 'output_text', 'item', 'part', 'delta', 'text', 'arguments']);

function placeOf(key: string, parent: Place): Place {
  if (parent === 'request') return 'request'; // Also under `response`: a client's error holds the answer it got.
  if (parent === 'tool' || parent === 'output') return parent; // The buyer's schemas and the model's words use any names.
  if (key === 'response') return 'response';
  if (ERROR_FIELDS.has(key)) return 'request';
  return parent === 'response' && OUTPUT_FIELDS.has(key) ? 'output' : 'other';
}

/**
 * Add the agent's own calls that a payload echoes. Done before anything is
 * restored, because text that names a call may come before the call.
 */
function addEchoedCalls(payload: object, request: AnsweredRequest): void {
  const items: JsonObject[] = [];
  const stack: { value: object; place: Place }[] = [{ value: payload, place: 'response' }];
  for (let next = stack.pop(); next; next = stack.pop()) {
    const { value, place } = next;
    if (isToolItem(value)) items.push(value);
    for (const [key, field] of Object.entries(value)) {
      const fieldPlace = Array.isArray(value) ? place : placeOf(key, place);
      // The loop still has to see the calls the model makes.
      if (isContainer(field) && fieldPlace !== 'output') stack.push({ value: field, place: fieldPlace });
    }
  }
  if (items.length > 0) addInternalCalls(items, request.internalCalls());
}

/**
 * Copy a payload with the buyer's fields in every Response object and echoed
 * request in it, and without the agent's own tool calls and their results.
 * Fields the upstream did not echo stay absent (or null). Walks with its own
 * stack, because the upstream decides how deep the payload is.
 */
function restoreFields(payload: object, request: AnsweredRequest): unknown {
  addEchoedCalls(payload, request);
  const root: { payload: unknown } = { payload: null };
  const stack: { value: unknown; place: Place; target: object; key: string | number }[] = [
    { value: payload, place: 'response', target: root, key: 'payload' },
  ];
  for (let next = stack.pop(); next; next = stack.pop()) {
    const { value, place } = next;
    const target = next.target as Record<string | number, unknown>;
    if (Array.isArray(value)) {
      const isEcho = place !== 'output' && value.some(isToolItem);
      const items = value.filter(item => !(place === 'tools' ? isInternalTool(item) : isInternalDefinition(item))
        && !(isEcho && isInternalItem(item, request.internalCalls())));
      const copy: unknown[] = new Array<unknown>(items.length).fill(null);
      target[next.key] = copy;
      items.forEach((item, key) => stack.push({ value: item, place, target: copy, key }));
    } else if (isJsonObject(value)) {
      if (isInternalDefinition(value)) continue; // Stays null.
      if (place !== 'output' && isToolItem(value) && isInternalItem(value, request.internalCalls())) continue;
      const own: Place = place === 'tools' ? 'tool' : place;
      const echoesRequest = own === 'response' || own === 'request' || (own !== 'tool' && value.object === 'response');
      // Every key first, so they keep their order.
      const copy = Object.fromEntries(Object.keys(value).map((key): [string, unknown] => [key, null]));
      target[next.key] = copy;
      for (const [key, field] of Object.entries(value)) {
        if (field === null) continue;
        const isInjected = typeof field === 'string' && field.includes(MARKER_TEXT);
        if (key === 'instructions' && (echoesRequest || isInjected)) copy[key] = request.buyerInstructions ?? null; // Null when the buyer sent none.
        else if (echoesRequest && key === 'tools') {
          if (Array.isArray(field)) stack.push({ value: field, place: 'tools', target: copy, key });
          else copy[key] = [];
        } else stack.push({ value: field, place: placeOf(key, own), target: copy, key });
      }
    } else {
      const isPrivate = typeof value === 'string' && (place === 'request'
        ? isPrivateText(value, request.internalCalls())
        : place !== 'output' && value.includes(MARKER_TEXT));
      target[next.key] = isPrivate ? '' : value;
    }
  }
  return root.payload;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isContainer(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

/**
 * A parsed object or list with the buyer's fields, or null if nothing of it is
 * left or it is too deep to write. Always written anew: the text may repeat a
 * key, and parsing keeps only the last.
 */
function writeRestored(payload: object, request: AnsweredRequest): string | null {
  const restored = restoreFields(payload, request);
  try {
    return restored === null ? null : JSON.stringify(restored);
  } catch {
    return null;
  }
}

/** Restore the buyer's fields in text that is one JSON object or list; null for any other text. */
export function restoreJson(text: string, request: AnsweredRequest): string | null {
  const payload = parseJson(text);
  return isContainer(payload) ? writeRestored(payload, request) : null;
}

/**
 * Whether text starts as a JSON object or a list, unlike `[DONE]` or `[504] Bad
 * gateway`; undefined if it is too short to tell. A list of one number or
 * literal counts as text, because it holds nothing to restore.
 */
function startsJson(text: string): boolean | undefined {
  const start = text.trimStart();
  if (start === '') return undefined;
  if (start[0] !== '[') return start[0] === '{';
  const first = start.slice(1).trimStart();
  if (first === '' || first === '-' || ['true', 'false', 'null'].some(word => word.startsWith(first))) return undefined;
  if (/^[[{"]/.test(first)) return true;
  const value = /^(?:-?\d[\d.eE+-]*|true|false|null)\s*/.exec(first)?.[0];
  if (value === undefined) return false;
  return value.length === first.length ? undefined : first[value.length] === ',';
}

/** Whether text starts as a page of markup; undefined if it is too short to tell. */
function startsMarkup(text: string): boolean | undefined {
  const start = text.trimStart().toLowerCase();
  if (/^<(?:!doctype|html|\?xml)\b/.test(start)) return true;
  return ['<!doctype', '<html', '<?xml'].some(tag => tag.startsWith(start)) ? undefined : false;
}

/**
 * Whether a body starts as JSON or a page of markup, in which a blank line ends
 * nothing; undefined if it is too short to tell.
 */
export function startsWholeBody(text: string): boolean | undefined {
  const isMarkup = startsMarkup(text);
  return isMarkup === false ? startsJson(text) : isMarkup;
}

/** Whether a `data:` line starts a JSON object or list, which may go on in the next lines. */
function opensJson(text: string): boolean {
  if (startsJson(text) ?? text.trim() !== '') return true;
  return text.trimStart().startsWith('[') && isContainer(parseJson(text));
}

/** Whether text may be a piece of JSON, unlike `ping`. */
function isJsonPiece(text: string): boolean {
  return /["\\]|^\s*[[\]{},:]/.test(text) || isMessageJsonPiece(text);
}

/**
 * Whether a message is a piece of JSON: it starts or ends as one, or holds a key
 * or an escape. It may quote something, or list it in brackets.
 */
function isMessageJsonPiece(text: string): boolean {
  return /^\s*["{}\],:]|"\s*:|\\(?:["\\/bfnrt]|u[0-9a-f]{4})/i.test(text)
    || /["\]}]\s*\}|\}\s*\]|^[^[]*"\s*\]|"\s*,\s*$/.test(text);
}

/** Whether a body that is neither JSON, markup nor SSE is plain words that can go out. */
function isPlainText(text: string): boolean {
  return !namesAgent(text) && !startsJson(text) && !text.split(SSE_LINE_END).some(isMessageJsonPiece);
}

/** Whether text names the agent's prompt marker or one of its tools. */
function namesAgent(text: string): boolean {
  return /antseed[-_]/i.test(text);
}

/** Whether a line is an SSE field or comment. Clients ignore any other line. */
export function isSseLine(line: string): boolean {
  return /^(?:(?:data|event|id|retry)(?::|$)|:)/.test(line);
}

/** Whether a comment, `id:` or `retry:` line is a piece of JSON, like the value of a key on the line before. */
function isCommentJsonPiece(line: string): boolean {
  const value = line.slice(line.indexOf(':') + 1);
  return /^(?:id|retry)?:/.test(line) && (isMessageJsonPiece(value) || opensJson(value));
}

/** Whether a line that is not `data:` or `event:` holds a piece of JSON or something of the agent's. */
function isPieceBesideData(line: string): boolean {
  return namesAgent(line) || (isSseLine(line) ? isCommentJsonPiece(line) : isJsonPiece(line));
}

/** Whether an `event:` name says the answer failed. */
function isFailure(name: string | undefined): boolean {
  return name === 'error' || name === 'response.failed';
}

/** The name in an `event:` line, or undefined if the line is another one or its value is no name. */
function eventName(line: string): string | undefined {
  return /^event:\s*([\w.-]+)\s*$/.exec(line)?.[1];
}

/** Whether a payload is a whole one, not a piece of a payload that broke off. */
function isWholePayload(payload: unknown): boolean {
  if (!isJsonObject(payload)) return false;
  const { type, object, error } = payload;
  return (typeof type === 'string' && (type.startsWith('response.') || type === 'error'))
    || object === 'response' || isJsonObject(error);
}

/** A JSON object or list read line by line, up to the line that closes it. */
class OpenJson {
  private readonly _lines: string[] = [];
  private _depth = 0;
  private _last = '';

  /** `firstIndex` is the index of the line it starts on. */
  constructor(readonly firstIndex: number) {}

  /** Add a line. A string cannot span lines, so one left open breaks the JSON. */
  add(line: string): 'open' | 'closed' | 'broken' {
    this._lines.push(line);
    let inString = false;
    for (let at = 0; at < line.length; at++) {
      const char = line[at]!;
      if (inString) {
        if (char === '\\') at++;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === '{' || char === '[') this._depth++;
      else if (char === '}' || char === ']') this._depth--;
      if (char.trim() !== '') this._last = char;
    }
    if (inString) return 'broken';
    return this._depth > 0 ? 'open' : 'closed';
  }

  /** Whether JSON that starts on the next line can be a value of this one. */
  takesValue(): boolean {
    return this._last === ':' || this._last === ',' || this._last === '[';
  }

  parse(): unknown {
    return parseJson(this._lines.join('\n'));
  }
}

/** The lines of an event block, or of several with no blank line between them. */
interface EventBlock {
  lines: string[];
  /** The text of each `data:` line, by line index. */
  data: Map<number, string>;
  /** The indexes of the `event:` lines. With several, each starts an event; the fields of one come in any order. */
  names: number[];
}

function readBlock(lines: string[]): EventBlock {
  return {
    lines,
    data: new Map(lines.flatMap((line, index): [number, string][] =>
      line.startsWith('data:') ? [[index, line.slice('data:'.length).replace(/^ /, '')]] : [])),
    names: lines.flatMap((line, index) => (line.startsWith('event:') ? [index] : [])),
  };
}

/** What goes out of a block's `data:` lines, by line index. A line that is not in `sent` is dropped. */
interface RestoredData {
  sent: Map<number, string>;
  brokeOff: boolean;
}

/** Restore a block's data payload by payload: some upstreams leave out the blank line between events. */
function restorePayloads({ lines, data, names }: EventBlock, hasBrokenOff: boolean, request: AnsweredRequest): RestoredData {
  const sent = new Map<number, string>();
  let brokeOff = hasBrokenOff;
  const send = (index: number, payload: unknown): void => {
    if (!isContainer(payload) || (brokeOff && !isWholePayload(payload))) return;
    const restored = writeRestored(payload, request);
    if (restored !== null) sent.set(index, `data: ${restored}`);
  };

  // One payload may span several `data:` lines; they join with newlines.
  const whole = parseJson([...data.values()].join('\n'));
  if (isContainer(whole)) {
    send([...data.keys()][0]!, whole);
    return { sent, brokeOff };
  }

  let open: OpenJson | null = null;
  // In an error event in which nothing broke off.
  let inError = names.length === 1 && eventName(lines[names[0]!]!) === 'error';
  let texts: number[] = []; // The lines of the event sent as plain text.
  const dropTexts = (): void => {
    for (const index of texts) sent.delete(index);
  };
  const breakOff = (): void => {
    if (inError) dropTexts();
    open = null;
    brokeOff = true;
    inError = false;
  };
  lines.forEach((line, index) => {
    if (line.startsWith('event:')) {
      if (names.length === 1) return;
      // The next event starts.
      if (open) breakOff();
      inError = eventName(line) === 'error';
      texts = [];
      return;
    }
    const text = data.get(index);
    if (text === undefined) {
      if (!inError || !isPieceBesideData(line)) return;
      // The message before it may be of the same value, and so may what follows.
      dropTexts();
      brokeOff = true;
      inError = false;
      return;
    }
    const isDone = text.trim() === '[DONE]';
    if (open && (isDone || (opensJson(text) && !open.takesValue()))) breakOff();
    if (isDone) {
      sent.set(index, line);
    } else if (open || opensJson(text)) {
      open ??= new OpenJson(index);
      const state = open.add(text);
      if (state === 'broken') return breakOff();
      if (state === 'open') return;
      const payload = open.parse();
      if (payload === undefined) return breakOff();
      send(open.firstIndex, payload);
      open = null;
    } else {
      const isMessage = inError && !brokeOff && !isMessageJsonPiece(text);
      if (namesAgent(text) || (isJsonPiece(text) && !isMessage)) {
        dropTexts(); // The text before a piece of JSON may be of the same value.
        breakOff();
      }
      if (brokeOff && !inError) return;
      sent.set(index, line);
      texts.push(index);
    }
  });
  if (open) breakOff();
  return { sent, brokeOff };
}

/**
 * Write a block with its restored data, or null when nothing of it is left.
 * A failure whose data cannot be sent gets data that says only that.
 */
function writeBlock({ lines, data, names }: EventBlock, { sent, brokeOff }: RestoredData, eol: string): string | null {
  const sentNames = new Map<number, string>();
  let hasFailure = false;
  names.forEach((start, at) => {
    const isOnly = names.length === 1;
    const end = names[at + 1] ?? lines.length;
    const isOfEvent = (index: number): boolean => isOnly || (index > start && index < end);
    const name = eventName(lines[start]!);
    if ([...sent.keys()].some(isOfEvent) || (!brokeOff && ![...data.keys()].some(isOfEvent))) {
      if (name !== undefined) sentNames.set(start, lines[start]!);
    } else if (isFailure(name)) {
      sentNames.set(start, `event: error${eol}data: stream error`);
      hasFailure = true;
    }
  });
  if ((data.size > 0 || brokeOff) && !hasFailure && sent.size === 0) return null;

  const left = lines.flatMap((line, index) => {
    if (line === '') return [line];
    if (data.has(index) || line.startsWith('event:')) return sent.get(index) ?? sentNames.get(index) ?? [];
    // Comments, `id:` and `retry:`.
    return brokeOff || namesAgent(line) ? [] : [line];
  }).join(eol);
  // A cut-off event has no blank line to end it.
  return hasFailure && !left.endsWith(eol + eol) ? left.replace(/[\r\n]*$/, eol + eol) : left;
}

function lineEndOf(text: string): string {
  return SSE_LINE_END.exec(text)?.[0] ?? '\n';
}

/**
 * Restore the buyer's fields in one answer, one whole SSE event at a time (or a
 * JSON body as one). The function returned gives the text to send, or null when
 * nothing of the event is left.
 *
 * JSON that breaks off is dropped: no client can read it, and no field can be
 * restored in it. Any line after that may be the rest of it, so from then on only
 * whole payloads, `[DONE]` and error events pass. The buyer always learns of an
 * event that says the answer failed, also when what it holds cannot be sent.
 */
export function createEventRestorer(request: AnsweredRequest): (event: string) => string | null {
  let isSse = false;
  let brokeOff = false;

  function restoreBlock(event: string): string | null {
    // The styles and scripts of a page may look like SSE or JSON.
    if (!isSse && !brokeOff && startsMarkup(event) && !namesAgent(event)) return event;
    const block = readBlock(event.split(SSE_LINE_END));
    isSse ||= block.lines.some(isSseLine);
    if (!isSse && !brokeOff) {
      if (isPlainText(event)) return event;
      brokeOff = true;
    }
    if (block.lines.some(line => line !== '' && (!isSseLine(line) || isCommentJsonPiece(line)))) brokeOff = true;

    const restored = restorePayloads(block, brokeOff, request);
    brokeOff = restored.brokeOff;
    return writeBlock(block, restored, lineEndOf(event));
  }

  return (event) => {
    const payload = /^\s*[[{]/.test(event) ? parseJson(event) : undefined;
    if (isContainer(payload)) {
      const restored = writeRestored(payload, request);
      if (!isSse && !brokeOff) return restored;
      // Among events, its line ends keep it apart from the next one.
      return restored !== null && isWholePayload(payload) ? restored + /\s*$/.exec(event)![0] : null;
    }
    if (!startsJson(event)) return restoreBlock(event);
    // Of a body that breaks off, only the events that follow it pass, each from its name on.
    brokeOff = true;
    const eol = lineEndOf(event);
    return event.split(BLANK_LINES)
      .map(block => /^event:[^]*/m.exec(block)?.[0])
      .map(block => (block ? restoreBlock(block.replace(/[\r\n]*$/, eol + eol)) : null))
      .filter(block => block !== null).join('') || null;
  };
}
