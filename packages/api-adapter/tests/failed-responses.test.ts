import { describe, expect, it } from 'vitest';
import { json, responsesSse, translate } from './buffered-support.js';
import { createStreamingAdapter } from '../src/stream-transform.js';
import { parseSseBuffer, REQUEST_FAILURE_CODES } from '../src/utils.js';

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

describe('a streamed failure that blames the request', () => {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const created = { id: 'resp_1', object: 'response', model: 'example-model', status: 'in_progress', output: [] };

  /** The error a `to` client's stream ends with, for a seller stream in `from` of `sse`. */
  const streamedError = (from: 'openai-responses' | 'openai-chat-completions', to: 'anthropic-messages' | 'openai-chat-completions', sse: string): Record<string, any> => {
    const adapter = createStreamingAdapter({ from, to, fallbackModel: 'example-model' })!;
    const out = adapter.adaptChunk({ requestId: 'r', data: enc.encode(sse), done: true }).map((chunk) => dec.decode(chunk.data)).join('');
    const errors = parseSseBuffer(out).events.filter((event) => event.data !== '[DONE]').map((event) => JSON.parse(event.data) as Record<string, any>).filter((data) => data.error);
    expect(errors).toHaveLength(1);
    return errors[0]!.error;
  };
  /** The error a `to` client gets for the same seller answer when it did not ask to stream. */
  const bufferedError = (from: 'openai-responses' | 'openai-chat-completions', to: 'anthropic-messages' | 'openai-chat-completions', sse: string): Record<string, any> =>
    json(translate(from, to, 200, sse, { contentType: 'text/event-stream' })).error;

  const responsesFailedWith = (code: string) => responsesSse([
    ['response.created', { response: created }],
    ['response.failed', { response: { ...created, status: 'failed', error: { code, message: 'It failed' } } }],
  ]);
  const chatErrorFrame = [
    `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'example-model', choices: [{ index: 0, delta: { role: 'assistant', content: 'Hel' }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ error: { message: 'The prompt is too long', type: 'invalid_request_error', code: null, param: null } })}\n\n`,
  ].join('');

  it('a streamed failure that blames the request is an invalid_request_error, as buffered', () => {
    const cases: Array<['openai-responses' | 'openai-chat-completions', string]> = [
      ...[...REQUEST_FAILURE_CODES].map((code) => ['openai-responses', responsesFailedWith(code)] as ['openai-responses', string]),
      ['openai-chat-completions', chatErrorFrame],
    ];
    for (const [from, sse] of cases) {
      // A Chat client of a Chat seller gets the seller's own stream.
      for (const to of (['anthropic-messages', 'openai-chat-completions'] as const).filter((client) => client !== from)) {
        const streamed = streamedError(from, to, sse);
        expect({ from, to, sse: sse.slice(-120), type: streamed.type }).toEqual({ from, to, sse: sse.slice(-120), type: 'invalid_request_error' });
        expect(bufferedError(from, to, sse).type).toBe('invalid_request_error');
      }
    }
  });

  it('a streamed server failure stays an api_error, and a rate limit a rate limit, as buffered', () => {
    for (const [code, messagesType, chatType] of [['server_error', 'api_error', 'server_error'], ['rate_limit_exceeded', 'rate_limit_error', 'rate_limit_exceeded']] as const) {
      expect(streamedError('openai-responses', 'anthropic-messages', responsesFailedWith(code)).type).toBe(messagesType);
      expect(bufferedError('openai-responses', 'anthropic-messages', responsesFailedWith(code)).type).toBe(messagesType);
      expect(streamedError('openai-responses', 'openai-chat-completions', responsesFailedWith(code)).type).toBe(chatType);
      expect(bufferedError('openai-responses', 'openai-chat-completions', responsesFailedWith(code)).type).toBe(chatType);
    }
  });
});
