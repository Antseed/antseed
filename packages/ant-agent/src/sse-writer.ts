/**
 * Write an answer in JSON as the events of a stream that the buyer already has: the reverse of `sse-parser.ts`, for a
 * provider that only returns the last answer of a tool loop.
 */

import type { RequestFormat } from './tools.js';
import { read } from './usage.js';

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const areObjects = (list: unknown): list is Json[] => Array.isArray(list) && list.every(isObject);

const event = (type: string, data: Json): string => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

/** How many content blocks the events in `sent` opened, and the index of one that they did not close. */
function sentBlocks(sent: string): { count: number; open?: unknown } {
  let count = 0;
  let open: unknown;
  for (const { payload: { index }, type } of read(sent).parts) {
    if (type === 'content_block_start') {
      count += 1;
      open = index;
    } else if (type === 'content_block_stop') open = undefined;
  }
  return { count, open };
}

/** The id that a Responses answer in `sent` opened with, the highest number of its events, and its items in the order they came: one that broke off `isOpen` and has what came of it. */
function sentItems(sent: string): { id?: unknown; latest: number; items: { index: unknown; item: Json; isOpen: boolean }[] } {
  const items: { index: unknown; item: Json; isOpen: boolean }[] = [];
  let id: unknown;
  let latest = -1;
  for (const { payload: { response, output_index: index, item, part, delta, sequence_number: number }, type } of read(sent).parts) {
    if (typeof number === 'number') latest = Math.max(latest, number);
    const open = items.find((known) => known.isOpen && known.index === index);
    if (type === 'response.created' && isObject(response)) id ??= response.id;
    else if (type === 'response.output_item.added' && isObject(item)) items.push({ index, item, isOpen: true });
    else if (type === 'response.output_item.done' && isObject(item)) {
      if (open) Object.assign(open, { item, isOpen: false });
      else items.push({ index, item, isOpen: false });
    } else if (open) {
      const content = areObjects(open.item.content) ? open.item.content : [];
      const last = content.at(-1);
      if (type === 'response.content_part.added' && isObject(part)) open.item.content = [...content, part];
      else if (type === 'response.output_text.delta' && last) last.text = `${last.text ?? ''}${delta}`;
      else if (type === 'response.refusal.delta' && last) last.refusal = `${last.refusal ?? ''}${delta}`;
      else if (type === 'response.function_call_arguments.delta') open.item.arguments = `${open.item.arguments ?? ''}${delta}`;
    }
  }
  return { id, latest, items };
}

function chatEvents({ choices, usage, ...rest }: Json): string | undefined {
  if (!areObjects(choices) || choices.length === 0 || !choices.every(({ message }) => isObject(message))) return undefined;
  const chunk = (data: Json): string => `data: ${JSON.stringify({ ...rest, object: 'chat.completion.chunk', ...data })}\n\n`;
  const answers = choices.map(({ message, finish_reason, ...choice }, at) => {
    const { tool_calls, ...delta } = message as Json;
    const calls = Array.isArray(tool_calls) ? { tool_calls: tool_calls.map((call: unknown, index) => ({ index, ...(call as Json) })) } : {};
    return chunk({ choices: [{ index: at, ...choice, delta: { ...delta, ...calls }, finish_reason: null }] })
      + chunk({ choices: [{ index: choice.index ?? at, delta: {}, finish_reason }] });
  });
  return `${answers.join('')}${usage ? chunk({ choices: [], usage }) : ''}data: [DONE]\n\n`;
}

/** A content block as it starts, and the deltas that fill it. */
function blockParts(block: Json): [Json, Json[]] {
  if (block.type === 'text') {
    const citations = Array.isArray(block.citations) ? block.citations.map((citation: unknown) => ({ type: 'citations_delta', citation })) : [];
    return [{ type: 'text', text: '' }, [{ type: 'text_delta', text: block.text }, ...citations]];
  }
  if (block.type === 'thinking') {
    const signature = block.signature ? [{ type: 'signature_delta', signature: block.signature }] : [];
    return [{ ...block, thinking: '', signature: '' }, [{ type: 'thinking_delta', thinking: block.thinking }, ...signature]];
  }
  if (isObject(block.input)) return [{ ...block, input: {} }, [{ type: 'input_json_delta', partial_json: JSON.stringify(block.input) }]];
  return [block, []];
}

function messagesEvents({ content, stop_reason, stop_sequence = null, usage, ...rest }: Json, sent: string, isStarted: boolean): string | undefined {
  if (!areObjects(content)) return undefined;
  const { count, open } = sentBlocks(sent);
  const none = { input_tokens: 0, output_tokens: 0 };
  return [
    isStarted ? '' : event('message_start', { message: { ...rest, content: [], stop_reason: null, stop_sequence: null, usage: none } }),
    open === undefined ? '' : event('content_block_stop', { index: open }),
    ...content.map((block, at) => {
      const index = count + at;
      const [content_block, deltas] = blockParts(block);
      return event('content_block_start', { index, content_block })
        + deltas.map((delta) => event('content_block_delta', { index, delta })).join('')
        + event('content_block_stop', { index });
    }),
    event('message_delta', { delta: { stop_reason, stop_sequence }, usage: usage ?? none }),
    event('message_stop', {}),
  ].join('');
}

/** An event before it has its number in the stream. */
type Unnumbered = [type: string, data: Json];

/** The events that fill a part of a message: its text or its refusal. */
function partEvents(part: Json, place: Json): Unnumbered[] {
  const [name, field] = part.type === 'refusal' ? ['response.refusal', 'refusal'] as const : ['response.output_text', 'text'] as const;
  if (typeof part[field] !== 'string') return [['response.content_part.added', { ...place, part }], ['response.content_part.done', { ...place, part }]];
  return [
    ['response.content_part.added', { ...place, part: { ...part, [field]: '' } }],
    [`${name}.delta`, { ...place, delta: part[field] }],
    [`${name}.done`, { ...place, [field]: part[field] }],
    ['response.content_part.done', { ...place, part }],
  ];
}

function responsesEvents(response: Json, sent: string, isStarted: boolean): string | undefined {
  const { output, status } = response;
  if (!areObjects(output) || status === 'in_progress' || status === 'queued') return undefined;
  const { id = response.id, latest, items } = sentItems(sent);
  const count = items.length;
  const earlier = items.map(({ item, isOpen }) => (isOpen ? { ...item, status: 'incomplete' } : item));
  const events: Unnumbered[] = [
    ...(isStarted ? [] : [['response.created', { response: { ...response, status: 'in_progress', output: [], usage: null } }] satisfies Unnumbered]),
    ...items.flatMap(({ index, isOpen }, at): Unnumbered[] => (isOpen ? [['response.output_item.done', { output_index: index, item: earlier[at] }]] : [])),
    ...output.flatMap((item, at): Unnumbered[] => {
      const place = { item_id: item.id, output_index: count + at };
      const done: Unnumbered = ['response.output_item.done', { output_index: count + at, item }];
      const added = (start: Json): Unnumbered => ['response.output_item.added', { output_index: count + at, item: { ...item, ...start } }];
      if (item.type === 'message' && areObjects(item.content)) {
        return [added({ status: 'in_progress', content: [] }), ...item.content.flatMap((part, content_index) => partEvents(part, { ...place, content_index })), done];
      }
      if (item.type === 'function_call' && typeof item.arguments === 'string') {
        return [
          added({ status: 'in_progress', arguments: '' }),
          ['response.function_call_arguments.delta', { ...place, delta: item.arguments }],
          ['response.function_call_arguments.done', { ...place, arguments: item.arguments }],
          done,
        ];
      }
      return [added({}), done];
    }),
    // The buyer has one answer: with the id it opened with, and every item at the index it came with.
    [status === 'incomplete' ? 'response.incomplete' : 'response.completed', { response: { ...response, id, output: [...earlier, ...output] } }],
  ];
  return events.map(([type, data], at) => event(type, { ...data, sequence_number: latest + 1 + at })).join('');
}

/**
 * `answer` as events that go on after those in `sent`: without a second start if the stream `isStarted`, with the
 * indexes after the ones it has, and with the usage in its end. Undefined if it is no answer of `format`, or a failure.
 */
export function answerAsEvents(answer: unknown, format: RequestFormat, sent: string, isStarted: boolean): string | undefined {
  if (!isObject(answer) || answer.error || answer.status === 'failed' || answer.status === 'cancelled') return undefined;
  const events = format === 'openai' ? chatEvents(answer)
    : format === 'anthropic' ? messagesEvents(answer, sent, isStarted) : responsesEvents(answer, sent, isStarted);
  // What was sent can have stopped inside an event.
  return events && `\n\n${events}`;
}
