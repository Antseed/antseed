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

describe('the status of a failed Responses answer follows its error code', () => {
  const failedWith = (code: string) => ({
    id: 'resp_1', object: 'response', model: 'example-model', status: 'failed',
    error: { code, message: 'It failed' }, output: [],
  });

  it('is a 429 for a rate limit, which a client may retry later', () => {
    for (const to of ['openai-chat-completions', 'anthropic-messages'] as const) {
      const result = translate('openai-responses', to, 200, failedWith('rate_limit_exceeded'));
      expect(result.statusCode).toBe(429);
    }
    expect(json(translate('openai-responses', 'anthropic-messages', 200, failedWith('rate_limit_exceeded'))).error.type).toBe('rate_limit_error');
  });

  it.each(['invalid_prompt', 'invalid_image_url', 'image_too_large', 'unsupported_image_media_type'])(
    'is a 400 for %s, a request that would fail again',
    (code) => {
      const result = translate('openai-responses', 'anthropic-messages', 200, failedWith(code));
      expect(result.statusCode).toBe(400);
      expect(json(result).error.type).toBe('invalid_request_error');
    },
  );

  it.each(['server_error', 'vector_store_timeout', 'some_new_code'])('stays a 502 for %s', (code) => {
    expect(translate('openai-responses', 'openai-chat-completions', 200, failedWith(code)).statusCode).toBe(502);
  });
});

describe('an error body that is not JSON', () => {
  it('reaches the client with its message cut to a readable length', () => {
    const page = `<html><body>${'x'.repeat(50_000)}</body></html>`;
    for (const to of ['openai-chat-completions', 'anthropic-messages'] as const) {
      const message = json(translate('openai-responses', to, 502, page, { contentType: 'text/html' })).error.message as string;
      expect(message.length).toBeLessThanOrEqual(1_001);
      expect(message.startsWith('<html><body>xxx')).toBe(true);
    }
  });

  it('keeps a short message whole', () => {
    expect(json(translate('openai-responses', 'openai-chat-completions', 502, 'Bad gateway', { contentType: 'text/plain' })).error.message).toBe('Bad gateway');
  });
});
