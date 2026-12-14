/**
 * Parse raw SSE bytes from a streaming response into a structured response
 * object matching the non-streaming format. Handles both OpenAI and Anthropic SSE.
 */

import type { RequestFormat } from './tools.js';

const decoder = new TextDecoder();

/**
 * The value of an SSE `field:` line, or undefined if the line is another field.
 * The SSE spec makes the one space after the colon optional, so `data: {...}`
 * and `data:{...}` carry the same value.
 */
export function sseFieldValue(line: string, field: string): string | undefined {
  if (!line.startsWith(field)) return undefined;
  const rest = line.slice(field.length);
  if (rest === '') return '';
  if (rest[0] !== ':') return undefined;
  return rest[1] === ' ' ? rest.slice(2) : rest.slice(1);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parse OpenAI SSE format into a non-streaming response object.
 *
 * OpenAI SSE lines look like:
 *   data: {"id":"...","choices":[{"delta":{"content":"Hi"}}]}
 *   data: [DONE]
 */
function parseOpenAISSE(sseText: string): Record<string, unknown> {
  let id = '';
  let model = '';
  // Each choice streams its own content and tool calls, keyed by its stable
  // `index`: a chunk's choices array holds only the choices it updates.
  interface ChoiceState {
    content: string;
    finishReason: string;
    toolCalls: { id: string; type: string; function: { name: string; arguments: string } }[];
  }
  const choiceStates = new Map<number, ChoiceState>([[0, { content: '', finishReason: '', toolCalls: [] }]]);
  const stateFor = (index: number): ChoiceState => {
    let state = choiceStates.get(index);
    if (!state) choiceStates.set(index, state = { content: '', finishReason: '', toolCalls: [] });
    return state;
  };

  for (const line of sseText.split('\n')) {
    const payload = sseFieldValue(line, 'data')?.trimEnd();
    if (payload === undefined || payload === '[DONE]') continue;
    let chunk: Record<string, unknown>;
    try {
      chunk = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (chunk.id) id = chunk.id as string;
    if (chunk.model) model = chunk.model as string;

    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    choices.forEach((choice: unknown, position: number) => {
      if (!isRecord(choice)) return;
      const state = stateFor(typeof choice.index === 'number' ? choice.index : position);

      if (typeof choice.finish_reason === 'string' && choice.finish_reason) state.finishReason = choice.finish_reason;
      const delta = isRecord(choice.delta) ? choice.delta : undefined;
      if (!delta) return;

      if (typeof delta.content === 'string') state.content += delta.content;

      const deltaCalls = delta.tool_calls as {
        index: number;
        id?: string;
        type?: string;
        function?: { name?: string; arguments?: string };
      }[] | undefined;

      if (deltaCalls) {
        for (const tc of deltaCalls) {
          if (tc.id) {
            state.toolCalls[tc.index] = {
              id: tc.id,
              type: tc.type ?? 'function',
              function: {
                name: tc.function?.name ?? '',
                arguments: tc.function?.arguments ?? '',
              },
            };
          } else if (tc.function?.arguments && state.toolCalls[tc.index] != null) {
            state.toolCalls[tc.index]!.function.arguments += tc.function.arguments;
          }
        }
      }
    });
  }

  return {
    id,
    model,
    choices: [...choiceStates.entries()]
      .sort(([a], [b]) => a - b)
      .map(([index, state]) => {
        const message: Record<string, unknown> = { role: 'assistant' };
        if (state.toolCalls.length > 0) {
          message.content = state.content || null;
          message.tool_calls = state.toolCalls;
        } else {
          message.content = state.content;
        }
        return { index, message, finish_reason: state.finishReason };
      }),
  };
}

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

  const lines = sseText.split('\n');
  let currentEvent = '';

  for (const line of lines) {
    const eventName = sseFieldValue(line, 'event');
    if (eventName !== undefined) {
      currentEvent = eventName.trim();
      continue;
    }
    const payload = sseFieldValue(line, 'data');
    if (payload === undefined) continue;

    let data: Record<string, unknown>;
    const event = currentEvent;
    currentEvent = '';
    try {
      data = JSON.parse(payload.trimEnd()) as Record<string, unknown>;
    } catch {
      continue;
    }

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
          try {
            builder.input = JSON.parse(builder.input_json);
          } catch {
            builder.input = {};
          }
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

  return {
    id,
    model,
    type: 'message',
    role: 'assistant',
    content: contentBlocks,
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
  let status = 'completed';
  const outputItems: Record<string, unknown>[] = [];

  // Track in-progress output items by index
  const builders: Map<number, Record<string, unknown>> = new Map();

  const lines = sseText.split('\n');
  let currentEvent = '';

  for (const line of lines) {
    const eventName = sseFieldValue(line, 'event');
    if (eventName !== undefined) {
      currentEvent = eventName.trim();
      continue;
    }
    const payload = sseFieldValue(line, 'data')?.trimEnd();
    if (payload === undefined || payload === '[DONE]') continue;

    let data: Record<string, unknown>;
    const event = currentEvent;
    currentEvent = '';
    try {
      data = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (event === 'response.created' || event === 'response.completed') {
      // The response object is nested under `response`; older shapes put its
      // fields at the top level.
      const response = isRecord(data.response) ? data.response : data;
      if (response.id) id = response.id as string;
      if (response.model) model = response.model as string;
      if (response.status) status = response.status as string;
      // response.completed repeats the whole output, including items that were
      // never streamed one by one: use it directly. An empty nested output
      // leaves the streamed items in charge.
      if (event === 'response.completed' && Array.isArray(response.output)
        && (response === data || response.output.length > 0)) {
        return response;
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
  // SSE lines may end in CRLF, LF or CR; normalize so the parsers can split on LF.
  const text = decoder.decode(sseBytes).replace(/\r\n?/g, '\n');

  // If the body looks like plain JSON (no SSE markers), parse it directly.
  // This handles cases where the provider returns a non-streaming response
  // from a streaming endpoint (e.g. error responses, or testing mocks).
  if (!text.split('\n').some(l => sseFieldValue(l, 'data') !== undefined || sseFieldValue(l, 'event') !== undefined)) {
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      // Fall through to SSE parsing
    }
  }

  if (format === 'openai-responses') return parseOpenAIResponsesSSE(text);
  return format === 'openai' ? parseOpenAISSE(text) : parseAnthropicSSE(text);
}

