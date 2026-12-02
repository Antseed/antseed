import { describe, expect, it } from 'vitest';
import { json, translate } from './buffered-support.js';

describe('a Responses answer that failed or was cancelled', () => {
  const failed = {
    id: 'resp_1',
    object: 'response',
    model: 'example-model',
    status: 'failed',
    error: { code: 'server_error', message: 'The model failed to answer' },
    output: [],
    usage: { input_tokens: 10, output_tokens: 0, total_tokens: 10 },
  };
  const cancelled = { ...failed, status: 'cancelled', error: null };

  it('reaches a Chat or Messages client as an error, never as an empty answer', () => {
    for (const streamRequested of [false, true]) {
      const chat = translate('openai-responses', 'openai-chat-completions', 200, failed, { streamRequested });
      expect(chat.statusCode).toBe(502);
      expect(json(chat).error).toMatchObject({ message: 'The model failed to answer', code: 'server_error' });

      const messages = translate('openai-responses', 'anthropic-messages', 200, failed, { streamRequested });
      expect(messages.statusCode).toBe(502);
      expect(json(messages)).toEqual({ type: 'error', error: { type: 'api_error', message: 'The model failed to answer' }, request_id: null });
    }
  });

  it("reaches a client in its API's full error shape", () => {
    expect(json(translate('openai-responses', 'openai-chat-completions', 200, failed)))
      .toEqual({ error: { type: 'server_error', message: 'The model failed to answer', code: 'server_error', param: null } });
    expect(json(translate('openai-responses', 'anthropic-messages', 200, failed)))
      .toEqual({ type: 'error', error: { type: 'api_error', message: 'The model failed to answer' }, request_id: null });
  });

  it('reports a cancelled answer as an error too', () => {
    for (const to of ['openai-chat-completions', 'anthropic-messages'] as const) {
      const result = translate('openai-responses', to, 200, cancelled);
      expect(result.statusCode).toBe(502);
      const body = json(result);
      expect(body.error.message).toMatch(/cancelled/);
    }
  });
});
