import type { ServiceApiProtocol } from './types.js';
import {
  ANTHROPIC_HOSTED_TOOL_BLOCKS,
  anthropicStopReasonToCanonical,
  chatReasoningField,
  createChatToolSlotTracker,
  isCutStopReason,
  isNonEmptyString,
  isPendingResponsesJob,
  isRecord,
  isResponsesJobSnapshotEvent,
  isResponsesTerminalEvent,
  isSseFailure,
  isUnfinishedResponsesItemStatus,
  mergeReportedUsageFields,
  objectValue,
  parseJsonObject,
  parseSseBlock,
  parseSseBuffer,
  stringifyToolArguments,
  toolArgumentsObject,
  type ParsedSseEvent,
} from './utils.js';

type Body = Record<string, unknown>;
/** Reads one event; `finish` gives what a stream that ended without an answer still says, if anything. */
type Reader = { (type: string | null, frame: Body): Body | null; finish?: () => Body | null; conflicted?: () => boolean };

function ordered<T>(items: Map<number, T>): T[] {
  return [...items].sort(([a], [b]) => a - b).map(([, item]) => item);
}

function nonEmptyString(value: unknown): string | undefined {
  return isNonEmptyString(value) ? value : undefined;
}

/** A usage total and its breakdown are one report: a newer total without a breakdown ends the older one. */
const USAGE_BREAKDOWNS = [
  ['output_tokens', 'output_tokens_details'],
  ['completion_tokens', 'completion_tokens_details'],
  ['input_tokens', 'input_tokens_details'],
  ['prompt_tokens', 'prompt_tokens_details'],
] as const;

function mergeUsage(previous: unknown, value: unknown): Body | undefined {
  if (!isRecord(previous) && !isRecord(value)) return undefined;
  return mergeReportedUsageFields(previous, value, USAGE_BREAKDOWNS);
}

/** An error object, given the first usable message from around it when its own is missing or blank. */
function withOuterMessage(error: unknown, ...outer: unknown[]): unknown {
  if (typeof error === 'string') return error.trim() ? error : (outer.find(isNonEmptyString) ?? error);
  if (!isRecord(error) || isNonEmptyString(error.message)) return error;
  const message = outer.find(isNonEmptyString);
  return message === undefined ? error : { ...error, message };
}

/** The text a message holds, as an output item gives it. */
function itemText(item: Body): string {
  const content = Array.isArray(item.content) ? item.content.map(objectValue) : [{ type: 'output_text', text: item.content }];
  return content.map((part) => (part.type === 'refusal' ? part.refusal : part.text))
    .filter((value): value is string => typeof value === 'string').join('');
}

/** Whether a terminal response is whole by itself, needing nothing streamed before it. */
function isSelfContained(response: Body): boolean {
  const output: unknown[] = Array.isArray(response.output) ? response.output : [];
  if (!output.every(isRecord)) return false;
  const items = output.map(objectValue);
  const flat = isNonEmptyString(response.output_text);
  // A reasoning item alone is no answer.
  return (flat || items.some((item) => item.type !== 'reasoning')) && items.every((item) => {
    if (item.type === 'message') return flat || itemText(item) !== '';
    if (item.type !== 'function_call' && item.type !== 'custom_tool_call') return true;
    const input = item.type === 'function_call' ? item.arguments : item.input;
    return isUnfinishedResponsesItemStatus(item.status) || (isNonEmptyString(item.name) && isNonEmptyString(input));
  });
}

/** Whether a Responses event type ends the response as completed or incomplete. */
function isResponsesCompletionEvent(type: string | null): type is 'response.completed' | 'response.incomplete' {
  return type === 'response.completed' || type === 'response.incomplete';
}

/** Whether a Responses terminal event carries its response, its output or its text. */
function carriesResponse(frame: Body | null): boolean {
  return isRecord(frame?.response) || Array.isArray(frame?.output) || typeof frame?.output_text === 'string';
}

/** Decodes one SSE event's JSON payload and resolves its event type with payload precedence. */
function decodeEvent(event: ParsedSseEvent, data: string): { frame: Body | null; type: string | null } {
  const frame = parseJsonObject(data);
  const type = typeof frame?.type === 'string' ? frame.type : event.event;
  return { frame, type };
}

/** The failure an event reports, as the source protocol's envelope, or null when it reports none. */
function failureOf(responses: boolean, event: ParsedSseEvent, type: string | null, frame: Body | null, data: string): Body | null {
  if (responses && (type === 'response.failed' || type === 'response.cancelled')) {
    const nested = objectValue(frame?.response);
    // A relay may write the failure as plain text, or its details beside the event's type.
    const { code, message, param }: Body = frame ?? { message: data };
    const error = withOuterMessage(nested.error ?? frame?.error, nested.message, message);
    const hasOuterError = code !== undefined || message !== undefined || param !== undefined;
    return {
      ...nested,
      status: type === 'response.failed' ? 'failed' : 'cancelled',
      error: error ?? (hasOuterError || type === 'response.failed' ? { code, message, param } : null),
    };
  }
  if (isSseFailure(event, frame)) {
    return { type: 'error', error: withOuterMessage(frame?.error, frame?.message) ?? frame ?? { message: data || 'Upstream error' } };
  }
  return null;
}

/** A seller can stream even when the client requested one JSON answer. Only fully dispatched
 * events count: a pending block at EOF cannot finish an answer, unless `tryDispatchTrailingEvent`
 * reads a last event without its blank line as if it had one. Return the source protocol's
 * envelope so error handling, tool validation and rendering are identical to a JSON reply. */
export function bufferedSseAnswer(
  from: ServiceApiProtocol,
  text: string,
  options?: { tryDispatchTrailingEvent?: boolean },
): Body | null {
  const chat = from === 'openai-chat-completions';
  const responses = from === 'openai-responses';
  let read = READERS[from]?.();
  if (!read) return null;
  // Broken data came first: only a failure or a terminal response whole by itself can answer now.
  let broken = false;
  let answer: Body | null = null;
  const parsed = parseSseBuffer(text);
  for (const event of parsed.events) {
    const data = event.data.trim();
    if (data === '[DONE]') {
      if (chat && !answer) answer = read('[DONE]', {});
      break;
    }
    const { frame, type } = decodeEvent(event, data);
    if (answer) {
      // Once the first stop reason stands, only trailing usage counts.
      if (!chat && type === 'message_stop') break;
      if (frame?.usage && (chat || type === 'message_delta')) answer.usage = mergeUsage(answer.usage, frame.usage);
      continue;
    }
    const failure = failureOf(responses, event, type, frame, data);
    if (failure) return failure;
    // A terminal event that carries neither its response nor its output cannot tell how the answer
    // ended, whatever came before it: not even a job queued earlier stands.
    if (responses && isResponsesCompletionEvent(type) && !carriesResponse(frame)) {
      return null;
    }
    if (!frame) {
      // A heartbeat is empty, or named as no event of these protocols; any other text is a broken stream.
      if (!data || (event.event && !/^(?:response\.|message|content_block|chat\.)/.test(event.event))) continue;
      if (!responses) return null;
      // Nothing streamed can be trusted now, not even a job queued before it.
      read = responsesReader(true, read.conflicted?.() ?? false);
      broken = true;
      continue;
    }
    if (broken) {
      if (!isResponsesCompletionEvent(type)) continue;
      if (!isSelfContained(isRecord(frame.response) ? frame.response : frame)) return read.finish?.() ?? null;
    }
    answer = read(type, frame);
    if (answer && (responses || type === 'message_stop')) break;
  }
  if (responses && !answer) {
    // A last event without its blank line finishes no answer, but it can still start or end a job.
    const trailing = parsed.remainder ? parseSseBlock(parsed.remainder) : null;
    if (trailing) {
      const data = trailing.data.trim();
      const { frame, type } = decodeEvent(trailing, data);
      const failure = options?.tryDispatchTrailingEvent ? failureOf(responses, trailing, type, frame, data) : null;
      if (failure) return failure;
      if (isResponsesTerminalEvent(type) || isSseFailure(trailing, frame)) {
        // It ends the job; read as dispatched, a whole terminal response is the answer.
        if (!options?.tryDispatchTrailingEvent || !frame || !carriesResponse(frame)) return null;
        return !broken || isSelfContained(isRecord(frame.response) ? frame.response : frame) ? read(type, frame) : (read.finish?.() ?? null);
      }
      // A snapshot cut mid-JSON says nothing, and leaves the job an earlier one queued.
      if (!broken && frame && isResponsesJobSnapshotEvent(type)) read(type, frame);
    }
    // A Responses stream that ends unfinished may still have a tool-argument conflict or accepted background job.
    answer = read.finish?.() ?? null;
  }
  return answer;
}

const READERS: Partial<Record<ServiceApiProtocol, () => Reader>> = {
  'openai-chat-completions': chatReader,
  'anthropic-messages': messagesReader,
  'openai-responses': responsesReader,
};

function chatReader(): Reader {
  const head: Body = {};
  const message: Body = {};
  const calls = new Map<number, { id?: string; type: string; function: { name: string; arguments: string } }>();
  const slots = createChatToolSlotTracker();
  let sawChoice = false;
  let invalidArguments = false;
  return (type, frame) => {
    for (const key of ['id', 'model']) if (frame[key] != null) head[key] = frame[key];
    if (frame.usage) head.usage = mergeUsage(head.usage, frame.usage);
    const choice = objectValue(Array.isArray(frame.choices) ? frame.choices[0] : null);
    const delta = objectValue(choice.delta);
    // The closing chunk may carry only its finish reason.
    if (choice.delta != null || choice.finish_reason != null) sawChoice = true;
    for (const key of ['content', 'refusal']) {
      if (typeof delta[key] === 'string') message[key] = (message[key] ?? '') + delta[key];
    }
    // A server may switch reasoning fields between chunks, so each delta's text joins one field.
    const reasoning = chatReasoningField(delta);
    if (reasoning) message.reasoning_content = (message.reasoning_content ?? '') + reasoning;
    if (delta.reasoning_encrypted === true) message.reasoning_encrypted = true;
    for (const raw of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      const part = objectValue(raw);
      const id = typeof part.id === 'string' ? part.id : '';
      const slot = slots.resolve(id, typeof part.index === 'number' ? part.index : null, calls);
      const call = calls.get(slot) ?? { type: 'function', function: { name: '', arguments: '' } };
      const fn = objectValue(part.function);
      if (id) call.id = id;
      // Compatible servers repeat `name: ""` on argument chunks; it does not rename the call.
      if (isNonEmptyString(fn.name)) call.function.name = fn.name;
      if (typeof fn.arguments === 'string') call.function.arguments += fn.arguments;
      else if (fn.arguments !== undefined) invalidArguments = true;
      calls.set(slot, call);
    }
    if (invalidArguments || !sawChoice || (!choice.finish_reason && type !== '[DONE]')) return null;
    if (calls.size) message.tool_calls = ordered(calls);
    return { ...head, choices: [{ message, finish_reason: choice.finish_reason }] };
  };
}

function messagesReader(): Reader {
  const blocks = new Map<number, Body>();
  const inputs = new Map<number, string>();
  const closed = new Set<number>();
  let message: Body = {};
  let undeclaredInput = false;
  return (type, frame) => {
    const index = typeof frame.index === 'number' ? frame.index : 0;
    const delta = objectValue(frame.delta);
    if (type === 'message_start') message = objectValue(frame.message);
    if (type === 'content_block_start') blocks.set(index, objectValue(frame.content_block));
    if (type === 'content_block_stop') closed.add(index);
    if (type === 'content_block_delta') {
      const block = blocks.get(index) ?? {};
      if (typeof delta.text === 'string') {
        block.type = 'text';
        block.text = (block.text ?? '') + delta.text;
      } else if (typeof delta.thinking === 'string') {
        block.type = 'thinking';
        block.thinking = (block.thinking ?? '') + delta.thinking;
      } else if (typeof delta.partial_json === 'string') {
        // Input no tool block declared names no tool to call.
        if (block.type !== 'tool_use' && !ANTHROPIC_HOSTED_TOOL_BLOCKS.has(block.type)) undeclaredInput = true;
        inputs.set(index, (inputs.get(index) ?? '') + delta.partial_json);
      }
      blocks.set(index, block);
    }
    if (type === 'message_delta') {
      message.usage = mergeUsage(message.usage, frame.usage);
      message.stop_reason = delta.stop_reason;
    }
    if (undeclaredInput || (type !== 'message_stop' && !message.stop_reason)) return null;
    const cut = isCutStopReason(anthropicStopReasonToCanonical(message.stop_reason));
    for (const [slot, block] of blocks) {
      const args = inputs.get(slot);
      const unclosed = block.type === 'tool_use' && !closed.has(slot);
      // The `{}` a block starts with is a placeholder: unclosed and without input, the call never arrived.
      const placeholder = !block.input || (isRecord(block.input) && Object.keys(block.input).length === 0);
      if (unclosed && !cut && !args && placeholder) return null;
      // A tool block a cut answer never closed is no finished call, whatever its input. Cut before
      // any input, it got no arguments, not the `{}` its start held.
      const open = cut && unclosed;
      const input = args ? parseJsonObject(args) : null;
      if (args || open) block.input = input ?? args ?? '';
      // Read by the Messages normalizer. A cut call may close with partial input: only a whole object completes it.
      if (open) block.status = 'incomplete';
      else if (cut && block.type === 'tool_use' && (!args || input !== null)) block.status = 'completed';
    }
    return { ...message, content: ordered(blocks) };
  };
}

/** How a part's text joins the text it already holds. */
type MergeText = (previous: string, next: string) => string;

/** A delta continues the part. */
const appendText: MergeText = (previous, next) => previous + next;

/** A text done event normally repeats the whole part, but some sellers send just the remaining suffix. */
function mergeDoneText(previous: string, next: string): string {
  if (next.startsWith(previous)) return next;
  if (previous.startsWith(next) || previous.endsWith(next)) return previous;
  return previous + next;
}

/** A part or item snapshot is the whole part: it corrects the text, unless it repeats only its start. */
const snapshotText: MergeText = (previous, next) => (previous.startsWith(next) ? previous : next);

/** The terminal output is the finished answer: its text stands. */
const terminalText: MergeText = (_previous, next) => next;

/** Whether two parsed JSON values are equal, whatever the order of their object keys. */
function jsonEqual(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => jsonEqual(item, b[index]));
  }
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length
      && keys.every((key) => Object.hasOwn(b, key) && jsonEqual(a[key], b[key]));
  }
  return a === b;
}

function sameJson(a: string, b: string): boolean {
  try {
    return jsonEqual(JSON.parse(a), JSON.parse(b));
  } catch {
    return false;
  }
}

/** Whether two items can be the same output item: the same kind, and no IDs or names that tell them apart. */
function sameItem(a: Body, b: Body): boolean {
  if (a.type !== undefined && a.type !== b.type) return false;
  return ['id', 'call_id', 'name'].every((key) => !nonEmptyString(a[key]) || !nonEmptyString(b[key]) || a[key] === b[key]);
}

/** How a terminal event ended the response: a failure it states, then the event's own ending. A completed
 * event ends a job an earlier snapshot left queued or in progress, unless its response says it was cut. */
function terminalStatus(type: string, response: Body): unknown {
  if (response.status === 'failed' || response.status === 'cancelled') return response.status;
  return type === 'response.incomplete' || response.status === 'incomplete' ? 'incomplete' : 'completed';
}

/**
 * Overlays flat terminal `output_text` onto assembled message items when the terminal structured output
 * gave no text. Keeps original part boundaries when the assembled plain text already agrees, and
 * otherwise applies `flatText` once while preserving refusals, custom parts, and terminal empty shells.
 */
function applyFlatOutputText(
  items: Map<number, Body>,
  entries: Array<[number, Body]>,
  taken: Set<number>,
  flatText: string,
): void {
  const messages = entries.filter(([, item]) => item.type === 'message');
  let assembled = '';
  for (const [, item] of messages) {
    if (!Array.isArray(item.content)) continue;
    for (const raw of item.content) {
      const part = objectValue(raw);
      if (part.type === 'output_text' && typeof part.text === 'string') assembled += part.text;
    }
  }
  if (assembled === flatText) return;
  let placed = false;
  for (const [index, item] of messages) {
    if (!Array.isArray(item.content)) continue;
    let changed = false;
    let dropped = false;
    const next: unknown[] = [];
    for (const raw of item.content) {
      const part = objectValue(raw);
      if (part.type !== 'output_text') {
        next.push(raw);
      } else if (!placed) {
        next.push({ ...part, text: flatText });
        placed = true;
        changed = true;
      } else {
        dropped = true;
        changed = true;
      }
    }
    if (changed) {
      item.content = next;
      if (dropped && next.length === 0 && !taken.has(index)) items.delete(index);
    }
  }
  if (!placed) {
    const first = messages[0]?.[1];
    if (first) {
      first.content = [...(Array.isArray(first.content) ? first.content : []), { type: 'output_text', text: flatText }];
    } else {
      items.set(items.size ? Math.max(...items.keys()) + 1 : 0, {
        type: 'message', content: [{ type: 'output_text', text: flatText }],
      });
    }
  }
}

/** `recovered`: the reader starts after broken data, which may have held the event that left a call open. */
function responsesReader(recovered = false, priorConflict = false): Reader {
  const items = new Map<number, Body>();
  // Items the stream introduced but never closed.
  const open = new Set<number>();
  /** `fields`: what a snapshot of the part says beside its text, such as its annotations. */
  type Part = { type: 'refusal' | 'output_text'; value: string; fields?: Body };
  const parts = new Map<number, Map<number, Part>>();
  let conflict = priorConflict;
  function addText(index: number, slot: number, type: Part['type'], value: unknown, merge: MergeText, fields?: Body): void {
    const content = parts.get(index) ?? new Map<number, Part>();
    // A part of another type replaces the held one, with the fields that described it.
    const held = content.get(slot);
    const part = held?.type === type ? held : undefined;
    if (typeof value !== 'string' || !value) {
      // An empty same-type snapshot still updates metadata (such as final annotations) without clearing text.
      if (part && fields !== undefined) part.fields = { ...part.fields, ...fields };
      return;
    }
    content.set(slot, {
      type,
      value: merge(part?.value ?? '', value),
      fields: fields === undefined ? part?.fields : { ...part?.fields, ...fields },
    });
    parts.set(index, content);
    if (!items.has(index)) items.set(index, { type: 'message' });
  }
  function addPart(index: number, slot: number, part: Body, merge: MergeText): void {
    if (part.type === 'output_text') addText(index, slot, part.type, part.text, merge, part);
    if (part.type === 'refusal') addText(index, slot, part.type, part.refusal, merge, part);
  }
  /** A snapshot may complete streamed arguments, never change them: a change is a broken answer. */
  function addArguments(item: Body, next: unknown): void {
    if (next === undefined || next === '') {
      if (next === '' && item.arguments === undefined) item.arguments = '';
      return;
    }
    const previous = item.arguments;
    if (typeof previous !== 'string' || previous === '') {
      item.arguments = next;
    } else if (typeof next === 'string' && (next.startsWith(previous) || sameJson(previous, next))) {
      item.arguments = next;
    } else {
      conflict = true;
    }
  }
  function addItem(index: number, raw: Body, merge: MergeText): void {
    const { arguments: args, ...fields } = raw;
    const item = { ...items.get(index), ...fields };
    if (item.type === 'message') {
      if (Array.isArray(raw.content)) {
        raw.content.forEach((part, position) => addPart(index, position, objectValue(part), merge));
      } else addText(index, 0, 'output_text', raw.content, merge);
    } else if (item.type === 'function_call') addArguments(item, args);
    else if (args !== undefined) item.arguments = args;
    items.set(index, item);
  }
  /** A later snapshot without a status ends the `in_progress` an earlier event gave the item. */
  function clearStaleProgress(index: number, raw: Body): void {
    const item = items.get(index);
    if (raw.status === undefined && item?.status === 'in_progress') delete item.status;
  }
  /** A snapshot that finishes the item closes it. */
  function closeItem(index: number, raw: Body): void {
    open.delete(index);
    clearStaleProgress(index, raw);
  }
  /** A message snapshot with text is whole: a part streamed past its end is already in it. */
  function trimCoveredSlots(index: number, item: Body): void {
    if (item.type !== 'message' || !itemText(item)) return;
    const length = Array.isArray(item.content) ? item.content.length : 1;
    for (const slot of parts.get(index)?.keys() ?? []) if (slot >= length) parts.get(index)?.delete(slot);
  }
  /** The text a message holds: assembled from the stream, or as a terminal item gives it. */
  function streamedText(index: number): string {
    return ordered(parts.get(index) ?? new Map<number, Part>()).map((part) => part.value).join('');
  }
  /** The streamed item each terminal one repeats. Exact matches come first, by ID and then by position, so a
   * looser match never takes the item another terminal item names; a looser one must be unambiguous. */
  function matchStreamed(terminal: Body[]): Array<[index: number, item: Body]> {
    const taken = new Set<number>();
    const matched = new Map<number, number>();
    const assign = (position: number, index: number): void => {
      matched.set(position, index);
      taken.add(index);
    };
    terminal.forEach((item, position) => {
      const id = nonEmptyString(item.id);
      const callId = nonEmptyString(item.call_id);
      if (id === undefined && callId === undefined) return;
      for (const [index, streamed] of items) {
        if (taken.has(index)) continue;
        // An ID shared with an item of another kind, call ID or name names no repeat of it.
        if (((id !== undefined && streamed.id === id) || (callId !== undefined && streamed.call_id === callId))
          && sameItem(streamed, item)) {
          assign(position, index);
          return;
        }
      }
    });
    terminal.forEach((item, position) => {
      const atPosition = items.get(position);
      if (!matched.has(position) && atPosition && !taken.has(position) && sameItem(atPosition, item)) assign(position, position);
    });
    const unmatchedOfType = new Map<unknown, number>();
    terminal.forEach((item, position) => {
      if (!matched.has(position)) unmatchedOfType.set(item.type, (unmatchedOfType.get(item.type) ?? 0) + 1);
    });
    let maxIndex = items.size ? Math.max(...items.keys()) : -1;
    return terminal.map((item, position) => {
      const exact = matched.get(position);
      if (exact !== undefined) return [exact, item];
      const atPosition = items.get(position);
      let index: number | undefined;
      // An upstream may rename a message in its terminal output. Calls with other IDs stay apart: a
      // partial terminal output may carry a second call, which must not contradict the first.
      if (item.type === 'message' && atPosition?.type === 'message' && !taken.has(position)) index = position;
      else {
        const candidates = [...items.entries()]
          .filter(([streamedIndex, streamed]) => !taken.has(streamedIndex) && sameItem(streamed, item))
          .map(([streamedIndex]) => streamedIndex);
        if (candidates.length === 1 && unmatchedOfType.get(item.type) === 1) index = candidates[0];
        else if (item.type === 'message' && candidates.length > 1) {
          const text = itemText(item);
          const sameText = candidates.filter((candidate) => streamedText(candidate) === text);
          if (sameText.length === 1) index = sameText[0];
        }
      }
      if (index === undefined) index = !atPosition && !taken.has(position) ? position : ++maxIndex;
      taken.add(index);
      return [index, item];
    });
  }
  /** A terminal output can repeat only some items, or empty shells of them: it adds to what streamed, and the text
   * it gives stands. Returns the matched indices in terminal order, the set of repeated items, the calls it gave arguments, and whether it gave text. */
  function reconcile(output: unknown[], completed: boolean): { order: number[]; taken: Set<number>; args: Set<number>; text: boolean } {
    const matched = matchStreamed(output.map(objectValue));
    const args = new Set<number>();
    let text = false;
    for (const [index, item] of matched) {
      addItem(index, item, terminalText);
      if (item.type === 'function_call' && typeof item.arguments === 'string' && item.arguments !== '') args.add(index);
      if (item.type === 'message' && itemText(item)) text = true;
      trimCoveredSlots(index, item);
      // A status the terminal snapshot states stands, even `in_progress`; only a completed answer, or a
      // completed item, ends an earlier one. A cut answer's snapshot does not close an item the stream left open.
      if (completed || item.status === 'completed') closeItem(index, item);
    }
    const order = matched.map(([index]) => index);
    return { order, taken: new Set(order), args, text };
  }
  const failed = (message: string): Body => ({ status: 'failed', error: { message } });
  const conflictFailure = (): Body => failed('The upstream sent tool arguments that contradict the ones it streamed');
  let head: Body = {};
  // A background job the upstream accepted: unless a terminal event follows, retrying would start another.
  let pending = false;
  /** Another response's events end the job and the answer an earlier one streamed. An ID that arrives late is the same job. */
  function startResponse(response: Body): void {
    const id = nonEmptyString(response.id);
    if (id === undefined || head.id === undefined || id === head.id) return;
    pending = false;
    head = {};
    items.clear();
    parts.clear();
    open.clear();
    conflict = false;
  }
  /** A snapshot of the response, with the ID, model and usage an earlier one gave. */
  function withHead(response: Body): Body {
    const usage = mergeUsage(head.usage, response.usage);
    return {
      ...response,
      id: nonEmptyString(response.id) ?? head.id,
      model: nonEmptyString(response.model) ?? head.model,
      ...(usage ? { usage } : {}),
    };
  }
  /** The whole response, once its terminal event says how it ended. */
  function finishResponse(type: string, response: Body): Body {
    const status = terminalStatus(type, response);
    if (status === 'failed' || status === 'cancelled') {
      return { ...withHead(response), status, output: response.output ?? [] };
    }
    const terminal = Array.isArray(response.output)
      ? reconcile(response.output, status === 'completed')
      : { order: [] as number[], taken: new Set<number>(), args: new Set<number>(), text: false };
    if (conflict) return conflictFailure();
    const flatText = typeof response.output_text === 'string' ? response.output_text : '';
    // Stream-only items keep their stream index; items repeated in `response.output` keep their relative terminal order.
    const orderedEntries = (): Array<[number, Body]> => {
      const all = [...items.entries()].sort(([a], [b]) => a - b);
      if (terminal.order.length === 0) return all;
      const surviving = terminal.order.flatMap((index) => {
        const item = items.get(index);
        return item ? [[index, item] as [number, Body]] : [];
      });
      let cursor = 0;
      return all.map((entry) => (terminal.taken.has(entry[0]) ? (surviving[cursor++] ?? entry) : entry));
    };
    // A non-empty terminal output says which calls the answer holds, and once a terminal message gives text, which
    // messages. Flat text says nothing of calls, so only one left open goes.
    const stated = Array.isArray(response.output) && response.output.length > 0;
    for (const [index, item] of items) {
      if (terminal.taken.has(index) || (item.type === 'message' && !terminal.text)) continue;
      if (stated || (flatText && open.has(index))) items.delete(index);
    }
    for (const [outputIndex, content] of parts) {
      const item = items.get(outputIndex);
      if (item?.type === 'message') {
        // A part the reader does not assemble stays at its place.
        const merged = new Map<number, unknown>(Array.isArray(item.content) ? item.content.entries() : []);
        for (const [slot, { type, value, fields }] of content) {
          const existing = objectValue(merged.get(slot));
          if (existing.type && existing.type !== 'output_text' && existing.type !== 'refusal') continue;
          // An empty terminal part of the same type still gives what describes the text, such as its annotations.
          const base = existing.type === type ? existing : undefined;
          merged.set(slot, { ...base, ...fields, type, [type === 'refusal' ? 'refusal' : 'text']: value });
        }
        item.content = ordered(merged);
      }
    }
    if (flatText && !terminal.text) applyFlatOutputText(items, orderedEntries(), terminal.taken, flatText);
    for (const [outputIndex, item] of items) {
      // Only messages and function calls are assembled from deltas: any other item left open never arrived.
      if (status === 'completed' && open.has(outputIndex) && item.type !== 'message' && item.type !== 'function_call') {
        items.delete(outputIndex);
        continue;
      }
      // An open call with no arguments at all never arrived: do not promote its empty start placeholder.
      if (status === 'completed' && open.has(outputIndex) && item.type === 'function_call'
        && (typeof item.arguments !== 'string' || item.arguments.trim() === '')) {
        return failed('The upstream ended a tool call without finishing its arguments');
      }
      // A completed answer finished the items it never closed; a terminal `in_progress` still stands.
      if (status === 'completed' && open.has(outputIndex) && item.status === 'in_progress') delete item.status;
      if (item.type !== 'function_call') continue;
      // A cut answer leaves unfinished every call it was still writing: one in progress, or one it never closed,
      // whatever status it was added with.
      // After broken data, a cut answer's call is finished only when it says so: the lost data may have left it open.
      if (status === 'incomplete' && (item.status === 'in_progress' || open.has(outputIndex)
        || (recovered && item.status !== 'completed'))) {
        item.status = 'incomplete';
      }
      // An unfinished call is left out of the answer, so only a finished one needs its name.
      if (isUnfinishedResponsesItemStatus(item.status)) continue;
      if (!nonEmptyString(item.name)) return failed('The upstream sent tool arguments without declaring a tool call');
      // Arguments a completed answer's stream pieced together, which no terminal item restated, must make a whole object.
      if (status === 'completed' && !terminal.args.has(outputIndex)
        && !toolArgumentsObject(stringifyToolArguments(item.arguments ?? null))) {
        return failed('The upstream returned invalid tool arguments');
      }
    }
    // An output of another type stays as sent, so the envelope check rejects it.
    const output = response.output == null || Array.isArray(response.output)
      ? orderedEntries().map(([, item]) => item)
      : response.output;
    return { ...withHead(response), status, output };
  }
  const read: Reader = (type, frame) => {
    const index = typeof frame.output_index === 'number' ? frame.output_index : 0;
    const slot = typeof frame.content_index === 'number' ? frame.content_index : 0;
    if (isResponsesJobSnapshotEvent(type)) {
      const response = objectValue(frame.response);
      startResponse(response);
      head = { ...head, ...withHead(response) };
      // A snapshot that reports an error is no job a client could collect.
      if (frame.error || response.error) pending = false;
      else pending ||= nonEmptyString(head.id) !== undefined && isPendingResponsesJob(type, head);
    }
    if (type === 'response.output_item.added' || type === 'response.output_item.done') {
      const raw = objectValue(frame.item);
      // A finished item snapshot replaces streamed text when non-empty; an opening snapshot never truncates deltas.
      addItem(index, raw, type === 'response.output_item.done' ? terminalText : snapshotText);
      if (type === 'response.output_item.done') {
        closeItem(index, raw);
        trimCoveredSlots(index, raw);
      } else open.add(index);
    }
    if (type === 'response.output_text.delta') addText(index, slot, 'output_text', frame.delta, appendText);
    if (type === 'response.refusal.delta') addText(index, slot, 'refusal', frame.delta, appendText);
    if (type === 'response.output_text.done') {
      const fields = Array.isArray(frame.annotations) ? { annotations: frame.annotations } : undefined;
      addText(index, slot, 'output_text', frame.text, mergeDoneText, fields);
    }
    if (type === 'response.refusal.done') addText(index, slot, 'refusal', frame.refusal, mergeDoneText);
    if (type === 'response.content_part.done') addPart(index, slot, objectValue(frame.part), snapshotText);
    if (type === 'response.function_call_arguments.delta' || type === 'response.function_call_arguments.done') {
      // Arguments for an item no event introduced open it.
      if (!items.has(index)) open.add(index);
      const item = items.get(index) ?? { type: 'function_call' };
      if (typeof frame.delta === 'string') {
        item.arguments = (typeof item.arguments === 'string' ? item.arguments : '') + frame.delta;
      }
      if (typeof frame.arguments === 'string') addArguments(item, frame.arguments);
      if (typeof frame.name === 'string') item.name = frame.name;
      if (typeof frame.call_id === 'string') item.call_id = frame.call_id;
      items.set(index, item);
    }
    // An item only its deltas introduced takes their ID, so a terminal snapshot finds it wherever it stands.
    const item = items.get(index);
    const itemId = nonEmptyString(frame.item_id);
    if (item && itemId && !nonEmptyString(item.id)) item.id = itemId;
    if (isResponsesCompletionEvent(type)) {
      // A flat terminal event is the response itself, beside the event's own fields.
      const { type: _type, sequence_number: _sequence, response, ...flat } = frame;
      const terminal = isRecord(response) ? response : flat;
      startResponse(terminal);
      return finishResponse(type, terminal);
    }
    return null;
  };
  read.conflicted = () => conflict;
  read.finish = () => {
    if (conflict) return conflictFailure();
    return pending
      ? {
        object: 'response',
        ...head,
        output: Array.isArray(head.output) ? head.output : [],
        status: head.status === 'in_progress' ? 'in_progress' : 'queued',
      }
      : null;
  };
  return read;
}
