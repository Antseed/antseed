import type { ServiceApiProtocol } from './types.js';
import {
  ANTHROPIC_HOSTED_TOOL_BLOCKS,
  anthropicStopReasonToCanonical,
  createChatToolSlotTracker,
  isCutStopReason,
  isRecord,
  isSseFailure,
  mergeReportedUsageFields,
  objectValue,
  parseJsonObject,
  parseSseBuffer,
} from './utils.js';

type Body = Record<string, unknown>;
type Reader = (type: string | null, frame: Body) => Body | null;

function ordered<T>(items: Map<number, T>): T[] {
  return [...items].sort(([a], [b]) => a - b).map(([, item]) => item);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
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

/** A seller can stream even when the client requested one JSON answer. Only fully dispatched
 * events count: a pending block at EOF cannot finish an answer. Return the source protocol's
 * envelope so error handling, tool validation and rendering are identical to a JSON reply. */
export function bufferedSseAnswer(from: ServiceApiProtocol, text: string): Body | null {
  if (!/^(?:data:|event:|id:|retry:|:)/.test(text.trimStart())) return null;
  const chat = from === 'openai-chat-completions';
  const responses = from === 'openai-responses';
  const read = chat ? chatReader() : from === 'anthropic-messages' ? messagesReader() : responsesReader();
  let answer: Body | null = null;
  for (const event of parseSseBuffer(text).events) {
    if (event.data === '[DONE]') {
      if (chat && !answer) answer = read('[DONE]', {});
      break;
    }
    const frame = parseJsonObject(event.data);
    const type = typeof frame?.type === 'string' ? frame.type : event.event;
    if (answer) {
      // Once the first stop reason stands, only trailing usage counts.
      if (!chat && type === 'message_stop') break;
      if (frame?.usage && (chat || type === 'message_delta')) answer.usage = mergeUsage(answer.usage, frame.usage);
      continue;
    }
    if (responses && (type === 'response.failed' || type === 'response.cancelled')) {
      const nested = objectValue(frame?.response);
      // A relay may write the failure as plain text, or its details beside the event's type.
      const { code, message, param }: Body = frame ?? { message: event.data.trim() };
      return {
        ...nested,
        status: type === 'response.failed' ? 'failed' : 'cancelled',
        error: nested.error ?? frame?.error ?? { code, message, param },
      };
    }
    if (isSseFailure(event, frame)) {
      return { type: 'error', error: frame?.error ?? frame ?? { message: event.data || 'Upstream error' } };
    }
    if (!frame) break;
    // A terminal event without its response cannot tell how the answer ended, whatever came before it.
    if (responses && (type === 'response.completed' || type === 'response.incomplete') && !isRecord(frame.response)) {
      break;
    }
    answer = read(type, frame);
    if (answer && (responses || type === 'message_stop')) break;
  }
  // A Responses stream that ends unfinished may still have accepted a queued job.
  if (responses && !answer) answer = read('[EOF]', {});
  return answer;
}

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
    for (const key of ['content', 'refusal', 'reasoning_content', 'reasoning']) {
      if (typeof delta[key] === 'string') message[key] = (message[key] ?? '') + delta[key];
    }
    if (delta.reasoning_encrypted === true) message.reasoning_encrypted = true;
    for (const raw of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      const part = objectValue(raw);
      const id = typeof part.id === 'string' ? part.id : '';
      const slot = slots.resolve(id, typeof part.index === 'number' ? part.index : null, calls);
      const call = calls.get(slot) ?? { type: 'function', function: { name: '', arguments: '' } };
      const fn = objectValue(part.function);
      if (id) call.id = id;
      // Compatible servers repeat `name: ""` on argument chunks; it does not rename the call.
      if (typeof fn.name === 'string' && fn.name.length > 0) call.function.name = fn.name;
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
      if (args) block.input = parseJsonObject(args) ?? args;
      // A call cut before any input or its block stop got no arguments, not the `{}` its start held.
      else if (cut && block.type === 'tool_use' && !closed.has(slot)) block.input = '';
    }
    return { ...message, content: ordered(blocks) };
  };
}

/** A done event normally repeats the whole part. Some sellers send just the remaining
 * suffix, or repeat a shorter snapshot at the item boundary. Deltas always append. */
function mergeDoneText(previous: string, next: string): string {
  if (next.startsWith(previous)) return next;
  if (previous.startsWith(next) || previous.endsWith(next)) return previous;
  return previous + next;
}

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

/** Whether two items can be the same output item: the same kind, and no IDs that tell them apart. */
function sameItem(a: Body, b: Body): boolean {
  if (a.type !== undefined && a.type !== b.type) return false;
  return ['id', 'call_id'].every((key) => !nonEmptyString(a[key]) || !nonEmptyString(b[key]) || a[key] === b[key]);
}

/** How a terminal event ended the response: a failure it states, then the event's own ending. */
function terminalStatus(type: string, response: Body): unknown {
  if (response.status === 'failed' || response.status === 'cancelled') return response.status;
  if (type === 'response.incomplete') return 'incomplete';
  return response.status ?? 'completed';
}

function responsesReader(): Reader {
  const items = new Map<number, Body>();
  // Items the stream introduced but never closed.
  const open = new Set<number>();
  /** `fields`: what a snapshot of the part says beside its text, such as its annotations. */
  type Part = { type: 'refusal' | 'output_text'; value: string; fields?: Body };
  const parts = new Map<number, Map<number, Part>>();
  let conflict = false;
  function addText(index: number, slot: number, type: Part['type'], value: unknown, delta = false, fields?: Body): void {
    if (typeof value !== 'string' || !value) return;
    const content = parts.get(index) ?? new Map<number, Part>();
    const part = content.get(slot);
    const previous = part?.value ?? '';
    content.set(slot, { type, value: delta ? previous + value : mergeDoneText(previous, value), fields: { ...part?.fields, ...fields } });
    parts.set(index, content);
    if (!items.has(index)) items.set(index, { type: 'message' });
  }
  function addPart(index: number, slot: number, part: Body): void {
    if (part.type === 'output_text') addText(index, slot, part.type, part.text, false, part);
    if (part.type === 'refusal') addText(index, slot, part.type, part.refusal, false, part);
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
  function addItem(index: number, raw: Body): void {
    const { arguments: args, ...fields } = raw;
    const item = { ...items.get(index), ...fields };
    if (item.type === 'message') {
      if (Array.isArray(raw.content)) {
        raw.content.forEach((part, position) => addPart(index, position, objectValue(part)));
      } else addText(index, 0, 'output_text', raw.content);
    } else if (item.type === 'function_call') addArguments(item, args);
    else if (args !== undefined) item.arguments = args;
    items.set(index, item);
  }
  /** A later snapshot without a status ends the `in_progress` an earlier event gave the item. */
  function clearStaleProgress(index: number, raw: Body): void {
    const item = items.get(index);
    if (raw.status === undefined && item?.status === 'in_progress') delete item.status;
  }
  /** The terminal item a streamed one already holds: by ID, then by position, then the first of its kind. */
  function streamedIndex(item: Body, position: number, taken: Set<number>): number {
    const id = nonEmptyString(item.id);
    const callId = nonEmptyString(item.call_id);
    let maxIndex = -1;
    let sameKind: number | undefined;
    for (const [index, streamed] of items) {
      maxIndex = Math.max(maxIndex, index);
      if (taken.has(index)) continue;
      if ((id !== undefined && streamed.id === id) || (callId !== undefined && streamed.call_id === callId)) return index;
      if (sameKind === undefined && sameItem(streamed, item)) sameKind = index;
    }
    const atPosition = items.get(position);
    if (!taken.has(position) && (!atPosition || sameItem(atPosition, item))) return position;
    return sameKind ?? maxIndex + 1;
  }
  /** A terminal output can repeat only some items, or empty shells of them: it adds to what streamed. */
  function reconcile(output: unknown[], completed: boolean): void {
    const taken = new Set<number>();
    output.forEach((raw, position) => {
      const item = objectValue(raw);
      const index = streamedIndex(item, position, taken);
      taken.add(index);
      addItem(index, item);
      // A status the terminal snapshot states stands, even `in_progress`; only a completed answer ends an earlier one.
      // A cut answer's snapshot does not close an item the stream left open.
      if (completed) {
        open.delete(index);
        clearStaleProgress(index, item);
      }
    });
  }
  const failed = (message: string): Body => ({ status: 'failed', error: { message } });
  const conflicting = (): Body => failed('The upstream sent tool arguments that contradict the ones it streamed');
  let head: Body = {};
  // A background job the upstream accepted: unless a terminal event follows, retrying would start another.
  let queued = false;
  /** The whole response, once its terminal event says how it ended. */
  function finishResponse(type: string, response: Body): Body {
    const status = terminalStatus(type, response);
    if (Array.isArray(response.output)) reconcile(response.output, status === 'completed');
    if (conflict) return conflicting();
    for (const [outputIndex, content] of parts) {
      const item = items.get(outputIndex);
      if (item?.type === 'message') {
        item.content = ordered(content).map(({ type, value, fields }) => (
          { ...fields, type, [type === 'refusal' ? 'refusal' : 'text']: value }
        ));
      }
    }
    if (status === 'incomplete') {
      // A cut answer leaves unfinished every call it was still writing: one in progress, or one it never closed.
      for (const [outputIndex, item] of items) {
        if (item.type !== 'function_call' || item.status === 'completed') continue;
        if (item.status === 'in_progress' || open.has(outputIndex)) item.status = 'incomplete';
      }
    }
    if (status === 'completed') {
      // A completed answer finished the items it never closed; a terminal `in_progress` still stands.
      for (const outputIndex of open) {
        const item = items.get(outputIndex);
        if (item?.status === 'in_progress') delete item.status;
      }
    }
    // An unfinished call is left out of the answer, so only a finished one needs its name.
    for (const item of items.values()) {
      const unfinished = item.status === 'incomplete' || item.status === 'in_progress';
      if (item.type === 'function_call' && !unfinished && !nonEmptyString(item.name)) {
        return failed('The upstream sent tool arguments without declaring a tool call');
      }
    }
    // An output of another type stays as sent, so the envelope check rejects it.
    const output = response.output == null || Array.isArray(response.output) ? ordered(items) : response.output;
    const usage = mergeUsage(head.usage, response.usage);
    return {
      ...response,
      id: nonEmptyString(response.id) ?? head.id,
      model: nonEmptyString(response.model) ?? head.model,
      ...(usage ? { usage } : {}),
      status,
      output,
    };
  }
  return (type, frame) => {
    if (type === '[EOF]') return queued ? { status: 'queued' } : null;
    const index = typeof frame.output_index === 'number' ? frame.output_index : 0;
    const slot = typeof frame.content_index === 'number' ? frame.content_index : 0;
    if (type === 'response.created') {
      head = objectValue(frame.response);
      if (head.status === 'queued' && nonEmptyString(head.id)) queued = true;
    }
    if (type === 'response.queued' && (nonEmptyString(objectValue(frame.response).id) || nonEmptyString(head.id))) {
      queued = true;
    }
    if (type === 'response.output_item.added' || type === 'response.output_item.done') {
      const raw = objectValue(frame.item);
      addItem(index, raw);
      if (type === 'response.output_item.done') {
        open.delete(index);
        clearStaleProgress(index, raw);
      } else open.add(index);
    }
    if (type === 'response.output_text.delta') addText(index, slot, 'output_text', frame.delta, true);
    if (type === 'response.refusal.delta') addText(index, slot, 'refusal', frame.delta, true);
    if (type === 'response.output_text.done') addText(index, slot, 'output_text', frame.text);
    if (type === 'response.refusal.done') addText(index, slot, 'refusal', frame.refusal);
    if (type === 'response.content_part.done') addPart(index, slot, objectValue(frame.part));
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
    if (conflict) return conflicting();
    if (type !== 'response.completed' && type !== 'response.incomplete') return null;
    return finishResponse(type, objectValue(frame.response));
  };
}
