/**
 * Parse raw SSE bytes from a streaming response into a structured response
 * object matching the non-streaming format. Handles both OpenAI and Anthropic SSE.
 */

import { isDeepStrictEqual } from 'node:util';
import { isResponsesCall, parseToolArguments, type RequestFormat } from './tools.js';

const decoder = new TextDecoder();

/** An SSE line may end in CRLF, LF or CR. */
const SSE_LINE_ENDING = /\r\n|\n|\r/;

/**
 * A blank line ends an SSE event. Lines end in CRLF, LF or CR (SSE spec), so
 * match two consecutive line endings in any mix. A CR followed by LF is one
 * CRLF ending, never two.
 */
export const SSE_EVENT_DELIMITER = /(?:\r\n|\n|\r(?!\n))(?:\r\n|\n|\r(?!\n))/;

export interface DecodedSseEvent {
  /** The whole event, as received. */
  raw: string;
  /** The `event` field, or the payload's own `type` when the event has none. */
  type: string;
  /** The JSON object in the event's data, if it holds one. */
  payload: Record<string, unknown> | undefined;
  /** The choices of a Chat Completions payload. */
  choices?: ChatChoiceDelta[];
}

/**
 * Decode one whole SSE event. Streaming checks, index remapping and the buffered
 * replay all read events through this function, so they agree on what an event says.
 *
 * As the SSE spec says, one space after a field's colon is optional, and the
 * payload is all of the event's `data` lines joined with newlines.
 */
export function decodeSseEvent(raw: string, format: RequestFormat): DecodedSseEvent {
  let type = '';
  const dataLines: string[] = [];
  for (const line of raw.split(SSE_LINE_ENDING)) {
    if (line === '') continue;
    if (line.startsWith('data:')) {
      dataLines.push(line.slice('data:'.length).replace(/^ /, ''));
      continue;
    }
    if (line.startsWith('event:')) type = line.slice('event:'.length).trim();
  }

  const data = dataLines.join('\n');
  if (data === '' || data === '[DONE]') return { raw, type, payload: undefined };

  let payload: DecodedSseEvent['payload'];
  try {
    const parsed: unknown = JSON.parse(data);
    if (typeof parsed === 'object' && parsed !== null) payload = parsed as Record<string, unknown>;
  } catch { /* not JSON */ }

  if (!type && typeof payload?.type === 'string') type = payload.type;
  return { raw, type, payload, choices: format === 'openai' && payload ? readChatChoices(payload) : undefined };
}

/** Write one SSE event that is named after its payload's type. */
export function encodeSseEvent(payload: { type: string } & Record<string, unknown>): string {
  return `event: ${payload.type}\ndata: ${JSON.stringify(payload)}\n\n`;
}

/**
 * Give an event another payload: its other fields, one `data` line and a blank line, all
 * with the same line ending. Reusing the received endings could join a CR and an LF from
 * different lines into one CRLF and lose the blank line.
 */
export function rewriteSseData(raw: string, payload: Record<string, unknown>): string {
  const ending = SSE_LINE_ENDING.exec(raw)?.[0] ?? '\n';
  const fields = raw.split(SSE_LINE_ENDING).filter(line => line !== '' && !line.startsWith('data:'));
  return [...fields, `data: ${JSON.stringify(payload)}`, '', ''].join(ending);
}

interface ChatToolDelta {
  index: number;
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface ChatChoiceDelta {
  index: number;
  choice: { delta?: Record<string, unknown>; finish_reason?: string | null };
  toolCalls: ChatToolDelta[];
}

/**
 * Read the choices of a Chat Completions chunk and the tool calls in their deltas. A choice or
 * call that comes without an index, as some providers send them, gets its place in the list.
 */
function readChatChoices(payload: Record<string, unknown>): ChatChoiceDelta[] {
  const withIndex = <T extends object>(list: unknown): (T & { index: number })[] =>
    (Array.isArray(list) ? list as (Partial<T & { index: number }> | null)[] : []).map((entry, position) =>
      ({ ...entry, index: typeof entry?.index === 'number' ? entry.index : position }) as T & { index: number });
  return withIndex<ChatChoiceDelta['choice']>(payload.choices)
    .map(choice => ({ index: choice.index, choice, toolCalls: withIndex<ChatToolDelta>(choice.delta?.tool_calls) }));
}

/** The events that end a Responses stream with the whole response, and the status each stands for. */
export const RESPONSES_END_STATUS = new Map([
  ['response.completed', 'completed'],
  ['response.incomplete', 'incomplete'],
  ['response.failed', 'failed'],
]);

/** The response a Responses API event carries. The API nests it; some providers send it flat. */
export function unwrapResponsesEnvelope(payload: Record<string, unknown>): Record<string, unknown> {
  return (payload.response ?? payload) as Record<string, unknown>;
}

/** An item of a Responses API output, of which any field may be missing. */
export interface OutputItem extends Record<string, unknown> {
  content?: unknown;
}

/**
 * Tells the items of one Responses stream apart. Some providers name an item by its ID alone,
 * at first or throughout. The result of `read` is an item's upstream index, or its ID if it
 * came without an index at first.
 */
export function createItemKeys() {
  /** The key of each item that has an ID. */
  const byId = new Map<unknown, unknown>();
  /** The IDs of the items that came without an index at first, by the index they got later. */
  const lateIndexes = new Map<unknown, unknown>();
  const read = ({ output_index: index, item_id: itemId, item }: Record<string, unknown>): unknown => {
    const id = (item as OutputItem | undefined)?.id ?? itemId;
    const early = byId.get(id);
    if (id && early === id && index !== undefined) lateIndexes.set(index, id);
    const key = lateIndexes.get(index) ?? index ?? early ?? id;
    if (id) byId.set(id, key);
    return key;
  };
  return { byId, lateIndexes, read };
}

/** Whether two finished items with different IDs hold the same. Some providers give an item a new ID at the end. */
export function haveSameContent(a: OutputItem, b: OutputItem): boolean {
  return isDeepStrictEqual({ ...a, id: undefined, status: undefined }, { ...b, id: undefined, status: undefined });
}

/** Whether an item in a whole response is one that was streamed. */
function isSameItem(streamed: OutputItem, item: OutputItem | null): boolean {
  if (!item) return false;
  return (!!item.id && item.id === streamed.id) || (!!item.call_id && item.call_id === streamed.call_id)
    || haveSameContent(streamed, item);
}

/**
 * The output of a whole response with the finished items that were only streamed. Upstream may
 * leave some out at the end, and a tool call among them would be lost. Of an item in both, the
 * version in the whole response counts.
 */
function mergeOutput(streamed: OutputItem[], output: OutputItem[]): OutputItem[] {
  const merged: OutputItem[] = [];
  let next = 0;
  for (const item of streamed) {
    const position = output.findIndex(other => isSameItem(item, other));
    if (position < 0) {
      merged.push(item);
    } else {
      merged.push(...output.slice(next, position + 1));
      next = Math.max(next, position + 1);
    }
  }
  return [...merged, ...output.slice(next)];
}

/**
 * How an event ends its response, or undefined when more is to come. The first ending of a
 * stream stands. A stream without one broke off, whatever it held by then. Of several Chat
 * Completions choices each has a finish reason of its own, which ends only that choice.
 *
 * Some Chat Completions providers send `[DONE]` without a finish reason, and an Anthropic
 * stream may stop at its stop reason, so either of the two events ends those formats. A
 * Responses stream ends only with the event that carries the whole response.
 */
export function readEnding({ raw, type, payload, choices }: DecodedSseEvent, format: RequestFormat): 'finished' | 'failed' | undefined {
  if (format === 'openai-responses' && payload && RESPONSES_END_STATUS.has(type)) return 'finished';
  if (type === 'error' || payload?.type === 'error' || payload?.error) return 'failed';
  let isFinished = false;
  if (format === 'openai') {
    isFinished = payload ? !!choices?.some(({ choice }) => choice.finish_reason) : /^data: ?\[DONE\]$/m.test(raw);
  } else if (format === 'anthropic' && payload) {
    isFinished = type === 'message_stop'
      || (type === 'message_delta' && !!(payload.delta as { stop_reason?: unknown } | undefined)?.stop_reason);
  }
  return isFinished ? 'finished' : undefined;
}

/**
 * Parse OpenAI SSE format into a non-streaming response object.
 *
 * OpenAI SSE lines look like:
 *   data: {"id":"...","choices":[{"delta":{"content":"Hi"}}]}
 *   data: [DONE]
 */
function parseOpenAISSE(events: Iterable<DecodedSseEvent>): Record<string, unknown> {
  let id = '';
  let model = '';
  interface ToolCall { id: string; type: string; function: { name: string; arguments: string } }
  const emptyChoice = () => ({ content: '', finishReason: '', toolCalls: [] as ToolCall[] });
  const parsed = [emptyChoice()];

  for (const { payload: chunk, choices = [] } of events) {
    if (!chunk) continue;

    if (chunk.id) id = chunk.id as string;
    if (chunk.model) model = chunk.model as string;

    for (const { index, choice, toolCalls: deltas } of choices) {
      const target = parsed[index] ??= emptyChoice();
      if (choice.finish_reason) target.finishReason = choice.finish_reason;
      if (typeof choice.delta?.content === 'string') target.content += choice.delta.content;

      const { toolCalls } = target;
      for (const tc of deltas) {
        // Some providers repeat the ID in every piece of a call.
        if (tc.id && tc.id !== toolCalls[tc.index]?.id) {
          toolCalls[tc.index] = {
            id: tc.id,
            type: tc.type ?? 'function',
            function: {
              name: tc.function?.name ?? '',
              arguments: tc.function?.arguments ?? '',
            },
          };
        } else if (tc.function?.arguments && toolCalls[tc.index] != null) {
          toolCalls[tc.index]!.function.arguments += tc.function.arguments;
        }
      }
    }
  }

  const choices = parsed.map(({ content, finishReason, toolCalls }, index) => ({
    index,
    message: toolCalls.length > 0
      ? { role: 'assistant', content: content || null, tool_calls: toolCalls.filter(Boolean) }
      : { role: 'assistant', content },
    finish_reason: finishReason,
  }));
  return { id, model, choices: choices.filter(Boolean) };
}

/** Append a streamed string fragment to a block field, ignoring non-string values. */
function appendFragment(builder: Record<string, unknown>, field: string, fragment: unknown): void {
  if (typeof fragment === 'string') {
    builder[field] = ((builder[field] as string) ?? '') + fragment;
  }
}

/**
 * Give a streamed tool_use block its input. Text that does not parse stays as it came,
 * so that nobody takes the block for a call without arguments.
 */
function setToolInput(builder: Record<string, unknown>): void {
  const { input_json: json } = builder;
  if (builder.type !== 'tool_use' || json === undefined) return;
  builder.input = parseToolArguments(json) ?? json;
  delete builder.input_json;
}

/** What a stream says about its own end. */
interface StreamEnd {
  ending?: ReturnType<typeof readEnding>;
  /** Whether a tool call was started but never finished, even if the response was. */
  hasOpenCall?: boolean;
}

/**
 * Parse Anthropic SSE format into a non-streaming response object.
 *
 * Anthropic SSE uses event types:
 *   event: content_block_start / content_block_delta / content_block_stop
 *   event: message_delta / message_stop
 */
function parseAnthropicSSE(events: Iterable<DecodedSseEvent>, stream: StreamEnd): Record<string, unknown> {
  let id = '';
  let model = '';
  let stopReason = '';
  const contentBlocks: Record<string, unknown>[] = [];

  // Track in-progress blocks by index
  const blockBuilders: Map<number, Record<string, unknown>> = new Map();
  const storeBlock = (idx: number, block: Record<string, unknown>): void => {
    setToolInput(block);
    contentBlocks[idx] = block;
  };

  for (const { type: event, payload: data } of events) {
    if (!data) continue;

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
        switch (delta.type) {
          case 'text_delta':
            appendFragment(builder, 'text', delta.text);
            break;
          case 'input_json_delta':
            appendFragment(builder, 'input_json', delta.partial_json);
            break;
          case 'thinking_delta':
            if (builder.type === 'thinking') appendFragment(builder, 'thinking', delta.thinking);
            break;
          case 'signature_delta':
            if (builder.type === 'thinking') appendFragment(builder, 'signature', delta.signature);
            break;
        }
      }
    } else if (event === 'content_block_stop') {
      const idx = data.index as number;
      const builder = blockBuilders.get(idx);
      if (builder) {
        storeBlock(idx, builder);
        blockBuilders.delete(idx);
      }
    } else if (event === 'message_delta') {
      const delta = data.delta as Record<string, unknown> | undefined;
      if (delta?.stop_reason) stopReason = delta.stop_reason as string;
    }
  }

  // Keep the blocks that never got their stop event: one may be a call for the buyer.
  for (const [idx, builder] of blockBuilders) {
    if (builder.type === 'tool_use') stream.hasOpenCall = true;
    storeBlock(idx, builder);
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
 *          response.output_item.done / response.completed, incomplete or failed
 */
function parseOpenAIResponsesSSE(events: Iterable<DecodedSseEvent>, stream: StreamEnd): Record<string, unknown> {
  let id = '';
  let model = '';
  let status = '';
  let endResponse: Record<string, unknown> = {};
  const keys = createItemKeys();
  const outputItems = new Map<unknown, OutputItem>();
  /** The finished items by index, or as they came if any has none. */
  const listItems = (): OutputItem[] => {
    const entries = [...outputItems];
    if (entries.every(([key]) => typeof key === 'number')) entries.sort(([a], [b]) => (a as number) - (b as number));
    return entries.map(([, item]) => item);
  };

  // Track in-progress output items by key
  const builders: Map<unknown, Record<string, unknown>> = new Map();

  for (const { type: event, payload: data } of events) {
    if (!data) continue;

    const endStatus = RESPONSES_END_STATUS.get(event);
    if (event === 'response.created' || endStatus) {
      const response = unwrapResponsesEnvelope(data);
      if (response.id) id = response.id as string;
      if (response.model) model = response.model as string;
      status = (response.status as string | undefined) ?? endStatus ?? status;
      if (endStatus) endResponse = response;
      // If the end event has output, go by it. Some providers leave
      // it empty after sending the items one by one.
      if (endStatus && Array.isArray(response.output) && response.output.length > 0) {
        const output = response.output as OutputItem[];
        stream.hasOpenCall = [...builders.values()].some(call =>
          isResponsesCall(call) && !output.some(item => isSameItem(call, item)));
        return { ...response, status, output: mergeOutput(listItems(), output) };
      }
    } else if (event === 'response.output_item.added') {
      const idx = keys.read(data);
      const item = data.item as Record<string, unknown>;
      if (item) {
        builders.set(idx, { ...item });
      }
    } else if (event === 'response.output_text.delta') {
      const idx = keys.read(data);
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
      const idx = keys.read(data);
      const builder = builders.get(idx);
      const part = data.part as Record<string, unknown>;
      if (builder && part) {
        if (!Array.isArray(builder.content)) builder.content = [];
        (builder.content as unknown[]).push({ ...part });
      }
    } else if (event === 'response.function_call_arguments.delta') {
      const idx = keys.read(data);
      const builder = builders.get(idx);
      if (builder) appendFragment(builder, 'arguments', data.delta);
    } else if (event === 'response.output_item.done') {
      const idx = keys.read(data);
      const item = data.item as Record<string, unknown>;
      if (item) {
        // An item without any identity must not take the place of another one.
        outputItems.set(idx ?? item, item);
        builders.delete(idx);
      }
    }
  }

  // Fill in any remaining builders that didn't get a done event
  for (const [idx, builder] of builders) {
    if (outputItems.has(idx)) continue;
    outputItems.set(idx, builder);
    if (isResponsesCall(builder)) stream.hasOpenCall = true;
  }

  return {
    ...endResponse,
    id,
    object: 'response',
    model,
    output: listItems(),
    status,
  };
}

/** A streamed response in its non-streaming form. */
export interface ParsedResponse {
  response: Record<string, unknown>;
  /** Whether the stream finished the response, with no tool call left open. A plain JSON body is always whole. */
  isComplete: boolean;
}

/**
 * Parse raw SSE bytes into a structured response object. `choiceCount` is the number of Chat
 * Completions choices that the request asked for.
 */
export function parseSSEResponse(sseBytes: Uint8Array, format: RequestFormat, choiceCount: unknown = 1): ParsedResponse {
  const text = decoder.decode(sseBytes);

  // If the body looks like plain JSON (no SSE markers), parse it directly.
  // This handles cases where the provider returns a non-streaming response
  // from a streaming endpoint (e.g. error responses, or testing mocks).
  if (!/(?:^|[\r\n])(?:data|event):/.test(text)) {
    try {
      return { response: JSON.parse(text) as Record<string, unknown>, isComplete: true };
    } catch {
      // Fall through to SSE parsing
    }
  }

  const stream: StreamEnd = {};
  /** Whether each Chat Completions choice has finished, by index. */
  const choicesDone = new Map<number, boolean>();
  const hasOpenChoice = (): boolean => [...choicesDone.values()].includes(false);
  function* readEvents(): IterableIterator<DecodedSseEvent> {
    for (const raw of text.split(SSE_EVENT_DELIMITER)) {
      const event = decodeSseEvent(raw, format);
      for (const { index, choice } of event.choices ?? []) {
        choicesDone.set(index, !!choice.finish_reason || !!choicesDone.get(index));
      }
      const ending = readEnding(event, format);
      const endsOneChoice = ending === 'finished' && !!event.choices
        && (choicesDone.size < Number(choiceCount) || hasOpenChoice());
      if (!endsOneChoice) stream.ending ??= ending;
      yield event;
    }
    // Upstream may send fewer choices than asked for.
    if (choicesDone.size > 0 && !hasOpenChoice()) stream.ending ??= 'finished';
  }
  const parse = { openai: parseOpenAISSE, 'openai-responses': parseOpenAIResponsesSSE, anthropic: parseAnthropicSSE }[format];
  const response = parse(readEvents(), stream);
  return { response, isComplete: stream.ending === 'finished' && !stream.hasOpenCall };
}

/** The events that stream one block of a whole Anthropic message. */
function anthropicBlockEvents(block: Record<string, unknown>, index: number): ({ type: string } & Record<string, unknown>)[] {
  let empty: Record<string, unknown> = {};
  let deltas: Record<string, unknown>[] = [];
  if (block.type === 'text') {
    empty = { text: '' };
    deltas = [{ type: 'text_delta', text: block.text }];
  } else if (block.type === 'thinking') {
    empty = { thinking: '', signature: '' };
    deltas = [{ type: 'thinking_delta', thinking: block.thinking }, { type: 'signature_delta', signature: block.signature }];
  } else if (block.type === 'tool_use') {
    empty = { input: {} };
    deltas = [{ type: 'input_json_delta', partial_json: JSON.stringify(block.input ?? {}) }];
  }
  return [
    { type: 'content_block_start', index, content_block: { ...block, ...empty } },
    ...deltas.map(delta => ({ type: 'content_block_delta', index, delta })),
    { type: 'content_block_stop', index },
  ];
}

/**
 * Write a plain response body as the SSE events that a stream of its format would have sent.
 * The items of a Responses API response stay in its last event; the buyer's stream sends them.
 *
 * A body that is no response becomes an `error` event, which every format's clients read and
 * which a relay ends a broken stream with. Like the node's own errors it leaves out what the
 * upstream wrote, as that may name the seller's account.
 */
export function plainBodyToSseEvents(body: string, format: RequestFormat): string[] {
  let response: Record<string, unknown> = {};
  try {
    response = Object(JSON.parse(body)) as Record<string, unknown>;
  } catch { /* not JSON, so no response */ }

  if (format === 'openai' && Array.isArray(response.choices)) {
    const choices = (response.choices as { message?: { tool_calls?: unknown } }[]).map(({ message, ...choice }) => {
      const calls = message?.tool_calls;
      const toolCalls = Array.isArray(calls) ? calls.map((call: object, index) => ({ index, ...call })) : undefined;
      return { ...choice, delta: { ...message, tool_calls: toolCalls } };
    });
    return [`data: ${JSON.stringify({ ...response, object: 'chat.completion.chunk', choices })}\n\n`, 'data: [DONE]\n\n'];
  }
  if (format === 'anthropic' && Array.isArray(response.content)) {
    const { content, stop_reason = null, stop_sequence = null, usage } = response;
    return [
      { type: 'message_start', message: { ...response, content: [], stop_reason: null, stop_sequence: null } },
      ...(content as Record<string, unknown>[]).flatMap(anthropicBlockEvents),
      { type: 'message_delta', delta: { stop_reason, stop_sequence }, usage },
      { type: 'message_stop' },
    ].map(encodeSseEvent);
  }
  if (format === 'openai-responses' && Array.isArray(response.output)) {
    const endType = `response.${response.status as string}`;
    return [
      { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
      { type: RESPONSES_END_STATUS.has(endType) ? endType : 'response.completed', response },
    ].map(encodeSseEvent);
  }

  const { type = 'api_error', code } = Object(response.error) as { type?: unknown; code?: unknown };
  return [encodeSseEvent({ type: 'error', error: { type, code, message: 'Upstream error' } })];
}
