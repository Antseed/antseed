/**
 * Parse raw SSE bytes from a streaming response into a structured response
 * object matching the non-streaming format. Handles both OpenAI and Anthropic SSE.
 */

import type { RequestFormat } from './tools.js';

const decoder = new TextDecoder();

/** An SSE line may end in CRLF, LF or CR. */
const SSE_LINE_ENDING = /\r\n|\n|\r/;

export interface DecodedSseEvent {
  /** The whole event, as received. */
  raw: string;
  /** The `event` field, or the payload's own `type` when the event has none. */
  type: string;
  /** The JSON object in the event's data, if it holds one. */
  payload: Record<string, unknown> | undefined;
}

/**
 * Decode one whole SSE event. Streaming checks, index remapping and the buffered
 * replay all read events through this function, so they agree on what an event says.
 *
 * As the SSE spec says, one space after a field's colon is optional, and the
 * payload is all of the event's `data` lines joined with newlines.
 */
export function decodeSseEvent(raw: string): DecodedSseEvent {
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
  return { raw, type, payload };
}

/**
 * Give an event another payload: its other fields, one `data` line and a blank line, all
 * with the same line ending. Reusing the received endings could join a CR and an LF from
 * different lines into one CRLF and lose the blank line.
 */
export function rewriteSseData({ raw, type }: DecodedSseEvent, payload: Record<string, unknown>): DecodedSseEvent {
  const ending = SSE_LINE_ENDING.exec(raw)?.[0] ?? '\n';
  const fields = raw.split(SSE_LINE_ENDING).filter(line => line !== '' && !line.startsWith('data:'));
  return { raw: [...fields, `data: ${JSON.stringify(payload)}`, '', ''].join(ending), type, payload };
}

interface ChatToolDelta {
  index: number;
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface ChatChoiceDelta {
  delta?: Record<string, unknown>;
  finish_reason?: string | null;
}

/**
 * Read the first choice of a Chat Completions chunk and the tool calls in its delta. A call
 * that comes without an index, as some providers send them, gets its place in the list.
 */
export function readChatToolDelta(payload: Record<string, unknown>): {
  choice: ChatChoiceDelta | undefined;
  toolCalls: ChatToolDelta[];
} {
  const choice = (Array.isArray(payload.choices) ? payload.choices[0] : undefined) as ChatChoiceDelta | undefined;
  const calls = choice?.delta?.tool_calls;
  if (!Array.isArray(calls)) return { choice, toolCalls: [] };
  const toolCalls = (calls as (Partial<ChatToolDelta> | null)[]).map((call, position) => ({
    ...call, index: typeof call?.index === 'number' ? call.index : position,
  }));
  return { choice, toolCalls };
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

/** Decode the events of an LF-normalized SSE stream one at a time, as they are read. */
function* decodeSseEvents(text: string): IterableIterator<DecodedSseEvent> {
  for (const event of text.split(/\n{2,}/)) {
    yield decodeSseEvent(event);
  }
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
  let content = '';
  let finishReason = '';
  const toolCalls: {
    id: string;
    type: string;
    function: { name: string; arguments: string };
  }[] = [];

  for (const { payload: chunk } of events) {
    if (!chunk) continue;

    if (chunk.id) id = chunk.id as string;
    if (chunk.model) model = chunk.model as string;

    const { choice, toolCalls: deltaCalls } = readChatToolDelta(chunk);
    if (!choice) continue;

    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta;
    if (!delta) continue;

    if (typeof delta.content === 'string') content += delta.content;

    for (const tc of deltaCalls) {
      if (tc.id) {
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

  const message: Record<string, unknown> = { role: 'assistant' };
  if (toolCalls.length > 0) {
    message.content = content || null;
    message.tool_calls = toolCalls.filter(Boolean);
  } else {
    message.content = content;
  }

  return {
    id,
    model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
  };
}

/**
 * Read a tool call's arguments, sent as JSON text or as an object. Returns undefined when
 * they are malformed or cut off. Models send an empty text for a tool without parameters,
 * but so does a call that stopped before its arguments, so `isFinished` tells them apart.
 */
export function parseToolArguments(args: unknown, isFinished: boolean): Record<string, unknown> | undefined {
  let value: unknown = args ?? '';
  if (typeof value === 'string') {
    if (value.trim() === '') return isFinished ? {} : undefined;
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return undefined;
    }
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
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
function setToolInput(builder: Record<string, unknown>, isFinished: boolean): void {
  if (builder.type !== 'tool_use') return;
  const { input_json: json = isFinished ? undefined : '' } = builder;
  if (json !== undefined) builder.input = parseToolArguments(json, isFinished) ?? json;
  delete builder.input_json;
}

/**
 * Parse Anthropic SSE format into a non-streaming response object.
 *
 * Anthropic SSE uses event types:
 *   event: content_block_start / content_block_delta / content_block_stop
 *   event: message_delta / message_stop
 */
function parseAnthropicSSE(events: Iterable<DecodedSseEvent>): Record<string, unknown> {
  let id = '';
  let model = '';
  let stopReason = '';
  const contentBlocks: Record<string, unknown>[] = [];

  // Track in-progress blocks by index
  const blockBuilders: Map<number, Record<string, unknown>> = new Map();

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
        setToolInput(builder, true);
        contentBlocks[idx] = builder;
        blockBuilders.delete(idx);
      }
    } else if (event === 'message_delta') {
      const delta = data.delta as Record<string, unknown> | undefined;
      if (delta?.stop_reason) stopReason = delta.stop_reason as string;
    }
  }

  // Keep the blocks that never got their stop event: one may be a call for the buyer.
  for (const [idx, builder] of blockBuilders) {
    setToolInput(builder, stopReason !== '');
    contentBlocks[idx] = builder;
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
function parseOpenAIResponsesSSE(events: Iterable<DecodedSseEvent>): Record<string, unknown> {
  let id = '';
  let model = '';
  let status = '';
  const outputItems: Record<string, unknown>[] = [];

  // Track in-progress output items by index
  const builders: Map<number, Record<string, unknown>> = new Map();

  for (const { type: event, payload: data } of events) {
    if (!data) continue;

    const endStatus = RESPONSES_END_STATUS.get(event);
    if (event === 'response.created' || endStatus) {
      const response = unwrapResponsesEnvelope(data);
      if (response.id) id = response.id as string;
      if (response.model) model = response.model as string;
      status = (response.status as string | undefined) ?? endStatus ?? status;
      // If the end event has output, use it directly. Some providers leave
      // it empty after sending the items one by one.
      if (endStatus && Array.isArray(response.output) && response.output.length > 0) {
        return { ...response, status };
      }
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
      if (builder) appendFragment(builder, 'arguments', data.delta);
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
    if (!outputItems[idx]) outputItems[idx] = builder;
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
): Record<string, unknown> {
  // SSE lines may end in CRLF, LF or CR; normalize so a blank line is always two LFs.
  const text = decoder.decode(sseBytes).replace(/\r\n?/g, '\n');

  // If the body looks like plain JSON (no SSE markers), parse it directly.
  // This handles cases where the provider returns a non-streaming response
  // from a streaming endpoint (e.g. error responses, or testing mocks).
  if (!/(?:^|\n)(?:data|event):/.test(text)) {
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      // Fall through to SSE parsing
    }
  }

  const events = decodeSseEvents(text);
  if (format === 'openai-responses') return parseOpenAIResponsesSSE(events);
  return format === 'openai' ? parseOpenAISSE(events) : parseAnthropicSSE(events);
}

