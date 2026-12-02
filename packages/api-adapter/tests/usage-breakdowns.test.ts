import { describe, expect, it } from 'vitest';
import { createStreamingAdapter } from '../src/stream-transform.js';
import type { ServiceApiProtocol } from '../src/types.js';
import { json, translate } from './buffered-support.js';
import { sseEvents, translateChatStream } from './chat-stream-support.js';

const MESSAGES = 'anthropic-messages';
const CHAT = 'openai-chat-completions';
const RESPONSES = 'openai-responses';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const chatAnswer = {
  id: 'chatcmpl-1', object: 'chat.completion', created: 1, model: 'example-model',
  choices: [{ index: 0, message: { role: 'assistant', content: 'Done.', refusal: null }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
};

/** A Messages answer that read 100 input tokens from the cache and wrote 900 to it, beside 10 fresh ones. */
const cachingUsage = { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 900, output_tokens: 5 };
const messagesAnswer = {
  id: 'msg_1', type: 'message', role: 'assistant', model: 'example-model',
  content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn', stop_sequence: null, usage: cachingUsage,
};

const messagesStream = [
  ['message_start', { message: { ...messagesAnswer, content: [], stop_reason: null, usage: { ...cachingUsage, output_tokens: 1 } } }],
  ['content_block_start', { index: 0, content_block: { type: 'text', text: '' } }],
  ['content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Done.' } }],
  ['content_block_stop', { index: 0 }],
  ['message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }],
  ['message_stop', {}],
].map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify({ type: name, ...(data as object) })}\n\n`).join('');

function translateStream(from: ServiceApiProtocol, to: ServiceApiProtocol, sse: string) {
  const adapter = createStreamingAdapter({ from, to, fallbackModel: 'example-model' })!;
  let out = '';
  for (const piece of adapter.adaptChunk({ requestId: 'r', data: encoder.encode(sse), done: true })) out += decoder.decode(piece.data);
  return sseEvents(out);
}

describe('a Responses client always gets both usage breakdowns', () => {
  it('in a JSON answer whose seller itemised neither', () => {
    expect(json(translate(CHAT, RESPONSES, 200, chatAnswer)).usage).toEqual({
      input_tokens: 10,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens: 5,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 15,
    });
  });

  it('in a translated stream whose seller itemised neither', () => {
    const chunk = (delta: Record<string, unknown>, finish: string | null = null, usage?: unknown) =>
      `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', model: 'example-model', choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`;
    const events = translateChatStream(RESPONSES, [chunk({ role: 'assistant', content: 'Done.' }), chunk({}, 'stop', chatAnswer.usage)]);
    const usage = events.find((event) => event.event === 'response.completed')!.data.response.usage;
    expect(usage.input_tokens_details).toEqual({ cached_tokens: 0, cache_write_tokens: 0 });
    expect(usage.output_tokens_details).toEqual({ reasoning_tokens: 0 });
    const created = events.find((event) => event.event === 'response.created')!.data.response.usage;
    expect(created).toHaveProperty('input_tokens_details');
    expect(created).toHaveProperty('output_tokens_details');
  });
});

describe('cache writes reach the client', () => {
  it('a Messages seller\'s cache_creation_input_tokens reach a Responses client as cache_write_tokens', () => {
    const usage = json(translate(MESSAGES, RESPONSES, 200, messagesAnswer)).usage;
    expect(usage.input_tokens).toBe(1010);
    expect(usage.input_tokens_details).toEqual({ cached_tokens: 100, cache_write_tokens: 900 });
  });

  it('a Messages seller\'s streamed cache writes reach a Responses client', () => {
    const events = translateStream(MESSAGES, RESPONSES, messagesStream);
    const usage = events.find((event) => event.event === 'response.completed')!.data.response.usage;
    expect(usage.input_tokens).toBe(1010);
    expect(usage.input_tokens_details).toEqual({ cached_tokens: 100, cache_write_tokens: 900 });
  });

  it('a Messages seller\'s cache writes reach a Chat client as prompt_tokens_details.cache_write_tokens', () => {
    const usage = json(translate(MESSAGES, CHAT, 200, messagesAnswer)).usage;
    expect(usage.prompt_tokens).toBe(1010);
    expect(usage.prompt_tokens_details).toEqual({ cached_tokens: 100, cache_write_tokens: 900 });
  });

  it('a Responses seller\'s cache_write_tokens reach a Messages client as cache_creation_input_tokens', () => {
    const answer = {
      id: 'resp_1', object: 'response', model: 'example-model', status: 'completed', error: null,
      output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Done.', annotations: [] }] }],
      usage: { input_tokens: 1010, input_tokens_details: { cached_tokens: 100, cache_write_tokens: 900 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 1015 },
    };
    expect(json(translate(RESPONSES, MESSAGES, 200, answer)).usage).toEqual({
      input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 900, output_tokens: 5,
      output_tokens_details: { thinking_tokens: 0 },
      cache_creation: null, inference_geo: null, server_tool_use: null, service_tier: null, speed: null,
    });
  });
});
