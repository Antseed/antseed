import { describe, expect, it } from 'vitest';
import { json, translate } from './buffered-support.js';
import { translateChatStream } from './chat-stream-support.js';

const MESSAGES = 'anthropic-messages';
const CHAT = 'openai-chat-completions';
const RESPONSES = 'openai-responses';

const chunk = (delta: Record<string, unknown>, finishReason: string | null = null): string =>
  `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', model: 'example-model', choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;

const failedAnswer = {
  id: 'chatcmpl-1', object: 'chat.completion', created: 1, model: 'example-model',
  choices: [{ index: 0, message: { role: 'assistant', content: 'Partial ans' }, finish_reason: 'error' }],
  usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
};

describe('a Chat answer that ends with the finish reason error', () => {
  it.each([MESSAGES, RESPONSES] as const)('reaches a %s client as a failure, not a finished answer', (to) => {
    const result = translate(CHAT, to, 200, failedAnswer);
    expect(result.statusCode).toBe(502);
    expect(json(result).error.message).toMatch(/failed/);
  });

  it('keeps the seller\'s own error when the answer carries one', () => {
    const result = translate(CHAT, MESSAGES, 200, { ...failedAnswer, error: { message: 'Provider crashed', code: 'server_error' } });
    expect(json(result).error.message).toBe('Provider crashed');
  });

  it('ends a Messages client\'s stream with an error event, never message_stop', () => {
    const events = translateChatStream(MESSAGES, [chunk({ role: 'assistant', content: 'Partial ans' }), chunk({}, 'error')]);
    expect(events.map((event) => event.event)).not.toContain('message_stop');
    expect(events.at(-1)?.event).toBe('error');
  });

  it('ends a Responses client\'s stream with response.failed', () => {
    const events = translateChatStream(RESPONSES, [chunk({ role: 'assistant', content: 'Partial ans' }), chunk({}, 'error')]);
    expect(events.map((event) => event.event)).not.toContain('response.completed');
    expect(events.at(-1)?.event).toBe('response.failed');
  });
});
