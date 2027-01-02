import { describe, expect, it } from 'vitest';
import {
  errorEventStreamAsJson,
  transformResponse,
  transformResponseWithOutcome,
  type SerializedHttpResponse,
  type ServiceApiProtocol,
} from '../src/index.js';
import { MAX_SSE_ERROR_FRAMES } from '../src/response-transform.js';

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

const PROTOCOLS: ServiceApiProtocol[] = ['openai-chat-completions', 'openai-responses', 'anthropic-messages'];
const TRANSLATED_PAIRS = PROTOCOLS.flatMap((from) => PROTOCOLS.filter((to) => to !== from).map((to) => ({ from, to })));

describe('transformResponse with an HTTP error and a streamed request', () => {
  /** The seller's error as its protocol writes it. */
  const sellerError = (from: ServiceApiProtocol, error: { message: string; type: string } & Record<string, unknown>) =>
    from === 'anthropic-messages' ? { type: 'error', error: { type: error.type, message: error.message } } : { error };

  for (const { from, to } of TRANSLATED_PAIRS) {
    it(`answers a 400 context_length_exceeded from ${from} as ${to} JSON, never SSE`, () => {
      const result = transformResponse(
        response(400, STALE_HEADERS, JSON.stringify(sellerError(from, CONTEXT_ERROR))),
        { from, to, streamRequested: true },
      )!;
      expect(result.statusCode).toBe(400);
      expect(result.headers).toEqual({ 'x-request-id': 'upstream-1', 'content-type': 'application/json' });
      if (to === 'anthropic-messages') {
        expect(jsonOf(result)).toEqual({ type: 'error', error: { type: 'invalid_request_error', message: CONTEXT_ERROR.message } });
      } else {
        expect(jsonOf(result)).toEqual({
          error: from === 'anthropic-messages' ? { type: 'invalid_request_error', message: CONTEXT_ERROR.message } : CONTEXT_ERROR,
        });
      }
    });

    it(`answers a 429 from ${from} as ${to} JSON, never SSE`, () => {
      const result = transformResponse(
        response(429, STALE_HEADERS, JSON.stringify(sellerError(from, { message: 'Rate limit exceeded', type: 'rate_limit_error' }))),
        { from, to, streamRequested: true },
      )!;
      expect(result.statusCode).toBe(429);
      expect(result.headers).toEqual({ 'x-request-id': 'upstream-1', 'content-type': 'application/json' });
      expect(new TextDecoder().decode(result.body)).not.toContain('event:');
      expect(jsonOf(result)).toEqual(to === 'anthropic-messages'
        ? { type: 'error', error: { type: 'rate_limit_error', message: 'Rate limit exceeded' } }
        : { error: { message: 'Rate limit exceeded', type: 'rate_limit_error' } });
    });
  }

  it('gives a Messages client the error type the Messages API gives for the status', () => {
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
      504: 'timeout_error',
      529: 'overloaded_error',
      500: 'api_error',
      503: 'api_error',
    };
    for (const [status, type] of Object.entries(types)) {
      const result = transformResponse(
        response(Number(status), {}, JSON.stringify({ error: { message: 'Failed.', type: 'server_error' } })),
        { from: 'openai-chat-completions', to: 'anthropic-messages' },
      )!;
      expect(jsonOf(result), `status ${status}`).toEqual({ type: 'error', error: { type, message: 'Failed.' } });
    }
  });
});

describe('transformResponse with an HTTP error sent as an event stream', () => {
  const PROMPT_TOO_LONG = 'prompt is too long: 210000 tokens > 200000 maximum';
  const streams: Record<'openai-chat-completions' | 'openai-responses' | 'anthropic-messages', string> = {
    'openai-chat-completions': `data: ${JSON.stringify({ error: CONTEXT_ERROR })}\n\ndata: [DONE]\n\n`,
    'openai-responses': `event: error\ndata: ${JSON.stringify({ type: 'error', code: 'context_length_exceeded', message: CONTEXT_ERROR.message, param: 'input', sequence_number: 0 })}\n\n`,
    'anthropic-messages': `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: PROMPT_TOO_LONG } })}\n\n`,
  };
  const protocols = PROTOCOLS as Array<keyof typeof streams>;

  for (const from of protocols) {
    for (const to of protocols.filter((protocol) => protocol !== from)) {
      it(`reads a ${from} error stream as ${to} JSON`, () => {
        const result = transformResponse(
          response(400, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' }, streams[from]),
          { from, to, streamRequested: true },
        )!;
        expect(result.statusCode).toBe(400);
        expect(result.headers).toEqual({ 'content-type': 'application/json' });
        const message = from === 'anthropic-messages' ? PROMPT_TOO_LONG : CONTEXT_ERROR.message;
        const body = jsonOf(result);
        if (to === 'anthropic-messages') {
          expect(body).toEqual({ type: 'error', error: { type: 'invalid_request_error', message } });
        } else {
          const error = body.error as Record<string, unknown>;
          expect(error.message).toBe(message);
          expect(error.code).toBe(from === 'anthropic-messages' ? undefined : 'context_length_exceeded');
          expect(error.type).toBe(from === 'openai-responses' ? 'api_error' : 'invalid_request_error');
        }
      });
    }

    it(`passes a ${from} error stream to a ${from} client untouched`, () => {
      const native = response(400, { 'content-type': 'text/event-stream' }, streams[from]);
      expect(transformResponse(native, { from, to: from, streamRequested: true })).toBe(native);
    });
  }
});

describe('transformResponse with a 2xx answer that says it failed', () => {
  const OUTPUT = [
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'half an answer' }] },
    { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{}' },
  ];
  const translate = (from: ServiceApiProtocol, to: ServiceApiProtocol, body: unknown, streamRequested = false) =>
    transformResponseWithOutcome(response(200, STALE_HEADERS, JSON.stringify(body)), { from, to, streamRequested })!;
  const SELLER_FAILED = 'The seller could not complete this request';
  /** What Pi, the agent in the desktop chat, asks again for by itself: it reads the text of the SDK's error (`_isRetryableError`). */
  const PI_RETRIES = /overloaded|provider.?returned.?error|rate.?limit|too many requests|429|500|502|503|504|service.?unavailable|server.?error|internal.?error|network.?error|connection.?error|connection.?refused|other side closed|fetch failed|upstream.?connect|reset before headers|socket hang up|timed? out|timeout|terminated|retry delay/i;

  for (const to of ['openai-chat-completions', 'anthropic-messages'] as const) {
    for (const streamRequested of [false, true]) {
      it(`answers a failed Responses body as a ${to} error without its output (stream: ${streamRequested})`, () => {
        for (const output of [[], OUTPUT]) {
          const error = { code: 'server_error', message: 'backend failed' };
          const result = translate('openai-responses', to, { id: 'resp_1', status: 'failed', error, output }, streamRequested);
          expect(result.noAnswer).toBe(output.length === 0);
          expect(result.response.statusCode).toBe(424);
          expect(result.response.headers).toEqual({ 'x-request-id': 'upstream-1', 'content-type': 'application/json' });
          expect(jsonOf(result.response)).toEqual(to === 'anthropic-messages'
            ? { type: 'error', error: { type: 'api_error', message: SELLER_FAILED } }
            : { error: { type: 'api_error', message: SELLER_FAILED } });
        }
      });
    }
  }

  it.each(['failed', 'cancelled'])('answers a %s Responses body that names no error as an error', (status) => {
    const { response: result } = translate('openai-responses', 'openai-chat-completions', { id: 'resp_1', status, error: null, output: OUTPUT });
    expect(result.statusCode).toBe(424);
    expect(jsonOf(result)).toEqual({ error: { type: 'api_error', message: SELLER_FAILED } });
  });

  for (const { from, to } of TRANSLATED_PAIRS) {
    it(`answers a 200 error body from ${from} as a ${to} error`, () => {
      const { response: result, noAnswer } = translate(from, to, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } });
      expect(noAnswer).toBe(true);
      expect(result.statusCode).toBe(424);
      expect(jsonOf(result)).toEqual(to === 'anthropic-messages'
        ? { type: 'error', error: { type: 'api_error', message: SELLER_FAILED } }
        : { error: { type: 'api_error', message: SELLER_FAILED } });
    });
  }

  const choice = { index: 0, message: { role: 'assistant', content: 'half' }, finish_reason: 'stop' };
  it.each([
    ['the finish reason `error`', { choices: [{ ...choice, finish_reason: 'error' }] }],
    ['an error in the choice', { choices: [{ ...choice, error: { message: 'boom' } }] }],
    ['an error of {} in the choice', { choices: [{ ...choice, error: {} }] }],
  ])('answers a whole Chat body with %s as an error', (_label, body) => {
    for (const to of ['openai-responses', 'anthropic-messages'] as const) {
      for (const streamRequested of [false, true]) {
        const { response: result } = translate('openai-chat-completions', to, { id: 'c1', ...body }, streamRequested);
        expect(result.statusCode).toBe(424);
        expect(result.headers['content-type']).toBe('application/json');
        expect(JSON.stringify(jsonOf(result))).toContain(SELLER_FAILED);
        expect(JSON.stringify(jsonOf(result))).not.toMatch(/half|boom/);
      }
    }
  });

  it.each([{ error: {} }, { error: null }, { error: '' }, { type: 'error' }])('answers a whole body of only %j as an error, in every protocol', (body) => {
    for (const { from, to } of TRANSLATED_PAIRS) {
      for (const streamRequested of [false, true]) expect(translate(from, to, body, streamRequested).response.statusCode).toBe(424);
    }
  });

  it('takes an empty error beside a whole answer for none', () => {
    for (const error of [null, '']) {
      const bodies: Array<[ServiceApiProtocol, object]> = [
        ['openai-chat-completions', { id: 'c1', error, choices: [{ ...choice, error }] }],
        ['anthropic-messages', { id: 'm1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn', error }],
        ['openai-responses', { id: 'r1', status: 'completed', error, output: OUTPUT }],
      ];
      for (const [from, body] of bodies) {
        for (const { to } of TRANSLATED_PAIRS.filter((pair) => pair.from === from)) expect(translate(from, to, body, true).response.statusCode).toBe(200);
      }
    }
  });

  it('passes on no code, type, param or text of the seller\'s', () => {
    const MARKER = 'org_example_marker';
    for (const written of [MARKER, 'invalid_prompt', 'rate_limit_exceeded', { [MARKER]: MARKER, toString: null }, [MARKER]]) {
      const error = { code: written, type: written, message: MARKER, param: written, [MARKER]: written };
      for (const { from, to } of TRANSLATED_PAIRS) {
        for (const body of [
          { error, message: MARKER, [MARKER]: MARKER },
          { type: 'error', error, request_id: MARKER },
          ...(from === 'openai-responses' ? [{ ...error, id: MARKER, status: 'failed', error: null, output: OUTPUT, metadata: { [MARKER]: MARKER } }] : []),
        ]) {
          const { response: result } = translate(from, to, body);
          expect([result.statusCode, jsonOf(result)]).toEqual([424, to === 'anthropic-messages'
            ? { type: 'error', error: { type: 'api_error', message: SELLER_FAILED } }
            : { error: { type: 'api_error', message: SELLER_FAILED } }]);
          // The OpenAI SDK's error text holds the message, Anthropic's the whole body.
          expect(`${result.statusCode} ${to === 'anthropic-messages' ? JSON.stringify(jsonOf(result)) : SELLER_FAILED}`).not.toMatch(PI_RETRIES);
        }
      }
    }
  });

  it.each([
    { status: 'failed', error: null, code: 'rate_limit_exceeded', message: 'Slow down.', output: OUTPUT },
    { type: 'error', code: 'rate_limit_exceeded', message: 'Slow down.', param: null, sequence_number: 0 },
    { code: 'rate_limit_exceeded', message: 'Slow down.' },
    { error: 'rate_limit_exceeded', message: 'Slow down.' },
  ])('answers the flat error %j as an error', (body) => {
    const { response: result } = translate('openai-responses', 'openai-chat-completions', body);
    expect([result.statusCode, jsonOf(result)]).toEqual([424, { error: { type: 'api_error', message: SELLER_FAILED } }]);
  });

  it('leaves an answer that also has a top-level code and message as it was', () => {
    const { response: result } = translate('openai-responses', 'anthropic-messages', { status: 'completed', code: 'ok', message: 'success', output: OUTPUT });
    expect([result.statusCode, jsonOf(result).stop_reason]).toEqual([200, 'tool_use']);
  });

  it('leaves incomplete, empty and complete answers as they were, also with an empty error', () => {
    const read = (body: Record<string, unknown>) => {
      const { response: result, noAnswer } = translate('openai-responses', 'anthropic-messages', body);
      return [result.statusCode, jsonOf(result).stop_reason, noAnswer];
    };
    expect(read({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, error: null, output: [] })).toEqual([200, 'max_tokens', false]);
    expect(read({ status: 'completed', error: null, output: [] })).toEqual([200, 'end_turn', true]);
    for (const error of [null, '']) {
      expect(read({ status: 'completed', error, output: OUTPUT })).toEqual([200, 'tool_use', false]);
    }
  });

  it.each([{}, [], { code: null, message: '' }])('takes the error %j of a completed or incomplete Responses answer for none', (error) => {
    const statuses = [{ status: 'completed' }, { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }];
    for (const [streamRequested, status] of [false, true].flatMap((streamed) => statuses.map((each) => [streamed, each] as const))) {
      for (const to of ['openai-chat-completions', 'anthropic-messages'] as const) {
        const body = { id: 'r1', ...status, error, output: OUTPUT };
        const { response: result, noAnswer } = translate('openai-responses', to, body, streamRequested);
        expect([result.statusCode, noAnswer]).toEqual([200, false]);
        expect(new TextDecoder().decode(result.body)).toContain('half an answer');
        expect(new TextDecoder().decode(result.body)).toBe(new TextDecoder().decode(translate('openai-responses', to, { ...body, error: null }, streamRequested).response.body));
        for (const failed of [{ ...body, output: [] }, { ...body, status: 'failed' }, { ...body, type: 'error' }, { ...body, error: { detail: 'upstream failed' } }]) {
          expect(translate('openai-responses', to, failed, streamRequested).response.statusCode).toBe(424);
        }
      }
    }
  });

  it.each([{}, [], { code: null, message: '' }])('answers any other body with the error %j as an error, also beside a part of the answer', (error) => {
    const bodies: Array<[ServiceApiProtocol, object]> = [
      ['openai-responses', { id: 'r1', error }],
      ['openai-responses', { id: 'r1', error, output: OUTPUT }],
      ['anthropic-messages', { id: 'm1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'half' }], stop_reason: 'end_turn', error }],
    ];
    for (const [from, body] of bodies) {
      for (const { to } of TRANSLATED_PAIRS.filter((pair) => pair.from === from)) {
        for (const streamRequested of [false, true]) {
          const { response: result } = translate(from, to, body, streamRequested);
          expect(result.statusCode).toBe(424);
          expect(JSON.stringify(jsonOf(result))).toContain(SELLER_FAILED);
        }
      }
    }
  });
});

describe('transformResponse with a translated success', () => {
  it('keeps the seller\'s caching policy and drops only a stale type and length', () => {
    const chat = {
      id: 'chatcmpl-1',
      object: 'chat.completion',
      model: 'gpt-4.1',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Hello' } }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    };
    const result = transformResponse(
      response(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': '9999', 'Cache-Control': 'private, no-store', 'x-request-id': 'upstream-1' }, JSON.stringify(chat)),
      { from: 'openai-chat-completions', to: 'anthropic-messages' },
    )!;
    expect(result.statusCode).toBe(200);
    expect(result.headers).toEqual({ 'Cache-Control': 'private, no-store', 'x-request-id': 'upstream-1', 'content-type': 'application/json' });
    expect(jsonOf(result).type).toBe('message');
  });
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

  it('keeps a free-tier refusal\'s limit beside its error, flat or under free_tier', () => {
    const limit = { limitedBy: 'address', limit: 1000, windowMs: 86_400_000, retryAfterSeconds: 60, baseLimit: 1000, stakeTiers: [{ minPower: 520_000, multiplier: 5 }], stakePower: 0 };
    const error = { type: 'rate_limit_error', code: 'free_tier_exhausted', message: 'Free limit reached.' };
    const flat = errorEventStreamAsJson(
      response(429, sse, `event: error\ndata: ${JSON.stringify({ error, ...limit, id: 'chunk-1' })}\n\n`),
      'openai-chat-completions',
    );
    expect(jsonOf(flat)).toEqual({ error, ...limit });
    const nested = errorEventStreamAsJson(
      response(429, sse, `event: error\ndata: ${JSON.stringify({ type: 'error', error, free_tier: { ...limit, peerId: '<peerId>' } })}\n\n`),
      'anthropic-messages',
    );
    expect(jsonOf(nested)).toEqual({ type: 'error', error, free_tier: { ...limit, peerId: '<peerId>' } });
  });

  it('stops at the first structured error, and keeps no more fallback text than a message holds', () => {
    const first = { code: 'context_length_exceeded', message: 'First.' };
    const result = errorEventStreamAsJson(
      response(400, sse, `data: not json\n\ndata: ${JSON.stringify({ error: first })}\n\ndata: ${JSON.stringify({ error: { code: 'other', message: 'Second.' } })}\n\n`),
      'openai-responses',
    );
    expect(jsonOf(result)).toEqual({ error: { ...first, type: 'api_error' } });

    const frames = Array.from({ length: 50 }, (_, index) => `data: ${String(index).padStart(3, '0')}${'x'.repeat(97)}\n\n`).join('');
    const message = (jsonOf(errorEventStreamAsJson(response(502, sse, frames), 'openai-responses')).error as Record<string, unknown>).message as string;
    expect(message.length).toBe(1_000);
    expect(message.startsWith('000')).toBe(true);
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
    // With no type of its own, a Messages error is an api_error, whatever its status: a type read from the
    // status (invalid_request_error for a 400) would make the seller's failure look like the client's.
    for (const status of [400, 404, 408]) {
      expect(jsonOf(errorEventStreamAsJson(response(status, sse, 'event: error\ndata: no such model\n\n'), 'anthropic-messages')))
        .toEqual({ type: 'error', error: { type: 'api_error', message: 'no such model' } });
    }
    expect(jsonOf(errorEventStreamAsJson(response(502, sse, 'data: [DONE]\n\n'), 'openai-chat-completions')))
      .toEqual({ error: { message: 'Upstream error', type: 'api_error' } });
    expect(jsonOf(errorEventStreamAsJson(response(502, sse, ''), 'openai-chat-completions')))
      .toEqual({ error: { message: 'Upstream error', type: 'api_error' } });
    const long = jsonOf(errorEventStreamAsJson(response(502, sse, 'x'.repeat(5_000)), 'openai-responses'));
    expect(((long.error as Record<string, unknown>).message as string).length).toBe(1_000);
  });

  it('reads the error shapes the buyer reads from a JSON error body', () => {
    // A flat code and message in an `event: error` frame.
    expect(jsonOf(errorEventStreamAsJson(
      response(400, sse, `event: error\ndata: ${JSON.stringify({ code: 'context_length_exceeded', message: 'too long' })}\n\n`),
      'openai-chat-completions',
    ))).toEqual({ error: { code: 'context_length_exceeded', message: 'too long', type: 'api_error' } });
    // Not without the event name: data with a code and a message is not an error by itself.
    expect(jsonOf(errorEventStreamAsJson(
      response(400, sse, `data: ${JSON.stringify({ code: 'context_length_exceeded', message: 'too long' })}\n\n`),
      'openai-chat-completions',
    ))).toEqual({ error: { message: JSON.stringify({ code: 'context_length_exceeded', message: 'too long' }), type: 'api_error' } });
    // A code alone.
    expect(jsonOf(errorEventStreamAsJson(
      response(404, sse, `event: error\ndata: ${JSON.stringify({ error: 'model_not_found' })}\n\n`),
      'openai-responses',
    ))).toEqual({ error: { code: 'model_not_found', message: 'model_not_found', type: 'api_error' } });
    // Details beside the error join it; an error's own details stay.
    const details = { size: { _errors: ['too big'] } };
    expect(jsonOf(errorEventStreamAsJson(
      response(400, sse, `event: error\ndata: ${JSON.stringify({ error: { message: 'Bad' }, details })}\n\n`),
      'openai-chat-completions',
    ))).toEqual({ error: { message: 'Bad', details, type: 'api_error' } });
    const own = { field: 'own' };
    expect(jsonOf(errorEventStreamAsJson(
      response(400, sse, `event: error\ndata: ${JSON.stringify({ error: { message: 'Bad', details: own }, details })}\n\n`),
      'openai-chat-completions',
    ))).toEqual({ error: { message: 'Bad', details: own, type: 'api_error' } });
  });

  it(`reads at most ${MAX_SSE_ERROR_FRAMES} frames for the error`, () => {
    const error = { code: 'context_length_exceeded', message: 'too long' };
    const stream = (before: number) => 'data: {x\n\n'.repeat(before) + `data: ${JSON.stringify({ error })}\n\n`;
    // The last frame read.
    expect(jsonOf(errorEventStreamAsJson(response(400, sse, stream(MAX_SSE_ERROR_FRAMES - 1)), 'openai-responses')))
      .toEqual({ error: { ...error, type: 'api_error' } });
    // One frame past it: the text read so far stands for the error.
    const past = jsonOf(errorEventStreamAsJson(response(400, sse, stream(MAX_SSE_ERROR_FRAMES)), 'openai-responses')).error as Record<string, unknown>;
    expect(past.code).toBeUndefined();
    expect(past.message).toBe(Array.from({ length: 333 }, () => '{x').join('\n') + '\n{');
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
