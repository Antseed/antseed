import { describe, expect, it } from 'vitest';
import {
  errorEventStreamAsJson,
  transformResponse,
  type SerializedHttpResponse,
  type ServiceApiProtocol,
} from '../src/index.js';

const CONTEXT_ERROR = {
  message: 'This model\'s maximum context length is 128000 tokens.',
  type: 'invalid_request_error',
  param: 'messages',
  code: 'context_length_exceeded',
};

function response(statusCode: number, headers: Record<string, string>, body: string): SerializedHttpResponse {
  return { requestId: 'req-error', statusCode, headers, body: new TextEncoder().encode(body) };
}

function jsonOf(result: SerializedHttpResponse): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(result.body)) as Record<string, unknown>;
}

/** Headers a seller's error can carry that no longer fit a body rewritten as JSON. */
const STALE_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Content-Length': '9999',
  'Cache-Control': 'no-cache',
  'x-request-id': 'upstream-1',
};

describe('transformResponse with an HTTP error and a streamed request', () => {
  const pairs: Array<{ from: ServiceApiProtocol; to: ServiceApiProtocol }> = [
    { from: 'openai-chat-completions', to: 'openai-responses' },
    { from: 'openai-responses', to: 'openai-chat-completions' },
    { from: 'openai-chat-completions', to: 'anthropic-messages' },
  ];

  for (const { from, to } of pairs) {
    it(`answers a 400 context_length_exceeded from ${from} as ${to} JSON, never SSE`, () => {
      const result = transformResponse(
        response(400, STALE_HEADERS, JSON.stringify({ error: CONTEXT_ERROR })),
        { from, to, streamRequested: true },
      )!;
      expect(result.statusCode).toBe(400);
      expect(result.headers).toEqual({ 'x-request-id': 'upstream-1', 'content-type': 'application/json' });
      if (to === 'anthropic-messages') {
        expect(jsonOf(result)).toEqual({ type: 'error', error: { type: 'api_error', message: CONTEXT_ERROR.message } });
      } else {
        expect(jsonOf(result)).toEqual({ error: CONTEXT_ERROR });
      }
    });

    it(`answers a 429 from ${from} as ${to} JSON, never SSE`, () => {
      const result = transformResponse(
        response(429, STALE_HEADERS, JSON.stringify({ error: { message: 'Rate limit exceeded', type: 'rate_limit_error' } })),
        { from, to, streamRequested: true },
      )!;
      expect(result.statusCode).toBe(429);
      expect(result.headers).toEqual({ 'x-request-id': 'upstream-1', 'content-type': 'application/json' });
      expect(new TextDecoder().decode(result.body)).not.toContain('event:');
      expect(jsonOf(result)).toEqual(to === 'anthropic-messages'
        ? { type: 'error', error: { type: 'api_error', message: 'Rate limit exceeded' } }
        : { error: { message: 'Rate limit exceeded', type: 'rate_limit_error' } });
    });
  }
});

describe('errorEventStreamAsJson', () => {
  const sse = { 'Content-Type': 'text/event-stream; charset=utf-8', 'Content-Length': '42', 'Cache-Control': 'no-cache', 'x-request-id': 'upstream-1' };
  const jsonHeaders = { 'x-request-id': 'upstream-1', 'content-type': 'application/json' };

  it('keeps a JSON error body sent under the stream label, and fixes only its headers', () => {
    const body = JSON.stringify({ error: CONTEXT_ERROR });
    const result = errorEventStreamAsJson(response(400, sse, `\n${body}\n`), 'openai-responses');
    expect(result.headers).toEqual(jsonHeaders);
    expect(new TextDecoder().decode(result.body)).toBe(`\n${body}\n`);
    expect(result.statusCode).toBe(400);
  });

  it('reads a Chat error chunk followed by [DONE]', () => {
    const result = errorEventStreamAsJson(
      response(400, sse, `data: ${JSON.stringify({ error: CONTEXT_ERROR })}\n\ndata: [DONE]\n\n`),
      'openai-chat-completions',
    );
    expect(result.headers).toEqual(jsonHeaders);
    expect(jsonOf(result)).toEqual({ error: CONTEXT_ERROR });
  });

  it('reads a Responses error event', () => {
    const result = errorEventStreamAsJson(
      response(400, sse, `event: error\ndata: ${JSON.stringify({ error: CONTEXT_ERROR })}\n\n`),
      'openai-responses',
    );
    expect(jsonOf(result)).toEqual({ error: CONTEXT_ERROR });
  });

  it('reads a Responses top-level error event without taking the event type as the error type', () => {
    const event = { type: 'error', code: 'context_length_exceeded', message: 'Too long.', param: 'input', sequence_number: 0 };
    const result = errorEventStreamAsJson(
      response(400, sse, `event: error\ndata: ${JSON.stringify(event)}\n\n`),
      'openai-responses',
    );
    expect(jsonOf(result)).toEqual({
      error: { code: 'context_length_exceeded', message: 'Too long.', param: 'input', type: 'api_error' },
    });
  });

  it('reads the error of a Responses response.failed event', () => {
    const failed = {
      type: 'response.failed',
      response: { id: 'resp_1', status: 'failed', error: { code: 'server_error', message: 'The model failed.' } },
    };
    const result = errorEventStreamAsJson(
      response(500, sse, `event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1"}}\n\nevent: response.failed\ndata: ${JSON.stringify(failed)}\n\n`),
      'openai-responses',
    );
    expect(result.statusCode).toBe(500);
    expect(jsonOf(result)).toEqual({ error: { code: 'server_error', message: 'The model failed.', type: 'api_error' } });
  });

  it('reads an Anthropic error event and keeps its error type', () => {
    const event = { type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long: 210000 tokens > 200000 maximum' } };
    const result = errorEventStreamAsJson(
      response(400, sse, `event: error\ndata: ${JSON.stringify(event)}\n\n`),
      'anthropic-messages',
    );
    expect(result.headers).toEqual(jsonHeaders);
    expect(jsonOf(result)).toEqual(event);
  });

  it('keeps the code of an OpenAI error rendered as an Anthropic error', () => {
    const result = errorEventStreamAsJson(
      response(400, sse, `data: ${JSON.stringify({ error: CONTEXT_ERROR })}\n\n`),
      'anthropic-messages',
    );
    expect(jsonOf(result)).toEqual({ type: 'error', error: CONTEXT_ERROR });
  });

  it('reads a flat error as its code and message', () => {
    const result = errorEventStreamAsJson(
      response(429, sse, `data: ${JSON.stringify({ error: 'free_tier_exhausted', message: 'Free limit reached.' })}\n\n`),
      'openai-chat-completions',
    );
    expect(jsonOf(result)).toEqual({ error: { message: 'Free limit reached.', code: 'free_tier_exhausted', type: 'api_error' } });
  });

  it('reads CRLF and lone-CR lines, data with no space and data split over lines', () => {
    const expected = { error: CONTEXT_ERROR };
    const frames = [
      `event: error\r\ndata: ${JSON.stringify(expected)}\r\n\r\n`,
      `event: error\rdata: ${JSON.stringify(expected)}\r\r`,
      `event: error\ndata:${JSON.stringify(expected)}\n\n`,
      `event: error\ndata: {"error":\ndata: ${JSON.stringify(CONTEXT_ERROR)}}\n\n`,
      // With no blank line after the last frame.
      `event: error\ndata: ${JSON.stringify(expected)}`,
    ];
    for (const frame of frames) {
      expect(jsonOf(errorEventStreamAsJson(response(400, sse, frame), 'openai-responses'))).toEqual(expected);
    }
  });

  it('uses the text of an error with no structured error frame', () => {
    expect(jsonOf(errorEventStreamAsJson(response(502, sse, 'event: error\ndata: upstream failed\n\n'), 'openai-responses')))
      .toEqual({ error: { message: 'upstream failed', type: 'api_error' } });
    expect(jsonOf(errorEventStreamAsJson(response(502, sse, '  Bad gateway  '), 'anthropic-messages')))
      .toEqual({ type: 'error', error: { type: 'api_error', message: 'Bad gateway' } });
    expect(jsonOf(errorEventStreamAsJson(response(502, sse, 'data: [DONE]\n\n'), 'openai-chat-completions')))
      .toEqual({ error: { message: 'Upstream error', type: 'api_error' } });
    expect(jsonOf(errorEventStreamAsJson(response(502, sse, ''), 'openai-chat-completions')))
      .toEqual({ error: { message: 'Upstream error', type: 'api_error' } });
    const long = jsonOf(errorEventStreamAsJson(response(502, sse, 'x'.repeat(5_000)), 'openai-responses'));
    expect(((long.error as Record<string, unknown>).message as string).length).toBe(1_000);
  });

  it('returns a success or a non-stream error as it is', () => {
    const stream = response(200, sse, 'data: {"choices":[]}\n\n');
    expect(errorEventStreamAsJson(stream, 'openai-chat-completions')).toBe(stream);
    const json = response(400, { 'content-type': 'application/json' }, JSON.stringify({ error: CONTEXT_ERROR }));
    expect(errorEventStreamAsJson(json, 'openai-chat-completions')).toBe(json);
    const text = response(502, { 'content-type': 'text/plain' }, 'Bad gateway');
    expect(errorEventStreamAsJson(text, 'openai-chat-completions')).toBe(text);
  });
});
