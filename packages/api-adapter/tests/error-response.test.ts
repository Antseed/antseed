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

  for (const to of ['openai-chat-completions', 'anthropic-messages'] as const) {
    for (const streamRequested of [false, true]) {
      it(`answers a failed Responses body as a ${to} error without its output (stream: ${streamRequested})`, () => {
        for (const output of [[], OUTPUT]) {
          const error = { code: 'server_error', message: 'backend failed' };
          const result = translate('openai-responses', to, { id: 'resp_1', status: 'failed', error, output }, streamRequested);
          expect(result.noAnswer).toBe(output.length === 0);
          expect(result.response.statusCode).toBe(502);
          expect(result.response.headers).toEqual({ 'x-request-id': 'upstream-1', 'content-type': 'application/json' });
          expect(jsonOf(result.response)).toEqual(to === 'anthropic-messages'
            ? { type: 'error', error: { type: 'api_error', message: 'backend failed' } }
            : { error: { ...error, type: 'api_error' } });
        }
      });
    }
  }

  it.each(['failed', 'cancelled'])('answers a %s Responses body that names no error as an error', (status) => {
    const { response: result } = translate('openai-responses', 'openai-chat-completions', { id: 'resp_1', status, error: null, output: OUTPUT });
    expect(result.statusCode).toBe(502);
    expect(jsonOf(result)).toEqual({ error: { type: 'api_error', message: 'Upstream error' } });
  });

  for (const { from, to } of TRANSLATED_PAIRS) {
    it(`answers a 200 error body from ${from} as a ${to} error`, () => {
      const { response: result, noAnswer } = translate(from, to, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } });
      expect(noAnswer).toBe(true);
      expect(result.statusCode).toBe(502);
      expect(jsonOf(result)).toEqual(to === 'anthropic-messages'
        ? { type: 'error', error: { type: 'api_error', message: 'Overloaded' } }
        : { error: { type: 'overloaded_error', message: 'Overloaded' } });
    });
  }

  it.each([
    [{ type: 'request_too_large' }, 400],
    [{ code: 'invalid_prompt' }, 400],
    [{ code: 'image_too_large' }, 400],
    [{ code: 'unsupported_parameter', type: 'invalid_request_error' }, 400],
    // The seller's own fault, though OpenAI types it as a request error: another seller can answer.
    [{ code: 'model_not_found', type: 'invalid_request_error' }, 502],
    [{ code: 'some_new_code' }, 502],
    // Words an error about the request may use too.
    [{ type: 'invalid_request_error', message: 'Tool "lookup" made an unauthorized call: invalid api_key argument.' }, 400],
  ])('gives the error %j the status %i', (error, status) => {
    const { response: result, errorCode } = translate('openai-responses', 'openai-chat-completions', { status: 'failed', error: { message: 'No.', ...error }, output: [] });
    expect(result.statusCode).toBe(status);
    expect(jsonOf(result).error).toMatchObject({ message: 'No.', ...error });
    expect(errorCode).toBe((error as { code?: string }).code);
  });

  it.each([
    { code: 'rate_limit_exceeded' },
    { code: 'rate_limit_exceeded', type: 'tokens' },
    // The type alone would make it the request's fault.
    { code: 'rate_limit_exceeded', type: 'invalid_request_error' },
    { type: 'rate_limit_error' },
  ])('gives a rate limit the status 502 and no word of the seller\'s account: %j', (error) => {
    // Not a 429, which the buyer sends to the same seller again: a seller charges for each 200.
    const message = 'Rate limit reached for example-model in organization example-org. Limit: 20 / min. Current: 24 / min. Send your API key owner a note.';
    const failed = { status: 'failed', error: { ...error, message }, output: [] };
    const chat = translate('openai-responses', 'openai-chat-completions', failed);
    expect([chat.response.statusCode, jsonOf(chat.response), chat.errorCode]).toEqual([502, { error: { type: 'api_error', ...error, message: 'Rate limit reached' } }, error.code]);
    const messages = translate('openai-responses', 'anthropic-messages', failed).response;
    expect([messages.statusCode, jsonOf(messages)]).toEqual([502, { type: 'error', error: { type: 'api_error', message: 'Rate limit reached' } }]);
  });

  it('does not pass on an error code or type that is no text', () => {
    const malformed = { toString: null, valueOf: null };
    const { response: result, errorCode } = translate('openai-responses', 'openai-chat-completions', { status: 'failed', error: { code: malformed, type: malformed, message: 'No.' }, output: [] });
    expect([result.statusCode, jsonOf(result), errorCode]).toEqual([502, { error: { code: null, type: 'api_error', message: 'No.' } }, undefined]);
  });

  it.each([
    [{ status: 'failed', error: null, code: 'rate_limit_exceeded', message: 'Slow down.', output: OUTPUT }, 502],
    [{ type: 'error', code: 'rate_limit_exceeded', message: 'Slow down.', param: null, sequence_number: 0 }, 502],
    [{ code: 'rate_limit_exceeded', message: 'Slow down.' }, 502],
    [{ error: 'rate_limit_exceeded', message: 'Slow down.' }, 502],
    [{ code: 'invalid_prompt', message: 'Slow down.' }, 400],
  ])('reads the code of the flat error %j', (body, status) => {
    const code = body.code ?? body.error;
    const message = code === 'rate_limit_exceeded' ? 'Rate limit reached' : 'Slow down.';
    const chat = translate('openai-responses', 'openai-chat-completions', body);
    expect([chat.response.statusCode, jsonOf(chat.response), chat.errorCode]).toEqual([status, { error: { type: 'api_error', code, message, ...('param' in body ? { param: null } : {}) } }, code]);
    // A Messages error has no code of its own, so the outcome says it.
    expect(translate('openai-responses', 'anthropic-messages', body).errorCode).toBe(code);
  });

  it('leaves an answer that also has a top-level code and message as it was', () => {
    const { response: result, errorCode } = translate('openai-responses', 'anthropic-messages', { status: 'completed', code: 'ok', message: 'success', output: OUTPUT });
    expect([result.statusCode, jsonOf(result).stop_reason, errorCode]).toEqual([200, 'tool_use', undefined]);
  });

  it.each([
    { code: 'invalid_api_key', type: 'invalid_request_error', message: 'Incorrect API key provided: example-key' },
    { code: 'credit_balance_exhausted', type: 'insufficient_quota', message: 'Organization example-org is out of funds.' },
    { code: 'project_spend_limit_exceeded', message: 'Project example-project reached its limit.' },
    { type: 'authentication_error', message: 'Bad key example-key' },
    { type: 'permission_error', message: 'example-org may not use this model.' },
    { type: 'billing_error', message: 'example-org has not paid.' },
    { type: 'invalid_request_error', message: 'Your credit balance is too low to access the API.' },
    { message: 'Incorrect API key provided: example-key.' },
    { message: 'invalid x-api-key example-key' },
    { type: 'invalid_request_error', message: 'Invalid Authentication for example-key' },
    { type: 'invalid_request_error', message: 'The API key example-key was rejected.' },
    { message: 'Unauthorized: example-key was refused' },
    { message: 'The API key example-key was rejected for account example-org' },
    { code: 'some_new_code', type: 'some_new_type', message: 'OPENAI_API_KEY example-key has expired' },
    { code: 'Invalid API key example-key', message: 'Request failed.' },
  ])('hides an error about the seller\'s own account: %j', (error) => {
    const message = 'The service is unavailable on this seller right now';
    const chat = translate('openai-responses', 'openai-chat-completions', { status: 'failed', error: { ...error, param: 'example-param' }, output: [] }).response;
    expect([chat.statusCode, jsonOf(chat)]).toEqual([502, { error: { type: 'upstream_unavailable', code: 'upstream_unavailable', message } }]);
    const messages = translate('openai-chat-completions', 'anthropic-messages', { error }).response;
    expect([messages.statusCode, jsonOf(messages)]).toEqual([502, { type: 'error', error: { type: 'api_error', message } }]);
  });

  it.each([
    { code: 'invalid_prompt', message: 'The prompt quotes "extra usage" of example-org.' },
    { code: 'invalid_prompt', message: 'The API key example-key has expired.' },
    { code: 'invalid_image', type: 'invalid_request_error', message: 'OPENAI_API_KEY example-key has expired.' },
  ])('keeps an error with a request code a 400, without its message, when that has the words of an account error: %j', (error) => {
    const message = 'The request was not accepted';
    const chat = translate('openai-responses', 'openai-chat-completions', { status: 'failed', error, output: [] });
    expect([chat.response.statusCode, jsonOf(chat.response), chat.errorCode]).toEqual([400, { error: { type: 'api_error', ...error, message } }, error.code]);
    const messages = translate('openai-chat-completions', 'anthropic-messages', { error }).response;
    expect([messages.statusCode, jsonOf(messages)]).toEqual([400, { type: 'error', error: { type: 'invalid_request_error', message } }]);
  });

  it('leaves incomplete, empty and complete answers as they were, also with an error that says nothing', () => {
    const read = (body: Record<string, unknown>) => {
      const { response: result, noAnswer } = translate('openai-responses', 'anthropic-messages', body);
      return [result.statusCode, jsonOf(result).stop_reason, noAnswer];
    };
    expect(read({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, error: null, output: [] })).toEqual([200, 'max_tokens', false]);
    expect(read({ status: 'completed', error: null, output: [] })).toEqual([200, 'end_turn', true]);
    for (const error of [null, {}, { code: null, message: '' }]) {
      expect(read({ status: 'completed', error, output: OUTPUT })).toEqual([200, 'tool_use', false]);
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
