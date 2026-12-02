import { describe, expect, it } from 'vitest';
import type { ServiceApiProtocol } from '../src/types.js';
import { json, translate } from './buffered-support.js';

const CHAT_RATE_LIMIT = { error: { message: 'Too many requests', type: 'requests', code: 'rate_limit_exceeded' } };
const MESSAGES_RATE_LIMIT = { type: 'error', error: { type: 'rate_limit_error', message: 'Too many requests' } };

describe('a seller error on a translated request', () => {
  const sellers: Array<[ServiceApiProtocol, ServiceApiProtocol, unknown]> = [
    ['openai-chat-completions', 'anthropic-messages', CHAT_RATE_LIMIT],
    ['openai-responses', 'anthropic-messages', CHAT_RATE_LIMIT],
    ['anthropic-messages', 'openai-chat-completions', MESSAGES_RATE_LIMIT],
    ['openai-responses', 'openai-chat-completions', CHAT_RATE_LIMIT],
    ['anthropic-messages', 'openai-responses', MESSAGES_RATE_LIMIT],
    ['openai-chat-completions', 'openai-responses', CHAT_RATE_LIMIT],
  ];

  it('reaches a client that asked to stream as JSON in its API error shape, never as SSE', () => {
    for (const [from, to, body] of sellers) {
      const result = translate(from, to, 429, body, { streamRequested: true });
      expect(result.statusCode).toBe(429);
      const error = json(result);
      if (to === 'anthropic-messages') {
        expect(error).toEqual({ type: 'error', error: { type: 'rate_limit_error', message: 'Too many requests' }, request_id: null });
      } else {
        expect(error.error.message).toBe('Too many requests');
      }
    }
  });

  it("reaches a client in its API's full error shape", () => {
    for (const streamRequested of [false, true]) {
      // An OpenAI error object always has its code and param, null when there is none.
      expect(json(translate('anthropic-messages', 'openai-chat-completions', 429, MESSAGES_RATE_LIMIT, { streamRequested })))
        .toEqual({ error: { type: 'rate_limit_error', message: 'Too many requests', code: null, param: null } });
      expect(json(translate('openai-chat-completions', 'openai-responses', 429, CHAT_RATE_LIMIT, { streamRequested })))
        .toEqual({ error: { type: 'requests', message: 'Too many requests', code: 'rate_limit_exceeded', param: null } });
      // A Messages error body always has its request_id, null when there is none.
      expect(json(translate('openai-chat-completions', 'anthropic-messages', 429, CHAT_RATE_LIMIT, { streamRequested })))
        .toEqual({ type: 'error', error: { type: 'rate_limit_error', message: 'Too many requests' }, request_id: null });
    }
  });

  it('keeps the seller code for an OpenAI client', () => {
    for (const to of ['openai-chat-completions', 'openai-responses'] as const) {
      const from = to === 'openai-responses' ? 'openai-chat-completions' : 'openai-responses';
      for (const streamRequested of [false, true]) {
        expect(json(translate(from, to, 429, CHAT_RATE_LIMIT, { streamRequested })).error)
          .toMatchObject({ message: 'Too many requests', code: 'rate_limit_exceeded' });
      }
    }
  });

  it('gives a Messages client the error type of the status, as the Messages API does', () => {
    const types: Record<number, string> = {
      400: 'invalid_request_error',
      401: 'authentication_error',
      402: 'billing_error',
      403: 'permission_error',
      404: 'not_found_error',
      409: 'conflict_error',
      413: 'request_too_large',
      422: 'invalid_request_error',
      429: 'rate_limit_error',
      500: 'api_error',
      502: 'api_error',
      504: 'timeout_error',
      529: 'overloaded_error',
    };
    for (const [status, type] of Object.entries(types)) {
      for (const streamRequested of [false, true]) {
        const result = translate('openai-chat-completions', 'anthropic-messages', Number(status), { error: { message: `seller said ${status}` } }, { streamRequested });
        expect(result.statusCode).toBe(Number(status));
        expect(json(result)).toEqual({ type: 'error', error: { type, message: `seller said ${status}` }, request_id: null });
      }
    }
  });

  it('reaches the client as JSON when the seller wrote its error as plain text', () => {
    for (const streamRequested of [false, true]) {
      const messages = translate('openai-chat-completions', 'anthropic-messages', 503, 'upstream unavailable', { streamRequested, contentType: 'text/plain' });
      expect(messages.statusCode).toBe(503);
      expect(json(messages)).toEqual({ type: 'error', error: { type: 'api_error', message: 'upstream unavailable' }, request_id: null });
      const chat = translate('anthropic-messages', 'openai-chat-completions', 503, 'upstream unavailable', { streamRequested, contentType: 'text/plain' });
      expect(json(chat).error.message).toBe('upstream unavailable');
    }
  });
});

describe('an error a seller sent with a 2xx status', () => {
  it('gives a Responses seller\'s OpenAI error body its status and message, as a Chat seller\'s gets', () => {
    for (const to of ['anthropic-messages', 'openai-chat-completions'] as const) {
      const limited = translate('openai-responses', to, 200, { error: { type: 'requests', code: 'rate_limit_exceeded', message: 'Rate limit reached' } });
      expect(limited.statusCode, to).toBe(429);
      expect(JSON.stringify(json(limited)), to).toContain('Rate limit reached');
      const tooLong = translate('openai-responses', to, 200, { error: { type: 'invalid_request_error', code: 'context_length_exceeded', message: 'Too long' } });
      expect(tooLong.statusCode, to).toBe(400);
      expect(JSON.stringify(json(tooLong)), to).toContain('Too long');
    }
  });

  it('gives a Messages seller\'s streamed error event the status the Messages API gives its type', () => {
    const statuses: Record<string, number> = { overloaded_error: 529, rate_limit_error: 429, invalid_request_error: 400 };
    for (const [type, status] of Object.entries(statuses)) {
      const sse = [
        `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'example-model', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`,
        `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type, message: `Seller ${type}` } })}\n\n`,
      ].join('');
      for (const to of ['openai-chat-completions', 'openai-responses'] as const) {
        const result = translate('anthropic-messages', to, 200, sse, { contentType: 'text/event-stream' });
        expect(result.statusCode, `${type} to ${to}`).toBe(status);
        expect(json(result).error.message, `${type} to ${to}`).toBe(`Seller ${type}`);
      }
    }
  });
});
