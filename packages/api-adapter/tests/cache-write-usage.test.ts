import { describe, expect, it } from 'vitest';
import { createStreamingAdapter, extractUsage, transformResponse, type ServiceApiProtocol, type TokenUsage } from '../src/index.js';

// Cache writes survive translation only toward Anthropic Messages: OpenAI's standards have no
// write split, so those emitters write the total and drop the split rather than invent one.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** fresh 100, cache reads 50, cache writes 30, output 7. */
const USAGE: TokenUsage = { inputTokens: 180, outputTokens: 7, freshInputTokens: 100, cachedInputTokens: 50, cacheWriteInputTokens: 30 };
const CHAT_USAGE = { prompt_tokens: 180, completion_tokens: 7, total_tokens: 187, prompt_tokens_details: { cached_tokens: 50, cache_write_tokens: 30 } };
const RESPONSES_USAGE = { input_tokens: 180, output_tokens: 7, total_tokens: 187, input_tokens_details: { cached_tokens: 50, cache_write_tokens: 30 } };

function parseSse(text: string): Array<{ event: string | null; data: Record<string, unknown> }> {
  return text.trim().split('\n\n').filter(Boolean).map((chunk) => {
    const lines = chunk.split('\n');
    const event = lines.find((line) => line.startsWith('event: '))?.slice('event: '.length) ?? null;
    const data = lines.find((line) => line.startsWith('data: '))?.slice('data: '.length) ?? '';
    return { event, data: data === '[DONE]' ? {} : JSON.parse(data) as Record<string, unknown> };
  });
}

function chatJson(usage: Record<string, unknown>): Record<string, unknown> {
  return { id: 'chatcmpl-1', object: 'chat.completion', model: 'example-model', choices: [{ index: 0, message: { role: 'assistant', content: 'Done.' }, finish_reason: 'stop' }], usage };
}

function responsesJson(usage: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'resp_1', object: 'response', model: 'example-model', status: 'completed',
    output: [{ id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Done.', annotations: [] }] }],
    usage,
  };
}

function translateJson(from: ServiceApiProtocol, to: ServiceApiProtocol, body: Record<string, unknown>): Record<string, unknown> {
  const translated = transformResponse(
    { requestId: 'req-1', statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(body)) },
    { from, to, streamRequested: false, fallbackModel: 'example-model' },
  );
  expect(translated).not.toBeNull();
  return JSON.parse(decoder.decode(translated!.body)) as Record<string, unknown>;
}

function chatStream(...usages: Record<string, unknown>[]): string {
  const chunk = (choices: unknown[], extra: Record<string, unknown> = {}) =>
    `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', model: 'example-model', choices, ...extra })}\n\n`;
  return chunk([{ index: 0, delta: { role: 'assistant', content: 'Done.' }, finish_reason: null }])
    + chunk([{ index: 0, delta: {}, finish_reason: 'stop' }])
    + usages.map((usage) => chunk([], { usage })).join('')
    + 'data: [DONE]\n\n';
}

function translateStream(from: ServiceApiProtocol, to: ServiceApiProtocol, sse: string) {
  const adapter = createStreamingAdapter({ from, to, fallbackModel: 'example-model' });
  expect(adapter).not.toBeNull();
  const out = adapter!.adaptChunk({ requestId: 'req-1', data: encoder.encode(sse), done: true });
  return parseSse(out.map((chunk) => decoder.decode(chunk.data)).join(''));
}

/** The usage an Anthropic client ends with: message_delta's fields folded over message_start's. */
function anthropicFinalUsage(events: ReturnType<typeof parseSse>): Record<string, unknown> {
  const start = events.find((event) => event.event === 'message_start')!.data as { message: { usage: Record<string, unknown> } };
  const delta = events.find((event) => event.event === 'message_delta')!.data as { usage: Record<string, unknown> };
  return { ...start.message.usage, ...delta.usage };
}

describe('cache writes in translated usage (Anthropic only)', () => {
  it('round-trips a non-streamed answer with cache writes to an Anthropic client', () => {
    for (const [from, body] of [['openai-chat-completions', chatJson(CHAT_USAGE)], ['openai-responses', responsesJson(RESPONSES_USAGE)]] as const) {
      expect(extractUsage(body), from).toEqual(USAGE);
      const anthropic = translateJson(from, 'anthropic-messages', body);
      expect(anthropic.usage, from).toEqual({ input_tokens: 100, output_tokens: 7, cache_read_input_tokens: 50, cache_creation_input_tokens: 30 });
      expect(extractUsage(anthropic), from).toEqual(USAGE);
    }
  });

  it('round-trips a streamed answer with cache writes to an Anthropic client', () => {
    const events = translateStream('openai-chat-completions', 'anthropic-messages', chatStream(CHAT_USAGE));
    const delta = events.find((event) => event.event === 'message_delta')!.data as { usage: Record<string, unknown> };
    expect(delta.usage).toEqual({ input_tokens: 100, output_tokens: 7, cache_read_input_tokens: 50, cache_creation_input_tokens: 30 });
    expect(extractUsage({ usage: anthropicFinalUsage(events) })).toEqual(USAGE);
  });

  it('leaves the non-streamed write count out at 0', () => {
    const anthropic = translateJson('openai-chat-completions', 'anthropic-messages', chatJson({ prompt_tokens: 80, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 50 } }));
    expect(anthropic.usage).toEqual({ input_tokens: 30, output_tokens: 7, cache_read_input_tokens: 50 });
  });

  it('writes cache_creation_input_tokens: 0 in message_delta when input is reported without writes', () => {
    const events = translateStream('openai-chat-completions', 'anthropic-messages', chatStream({ prompt_tokens: 42, completion_tokens: 7 }));
    const delta = events.find((event) => event.event === 'message_delta')!.data as { usage: Record<string, unknown> };
    expect(delta.usage).toEqual({ input_tokens: 42, output_tokens: 7, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
  });

  it('keeps the write count with the report that carried it (mergeUsage)', () => {
    const responsesStream = (createdUsage: Record<string, unknown>, completedUsage: Record<string, unknown>) => {
      const event = (name: string, data: Record<string, unknown>) => `event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`;
      const output = [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Hi', annotations: [] }] }];
      return event('response.created', { response: { id: 'resp_1', model: 'example-model', status: 'in_progress', output: [], usage: createdUsage } })
        + event('response.output_text.delta', { output_index: 0, item_id: 'msg_1', content_index: 0, delta: 'Hi' })
        + event('response.completed', { response: { id: 'resp_1', model: 'example-model', status: 'completed', output, usage: completedUsage } });
    };

    // A later report of input replaces the whole split, writes included.
    const replaced = anthropicFinalUsage(translateStream('openai-responses', 'anthropic-messages', responsesStream(
      RESPONSES_USAGE,
      { input_tokens: 180, input_tokens_details: { cached_tokens: 180 }, output_tokens: 9 },
    )));
    expect(extractUsage({ usage: replaced })).toEqual({ inputTokens: 180, outputTokens: 9, freshInputTokens: 0, cachedInputTokens: 180, cacheWriteInputTokens: 0 });

    // A later report of output only keeps the earlier split, writes included.
    const kept = anthropicFinalUsage(translateStream('openai-responses', 'anthropic-messages', responsesStream(
      RESPONSES_USAGE,
      { input_tokens: 0, output_tokens: 9 },
    )));
    expect(extractUsage({ usage: kept })).toEqual({ ...USAGE, outputTokens: 9 });
  });

  it('keeps the total and drops the write split toward OpenAI clients', () => {
    const anthropicBody = {
      id: 'msg_1', type: 'message', role: 'assistant', model: 'example-model', content: [{ type: 'text', text: 'Done.' }],
      stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 30, output_tokens: 7 },
    };
    const chat = translateJson('anthropic-messages', 'openai-chat-completions', anthropicBody);
    expect(chat.usage).toEqual({ prompt_tokens: 180, completion_tokens: 7, total_tokens: 187, prompt_tokens_details: { cached_tokens: 50 } });
    const responses = translateJson('anthropic-messages', 'openai-responses', anthropicBody);
    expect(responses.usage).toEqual({ input_tokens: 180, output_tokens: 7, total_tokens: 187, input_tokens_details: { cached_tokens: 50 } });
    // The total survives; the write count is folded into fresh input, as OpenAI's standard has no split.
    expect(extractUsage(chat)).toEqual({ inputTokens: 180, outputTokens: 7, freshInputTokens: 130, cachedInputTokens: 50, cacheWriteInputTokens: 0 });
  });
});
