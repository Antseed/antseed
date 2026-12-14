import type { ServiceApiProtocol } from './types.js';
import { isRecord, isSseFailure, objectValue, parseJsonObject, parseSseBuffer } from './utils.js';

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

/** Usage frames are cumulative, not increments. Null fields don't replace earlier counts. */
function mergeUsage(previous: unknown, value: unknown): Body | undefined {
  if (!isRecord(previous) && !isRecord(value)) return undefined;
  const usage = { ...objectValue(previous) };
  const next = objectValue(value);
  for (const [total, details] of USAGE_BREAKDOWNS) {
    if (next[total] != null && next[details] == null) delete usage[details];
  }
  for (const [key, field] of Object.entries(next)) {
    if (field != null) usage[key] = field;
  }
  return usage;
}

/** A seller can stream even when the client requested one JSON answer. Only fully dispatched
 * events count: a pending block at EOF cannot finish an answer. Return the source protocol's
 * envelope so error handling, tool validation and rendering are identical to a JSON reply. */
export function bufferedSseAnswer(from: ServiceApiProtocol, body: Uint8Array): Body | null {
  const text = new TextDecoder().decode(body);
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
      // A relay may write the failure as plain text.
      const plain = frame ? '' : event.data.trim();
      return {
        ...nested,
        status: type === 'response.failed' ? 'failed' : 'cancelled',
        error: nested.error ?? frame?.error ?? (plain ? { message: plain } : undefined),
      };
    }
    if (isSseFailure(event, frame)) {
      return { type: 'error', error: frame?.error ?? frame ?? { message: event.data || 'Upstream error' } };
    }
    if (!frame) return null;
    // A terminal event without its response cannot tell how the answer ended, whatever came before it.
    if (responses && (type === 'response.completed' || type === 'response.incomplete') && !isRecord(frame.response)) {
      return null;
    }
    answer = read(type, frame);
    if (answer && (responses || type === 'message_stop')) break;
  }
  return answer;
}

function chatReader(): Reader {
  const head: Body = {};
  const message: Body = {};
  const calls = new Map<number, { id?: string; type: string; function: { name: string; arguments: string } }>();
  const slots = new Map<number, number>();
  const ids = new Map<string, number>();
  let lastSlot: number | undefined;
  let sawChoice = false;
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
      // Compatible servers can reuse one index for parallel calls; their IDs still identify them.
      const id = typeof part.id === 'string' ? part.id : '';
      let slot = ids.get(id) ?? (typeof part.index === 'number' ? slots.get(part.index) : lastSlot);
      const previousId = slot === undefined ? undefined : calls.get(slot)?.id;
      if (slot === undefined || (id && previousId && id !== previousId)) slot = calls.size;
      lastSlot = slot;
      if (typeof part.index === 'number') slots.set(part.index, slot);
      if (id) ids.set(id, slot);
      const call = calls.get(slot) ?? { type: 'function', function: { name: '', arguments: '' } };
      const fn = objectValue(part.function);
      if (id) call.id = id;
      // Compatible servers repeat `name: ""` on argument chunks; it does not rename the call.
      if (typeof fn.name === 'string' && fn.name.length > 0) call.function.name = fn.name;
      if (typeof fn.arguments === 'string') call.function.arguments += fn.arguments;
      calls.set(slot, call);
    }
    if (!sawChoice || (!choice.finish_reason && type !== '[DONE]')) return null;
    if (calls.size) message.tool_calls = ordered(calls);
    return { ...head, choices: [{ message, finish_reason: choice.finish_reason }] };
  };
}

function messagesReader(): Reader {
  const blocks = new Map<number, Body>();
  const inputs = new Map<number, string>();
  let message: Body = {};
  return (type, frame) => {
    const index = typeof frame.index === 'number' ? frame.index : 0;
    const delta = objectValue(frame.delta);
    if (type === 'message_start') message = objectValue(frame.message);
    if (type === 'content_block_start') blocks.set(index, objectValue(frame.content_block));
    if (type === 'content_block_delta') {
      const block = blocks.get(index) ?? {};
      if (typeof delta.text === 'string') {
        block.type = 'text';
        block.text = (block.text ?? '') + delta.text;
      } else if (typeof delta.thinking === 'string') {
        block.type = 'thinking';
        block.thinking = (block.thinking ?? '') + delta.thinking;
      } else if (typeof delta.partial_json === 'string') {
        // As a live translation does, tool input without its block start is a tool call of its own.
        if (block.type === undefined) {
          const tools = [...blocks.values()].filter((other) => other.type === 'tool_use').length;
          Object.assign(block, { type: 'tool_use', id: `call_${tools + 1}`, name: 'tool', input: {} });
        }
        inputs.set(index, (inputs.get(index) ?? '') + delta.partial_json);
      }
      blocks.set(index, block);
    }
    if (type === 'message_delta') {
      message.usage = mergeUsage(message.usage, frame.usage);
      message.stop_reason = delta.stop_reason;
    }
    if (type !== 'message_stop' && !message.stop_reason) return null;
    for (const [slot, block] of blocks) {
      const args = inputs.get(slot);
      if (args) block.input = parseJsonObject(args) ?? args;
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

function sameJson(a: string, b: string): boolean {
  try {
    return JSON.stringify(JSON.parse(a)) === JSON.stringify(JSON.parse(b));
  } catch {
    return false;
  }
}

/** Whether two items can be the same output item: the same kind, and no IDs that tell them apart. */
function sameItem(a: Body, b: Body): boolean {
  if (a.type !== undefined && a.type !== b.type) return false;
  return ['id', 'call_id'].every((key) => !nonEmptyString(a[key]) || !nonEmptyString(b[key]) || a[key] === b[key]);
}

function responsesReader(): Reader {
  const items = new Map<number, Body>();
  type Part = { type: 'refusal' | 'output_text'; value: string };
  const parts = new Map<number, Map<number, Part>>();
  let conflict = false;
  function addText(index: number, slot: number, type: Part['type'], value: unknown, delta = false): void {
    if (typeof value !== 'string' || !value) return;
    const content = parts.get(index) ?? new Map<number, Part>();
    const previous = content.get(slot)?.value ?? '';
    content.set(slot, { type, value: delta ? previous + value : mergeDoneText(previous, value) });
    parts.set(index, content);
    if (!items.has(index)) items.set(index, { type: 'message' });
  }
  function addPart(index: number, slot: number, part: Body): void {
    if (part.type === 'output_text') addText(index, slot, part.type, part.text);
    if (part.type === 'refusal') addText(index, slot, part.type, part.refusal);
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
    items.set(index, item);
  }
  /** The terminal item a streamed one already holds: by ID, then by position, then the first of its kind. */
  function streamedIndex(item: Body, position: number, taken: Set<number>): number {
    const free = [...items].filter(([index]) => !taken.has(index));
    const byId = free.find(([, streamed]) => ['id', 'call_id'].some((key) => {
      const id = nonEmptyString(item[key]);
      return id !== undefined && streamed[key] === id;
    }));
    if (byId) return byId[0];
    const atPosition = items.get(position);
    if (!taken.has(position) && (!atPosition || sameItem(atPosition, item))) return position;
    const sameKind = free.find(([, streamed]) => sameItem(streamed, item));
    if (sameKind) return sameKind[0];
    return Math.max(-1, ...items.keys()) + 1;
  }
  /** A terminal output can repeat only some items, or empty shells of them: it adds to what streamed. */
  function reconcile(output: unknown[]): void {
    const taken = new Set<number>();
    output.forEach((raw, position) => {
      const item = objectValue(raw);
      const index = streamedIndex(item, position, taken);
      taken.add(index);
      addItem(index, item);
    });
  }
  const conflicting = (): Body => ({
    status: 'failed',
    error: { message: 'The upstream sent tool arguments that contradict the ones it streamed' },
  });
  let head: Body = {};
  return (type, frame) => {
    const index = typeof frame.output_index === 'number' ? frame.output_index : 0;
    const slot = typeof frame.content_index === 'number' ? frame.content_index : 0;
    if (type === 'response.created') head = objectValue(frame.response);
    if (type === 'response.output_item.added' || type === 'response.output_item.done') {
      addItem(index, objectValue(frame.item));
    }
    if (type === 'response.output_text.delta') addText(index, slot, 'output_text', frame.delta, true);
    if (type === 'response.refusal.delta') addText(index, slot, 'refusal', frame.delta, true);
    if (type === 'response.output_text.done') addText(index, slot, 'output_text', frame.text);
    if (type === 'response.refusal.done') addText(index, slot, 'refusal', frame.refusal);
    if (type === 'response.content_part.done') addPart(index, slot, objectValue(frame.part));
    if (type === 'response.function_call_arguments.delta' || type === 'response.function_call_arguments.done') {
      const item = items.get(index) ?? { type: 'function_call' };
      if (typeof frame.delta === 'string') {
        item.arguments = (typeof item.arguments === 'string' ? item.arguments : '') + frame.delta;
      }
      if (typeof frame.arguments === 'string') addArguments(item, frame.arguments);
      if (typeof frame.name === 'string') item.name = frame.name;
      if (typeof frame.call_id === 'string') item.call_id = frame.call_id;
      items.set(index, item);
    }
    if (conflict) return conflicting();
    if (type !== 'response.completed' && type !== 'response.incomplete') return null;
    const response = objectValue(frame.response);
    if (Array.isArray(response.output)) reconcile(response.output);
    if (conflict) return conflicting();
    for (const [outputIndex, content] of parts) {
      const item = items.get(outputIndex);
      if (item?.type === 'message') {
        item.content = ordered(content).map(({ type, value }) => type === 'refusal' ? { type, refusal: value } : { type, text: value });
      }
    }
    const status = response.status === 'failed' || response.status === 'cancelled' ? response.status
      : type === 'response.incomplete' ? 'incomplete' : response.status ?? 'completed';
    // An output that is no list stays as sent, so the envelope check rejects it.
    const output = response.output === undefined || Array.isArray(response.output) ? ordered(items) : response.output;
    const usage = mergeUsage(head.usage, response.usage);
    return {
      ...response,
      id: nonEmptyString(response.id) ?? head.id,
      model: nonEmptyString(response.model) ?? head.model,
      ...(usage ? { usage } : {}),
      status,
      output,
    };
  };
}
