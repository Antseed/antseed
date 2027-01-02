/**
 * Parse raw SSE bytes from a streaming response into a structured response
 * object matching the non-streaming format. Handles both OpenAI and Anthropic SSE.
 */

import { read, type Part } from './sse.js';
import type { RequestFormat } from './tools.js';

const decoder = new TextDecoder();

/**
 * Parse OpenAI SSE format into a non-streaming response object.
 *
 * OpenAI SSE lines look like:
 *   data: {"id":"...","choices":[{"delta":{"content":"Hi"}}]}
 *   data: [DONE]
 */
function parseOpenAISSE(parts: Part[]): Record<string, unknown> {
  let id = '';
  let model = '';
  let content = '';
  let finishReason = '';
  const toolCalls: {
    id: string;
    type: string;
    function: { name: string; arguments: string };
  }[] = [];

  for (const { payload: chunk } of parts) {
    if (chunk.id) id = chunk.id as string;
    if (chunk.model) model = chunk.model as string;

    const choices = chunk.choices as { index?: number; delta?: Record<string, unknown>; finish_reason?: string }[] | undefined;
    // The first choice, which a chunk does not have to bring: another one must not be taken for it.
    const choice = choices?.find((listed, at) => (listed?.index ?? at) === 0);
    if (!choice) continue;

    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta;
    if (!delta) continue;

    if (typeof delta.content === 'string') content += delta.content;

    const deltaCalls = delta.tool_calls as {
      index: number;
      id?: string;
      type?: string;
      function?: { name?: string; arguments?: string };
    }[] | undefined;

    if (deltaCalls) {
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
  }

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

/**
 * Parse Anthropic SSE format into a non-streaming response object.
 *
 * Anthropic SSE uses event types:
 *   event: content_block_start / content_block_delta / content_block_stop
 *   event: message_delta / message_stop
 */
function parseAnthropicSSE(parts: Part[]): Record<string, unknown> {
  let id = '';
  let model = '';
  let stopReason = '';
  const contentBlocks: Record<string, unknown>[] = [];

  // Track in-progress blocks by index
  const blockBuilders: Map<number, Record<string, unknown>> = new Map();

  for (const { payload: data, type: event } of parts) {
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
function parseOpenAIResponsesSSE(parts: Part[]): Record<string, unknown> {
  let id = '';
  let model = '';
  let status = 'completed';
  const outputItems: Record<string, unknown>[] = [];

  // Track in-progress output items by index
  const builders: Map<number, Record<string, unknown>> = new Map();

  for (const { payload: data, type: event } of parts) {
    if (event === 'response.created' || event === 'response.completed') {
      if (data.id) id = data.id as string;
      if (data.model) model = data.model as string;
      if (data.status) status = data.status as string;
      // If response.completed has output, use it directly
      if (event === 'response.completed' && Array.isArray(data.output)) {
        return data;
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
  const { parts, isJson } = read(decoder.decode(sseBytes));
  // A provider can return plain JSON from a streaming endpoint (an error, a test mock).
  const [first] = parts;
  if (isJson && first) return first.payload;
  if (format === 'openai-responses') return parseOpenAIResponsesSSE(parts);
  return format === 'openai' ? parseOpenAISSE(parts) : parseAnthropicSSE(parts);
}
