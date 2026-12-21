import { describe, expect, it } from 'vitest';
import { bufferedSseAnswer } from '../src/buffered-sse.js';
import { transformRequest } from '../src/request-transform.js';
import { transformResponseWithOutcome } from '../src/response-transform.js';
import { createStreamingAdapter } from '../src/stream-transform.js';
import type { ServiceApiProtocol } from '../src/types.js';
import { parseSseBuffer } from '../src/utils.js';

const responses = 'openai-responses';
const chat = 'openai-chat-completions';
const messages = 'anthropic-messages';
function translate(
  from: ServiceApiProtocol,
  to: ServiceApiProtocol,
  body: unknown,
  streamRequested = false,
  statusCode = 200,
  headers: Record<string, string> = {},
) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const result = transformResponseWithOutcome({
    requestId: 'r', statusCode, headers, body: new TextEncoder().encode(raw),
  }, { from, to, streamRequested });
  if (!result) throw new Error(`no translation from ${from} to ${to}`);
  const text = new TextDecoder().decode(result.response.body);
  return { ...result, status: result.response.statusCode, text, json: () => JSON.parse(text) };
}
/** The JSON data of each event of a translated stream, in order. */
const streamed = (text: string) => parseSseBuffer(text).events
  .filter(({ data }) => data !== '[DONE]')
  .map(({ data }) => JSON.parse(data));
const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const call = (args: unknown) => ({ type: 'function_call', name: 'lookup', call_id: 'call_1', arguments: args });
function runLive(from: ServiceApiProtocol, to: ServiceApiProtocol, frames: string[], fallbackModel = 'gpt-5') {
  const adapter = createStreamingAdapter({ from, to, fallbackModel });
  if (!adapter) throw new Error(`expected streaming adapter from ${from} to ${to}`);
  adapter.adaptStart({ requestId: 'r', statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array(0) });
  const text = frames.flatMap((frame, index) =>
    adapter.adaptChunk({ requestId: 'r', data: new TextEncoder().encode(frame), done: index === frames.length - 1 }),
  ).map((chunk) => new TextDecoder().decode(chunk.data)).join('');
  return { text, events: streamed(text), outcome: adapter.outcome?.() };
}

describe('translated buffered replies', () => {
  it.each([chat, messages] as const)('reports failed and cancelled Responses to %s before rendering any output', (to) => {
    for (const stream of [false, true]) {
      const result = translate(responses, to, {
        status: 'failed', output: [call('{}')], error: { message: 'backend failed', code: 'server_error' },
      }, stream);
      expect(result.status).toBe(502);
      expect(result.response.headers['content-type']).toBe('application/json');
      expect(result.noAnswer).toBeUndefined();
      expect(result.text).not.toContain('lookup');
      const error = result.json().error;
      expect(error.message).toBe('backend failed');
      if (to === chat) expect(error.code).toBe('server_error');
      else expect(error.type).toBe('api_error');
    }
    const cancelled = translate(responses, to, { status: 'cancelled', error: null, output: [] });
    expect(cancelled.status).toBe(502);
    expect(cancelled.json().error.message).toMatch(/cancelled/);
    const cancelledSse = translate(responses, to, event('response.cancelled', { response: { id: 'resp_1', status: 'cancelled', error: null, output: [] } }));
    expect(cancelledSse.status).toBe(502);
    expect(cancelledSse.json().error.message).toMatch(/cancelled/);
  });

  it('maps explicit 2xx errors, preserving the reason and client error details', () => {
    for (const [code, status] of [['rate_limit_exceeded', 429], ['context_length_exceeded', 400]] as const) {
      expect(translate(responses, chat, { status: 'failed', error: { code, message: 'failed' } }).status).toBe(status);
    }
    const error = { type: 'invalid_request_error', message: 'invalid value', param: 'temperature', code: 'bad_value' };
    const result = translate(chat, responses, { error });
    expect(result.status).toBe(400);
    expect(result.json().error).toMatchObject(error);
    expect(translate(messages, chat, { type: 'error', error: { type: 'overloaded_error', message: 'busy' } }).status).toBe(503);
    expect(translate(chat, messages, { choices: [{ message: { content: 'partial' }, finish_reason: 'error' }] }).status).toBe(502);
  });

  it('rejects malformed bodies and unfinished jobs without reclassifying normal empty or incomplete replies', () => {
    for (const body of ['<html>', '{"output":', '[]', {}, { output: true }, ...['queued', 'in_progress'].map(status => ({ id: 'resp_1', status, output: [] }))]) {
      const result = translate(responses, chat, body);
      expect(result.status).toBe(502);
      expect(result.noAnswer).toBeUndefined();
    }
    expect(translate(chat, messages, { choices: [{}] }).status).toBe(502);
    expect(translate(messages, responses, {}).status).toBe(502);
    expect(translate(responses, chat, { status: 'completed', output: [] }).noAnswer).toBe(true);
    expect(translate(responses, chat, { status: 'incomplete', output: [] }).noAnswer).toBe(false);
    expect(translate(chat, messages, { choices: [] }).noAnswer).toBe(true);
  });

  it('rejects invalid completed calls instead of inventing input, even beside a valid call', () => {
    for (const args of ['{"x":', '[]', 'null', 'true', '123', '"text"', null]) {
      expect(translate(responses, messages, { output: [call('{}'), call(args)] }).status).toBe(502);
      const message = { tool_calls: [{ type: 'function', function: { name: 'lookup', arguments: args } }] };
      expect(translate(chat, responses, { choices: [{ message, finish_reason: 'tool_calls' }] }).status).toBe(502);
    }
    expect(translate(messages, chat, { content: [{ type: 'tool_use', name: 'lookup', input: [] }] }).status).toBe(502);
    expect(translate(responses, messages, { output: [call('{}')] }).json().content[0].input).toEqual({});
    // Absent Chat JSON tool arguments mean no arguments (matching buffered SSE).
    const chatReply = { choices: [{ message: { tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup' } }] }, finish_reason: 'tool_calls' }] };
    expect(translate(chat, messages, chatReply).json().content).toEqual([{ type: 'tool_use', id: 'call_1', name: 'lookup', input: {} }]);
    expect(translate(chat, responses, chatReply).json().output[0]).toMatchObject({ type: 'function_call', arguments: '{}', status: 'completed' });
  });

  it('treats an explicitly incomplete tool as cut even under a completed response', () => {
    const result = translate(responses, messages, { status: 'completed', output: [{ ...call('{'), status: 'incomplete' }] });
    expect(result.status).toBe(200);
    expect(result.noAnswer).toBe(false);
    expect(result.json().stop_reason).toBe('max_tokens');
    expect(result.text).not.toContain('"raw"');
  });

  it('reads a whole Responses SSE body, keeping delta-only partial output and the first terminal outcome', () => {
    const partial = event('response.output_text.delta', { delta: 'half' });
    const ended = event('response.incomplete', { response: { incomplete_details: { reason: 'max_output_tokens' }, output: [] } });
    const failed = event('response.failed', { response: { error: { message: 'failure' } } });
    const result = translate(responses, chat, partial + ended + failed);
    expect(result.json().choices[0]).toMatchObject({ message: { content: 'half' }, finish_reason: 'length' });
    expect(translate(responses, chat, failed + ended).json().error.message).toBe('failure');
    for (const cut of [': ping\n\n', partial, partial + ended.trimEnd(), 'data: broken\n\n' + ended]) {
      expect(translate(responses, chat, cut).status).toBe(502);
    }
  });

  it.each([
    ['response.output_text.done', { text: 'Final answer' }],
    ['response.content_part.done', { part: { type: 'output_text', text: 'Final answer' } }],
    ['response.refusal.done', { refusal: 'Final answer' }],
    ['response.content_part.done', { part: { type: 'refusal', refusal: 'Final answer' } }],
  ] as const)('recovers %s with no deltas or only a prefix, exactly once', (type, data) => {
    const done = event(type, data);
    const delta = type === 'response.refusal.done' || ('part' in data && data.part.type === 'refusal')
      ? 'response.refusal.delta' : 'response.output_text.delta';
    for (const prefix of ['', event(delta, { delta: 'Final' })]) {
      const result = translate(responses, chat, prefix + done + done + event('response.completed', { response: { output: [] } }));
      expect(result.json().choices[0].message.content).toBe('Final answer');
      expect(result.noAnswer).toBe(false);
    }
  });

  it('merges item snapshots in output and content order without losing deltas or duplicating a suffix', () => {
    const stream = event('response.output_text.delta', { output_index: 2, delta: 'last' })
      + event('response.output_text.done', { output_index: 2, text: ' word' })
      + event('response.output_item.done', { output_index: 1, item: call('{}') })
      + event('response.refusal.delta', { output_index: 0, content_index: 1, delta: 'second' })
      + event('response.output_text.delta', { output_index: 0, content_index: 0, delta: 'first' })
      + event('response.output_item.done', { output_index: 0, item: { type: 'message', content: [
        { type: 'output_text', text: 'first line' }, { type: 'refusal', refusal: '' },
      ] } })
      + event('response.output_item.added', { output_index: 2, item: { type: 'message', content: [{ type: 'output_text', text: 'last' }] } })
      + event('response.output_item.done', { output_index: 2, item: { type: 'message', content: [{ type: 'output_text', text: '' }] } })
      + event('response.completed', { response: { output: [] } });
    expect(translate(responses, messages, stream).json().content).toEqual([
      { type: 'text', text: 'first line\nsecond' },
      { type: 'tool_use', id: 'call_1', name: 'lookup', input: {} },
      { type: 'text', text: 'last word' },
    ]);
  });

  it('reassembles buffered Chat calls and Messages text only when the stream finished', () => {
    const chunk = (args: string, finish_reason: string | null) => `data: ${JSON.stringify({ choices: [{
      delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'lookup', arguments: args } }] }, finish_reason,
    }] })}\n\n`;
    const start = chunk('{"x":', null);
    expect(translate(chat, messages, start + chunk('1}', 'tool_calls')).json().content[0].input).toEqual({ x: 1 });
    expect(translate(chat, messages, start + chunk('', 'tool_calls')).status).toBe(502);
    const text = event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Hi' } });
    expect(translate(messages, chat, text).status).toBe(502);
    expect(translate(messages, chat, text + event('message_stop', {})).json().choices[0].message.content).toBe('Hi');
  });

  it('collects non-null Messages usage until message_stop, preserving the first stop reason', () => {
    const start = event('message_start', { message: { id: 'msg_1', usage: { input_tokens: 7, output_tokens: 1 } } })
      + event('content_block_delta', { delta: { type: 'text_delta', text: 'answer' } })
      + event('message_delta', { delta: { stop_reason: 'max_tokens' }, usage: { input_tokens: null, output_tokens: 3 } });
    const tail = event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { input_tokens: null, output_tokens: 6 } })
      + event('message_delta', { usage: { output_tokens: null } });
    for (const end of ['', event('message_stop', {}) + event('message_delta', { usage: { output_tokens: 99 } })]) {
      const body = translate(messages, chat, start + tail + end).json();
      expect(body.usage).toMatchObject({ prompt_tokens: 7, completion_tokens: 6, total_tokens: 13 });
      expect(body.choices[0].finish_reason).toBe('length');
    }
  });

  it('reads a nested rate limit from a buffered response.failed even with a top-level error', () => {
    const error = { code: 'rate_limit_exceeded', message: 'slow down' };
    for (const extra of [{}, { error: { message: 'failed' } }]) {
      const body = event('response.failed', { response: { status: 'failed', error }, ...extra });
      const result = translate(responses, chat, body);
      expect(result.status).toBe(429);
      expect(result.json().error).toMatchObject(error);
    }
  });

  it('rejects a malformed terminal response instead of synthesizing an empty completion', () => {
    expect(translate(responses, chat, event('response.completed', {})).status).toBe(502);
    expect(translate(responses, chat, event('response.completed', { response: { output: 'oops' } })).status).toBe(502);
  });

  it('accepts Chat text ended by [DONE] alone, but rejects the same stream cut short', () => {
    const text = 'data: {"choices":[{"delta":{"content":"answer"}}]}\n\n';
    expect(translate(chat, messages, text).status).toBe(502);
    const result = translate(chat, messages, text + 'data: [DONE]\n\n');
    expect(result.json().content).toEqual([{ type: 'text', text: 'answer' }]);
    expect(result.json().stop_reason).toBeNull();
  });

  it('keeps completed parallel Chat calls distinct when the index is reused', () => {
    const tool_calls = ['a', 'b'].map(id => ({ id, index: 0, function: { name: 'lookup', arguments: JSON.stringify({ id }) } }));
    const stream = `data: ${JSON.stringify({ choices: [{ delta: { tool_calls }, finish_reason: 'tool_calls' }] })}\n\n`;
    const result = translate(chat, messages, stream).json();
    expect(result.content).toEqual([
      { type: 'tool_use', id: 'a', name: 'lookup', input: { id: 'a' } },
      { type: 'tool_use', id: 'b', name: 'lookup', input: { id: 'b' } },
    ]);
  });

  it('preserves a cut Messages tool input as partial JSON, never an invented executable object', () => {
    const stream = event('content_block_start', { content_block: { type: 'tool_use', id: 'tool_1', name: 'lookup', input: {} } })
      + event('content_block_delta', { delta: { type: 'input_json_delta', partial_json: '{"x":' } });
    const end = (stop_reason: string) => event('message_delta', { delta: { stop_reason } });
    expect(translate(messages, responses, stream + end('tool_use')).status).toBe(502);
    const cut = translate(messages, responses, stream + end('max_tokens')).json();
    expect(cut.output[0]).toMatchObject({ status: 'incomplete', arguments: '{"x":' });
  });

  it('keeps the tool name when a Chat continuation chunk repeats name ""', () => {
    const chunk = (body: object) => `data: ${JSON.stringify(body)}\n\n`;
    const stream = chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'lookup', arguments: '' } }] } }] })
      + chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: '', arguments: '{"x":1}' } }] } }] })
      + chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
    expect(translate(chat, messages, stream).json().content).toEqual([
      { type: 'tool_use', id: 'call_1', name: 'lookup', input: { x: 1 } },
    ]);
  });

  it('accepts a Chat closing chunk that carries only its finish reason', () => {
    const closing = 'data: {"choices":[{"index":0,"finish_reason":"stop"}]}\n\n';
    const empty = translate(chat, messages, closing);
    expect(empty.status).toBe(200);
    expect(empty.noAnswer).toBe(true);
    const answered = translate(chat, messages, 'data: {"choices":[{"delta":{"content":"answer"}}]}\n\n' + closing);
    expect(answered.json()).toMatchObject({ content: [{ type: 'text', text: 'answer' }], stop_reason: 'end_turn' });
  });

  it('reads CRLF line endings and multi-line data fields', () => {
    const crlf = 'data: {"choices":[{"delta":{"content":"an"}}]}\r\n\r\n'
      + 'data: {"choices":[{"delta":{"content":"swer"},"finish_reason":"stop"}]}\r\n\r\ndata: [DONE]\r\n\r\n';
    expect(translate(chat, messages, crlf).json().content).toEqual([{ type: 'text', text: 'answer' }]);
    const multiline = 'event: response.completed\ndata: {"type":"response.completed",\n'
      + 'data: "response":{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"joined"}]}]}}\n\n';
    expect(translate(responses, chat, multiline).json().choices[0].message.content).toBe('joined');
    expect(translate(responses, chat, multiline.replaceAll('\n', '\r\n')).json().choices[0].message.content).toBe('joined');
  });

  it('keeps streamed text a partial terminal output leaves out or repeats as an empty shell, and only the calls it holds', () => {
    const fc = { ...call('{"x":1}'), id: 'fc_1' };
    const streamedItems = event('response.output_text.delta', { output_index: 0, delta: 'Looking it up' })
      + event('response.output_item.done', { output_index: 1, item: fc });
    const text = { type: 'text', text: 'Looking it up' };
    for (const output of [[fc], [{ type: 'message', content: [] }, fc]]) {
      const ended = event('response.completed', { response: { status: 'completed', output } });
      expect(translate(responses, messages, streamedItems + ended).json().content).toEqual([
        text, { type: 'tool_use', id: 'call_1', name: 'lookup', input: { x: 1 } },
      ]);
    }
    // A call the terminal output leaves out is no part of the answer.
    const shellOnly = event('response.completed', { response: { status: 'completed', output: [{ type: 'message', content: [] }] } });
    expect(translate(responses, messages, streamedItems + shellOnly).json().content).toEqual([text]);
    // A terminal snapshot may finish streamed arguments.
    const partial = event('response.output_item.added', { output_index: 0, item: call('') })
      + event('response.function_call_arguments.delta', { output_index: 0, delta: '{"x":' });
    const finished = event('response.completed', { response: { status: 'completed', output: [call('{"x":1}')] } });
    expect(translate(responses, messages, partial + finished).json().content[0].input).toEqual({ x: 1 });
  });

  it('rejects done or terminal tool arguments that contradict the streamed ones', () => {
    const added = event('response.output_item.added', { output_index: 0, item: call('') });
    const delta = (text: string) => event('response.function_call_arguments.delta', { output_index: 0, delta: text });
    const completed = (output: unknown[]) => event('response.completed', { response: { status: 'completed', output } });
    for (const ending of [
      event('response.function_call_arguments.done', { output_index: 0, arguments: '{"b":2}' }) + completed([]),
      event('response.output_item.done', { output_index: 0, item: call('{"b":2}') }) + completed([]),
      completed([call('{"b":2}')]),
    ]) {
      const result = translate(responses, messages, added + delta('{"a":') + ending);
      expect(result.status).toBe(502);
      expect(result.json().error.message).toMatch(/contradict/);
    }
    // The same arguments, only spaced or ordered differently, are no contradiction; another array order is.
    const snapshot = (streamedArgs: string, doneArgs: string) => translate(responses, messages,
      added + delta(streamedArgs) + event('response.function_call_arguments.done', { output_index: 0, arguments: doneArgs }) + completed([]));
    expect(snapshot('{"a": 1}', '{"a":1}').json().content[0].input).toEqual({ a: 1 });
    expect(snapshot('{"a":1,"b":{"c":2,"d":3}}', '{"b":{"d":3,"c":2},"a":1}').json().content[0].input).toEqual({ a: 1, b: { c: 2, d: 3 } });
    for (const [streamedArgs, doneArgs] of [['{"a":[1,2]}', '{"a":[2,1]}'], ['{"a":1,"b":2}', '{"b":2,"a":2}'], ['{"a":1}', '{"b":1}']] as const) {
      expect(snapshot(streamedArgs, doneArgs).status).toBe(502);
    }
  });

  it('keeps scanning past a tool-argument conflict for an explicit upstream failure, while falling back to the conflict on terminal completion or EOF', () => {
    const added = event('response.output_item.added', { output_index: 0, item: call('') });
    const delta = event('response.function_call_arguments.delta', { output_index: 0, delta: '{"a":' });
    const conflicts = [
      event('response.function_call_arguments.done', { output_index: 0, arguments: '{"b":2}' }),
      event('response.output_item.done', { output_index: 0, item: call('{"b":2}') }),
    ];
    for (const bad of conflicts) {
      const prefix = added + delta + bad;
      const rateLimit = translate(responses, chat, prefix + event('response.failed', {
        response: { status: 'failed', error: { code: 'rate_limit_exceeded', message: 'slow down' } },
      }));
      expect(rateLimit.status).toBe(429);
      expect(rateLimit.json().error.message).toBe('slow down');

      const badRequest = translate(responses, chat, prefix + event('response.failed', {
        response: { status: 'failed', error: { code: 'context_length_exceeded', message: 'too long' } },
      }));
      expect(badRequest.status).toBe(400);
      expect(badRequest.json().error.message).toBe('too long');

      const cancelled = translate(responses, chat, prefix + event('response.cancelled', {
        response: { status: 'cancelled', error: { message: 'stopped by user' } },
      }));
      expect(cancelled.status).toBe(502);
      expect(cancelled.json().error.message).toBe('stopped by user');

      const plainError = translate(responses, chat, `${prefix}event: error\ndata: upstream reset\n\n`);
      expect(plainError.status).toBe(502);
      expect(plainError.json().error.message).toBe('upstream reset');

      for (const ending of [
        event('response.completed', { response: { status: 'completed', output: [] } }),
        event('response.incomplete', { response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] } }),
        '',
      ]) {
        const answer = bufferedSseAnswer(responses, prefix + ending);
        expect(answer).toMatchObject({ status: 'failed', error: { message: expect.stringMatching(/contradict/) } });
        const translated = translate(responses, chat, prefix + ending);
        expect(translated.status).toBe(502);
        expect(translated.json().error.message).toMatch(/contradict/);
      }
    }

    // Earlier queued job followed by conflict and EOF still fails with contradiction.
    const queuedConflict = event('response.queued', { response: { id: 'resp_1', status: 'queued' } }) + added + delta + conflicts[0];
    expect(bufferedSseAnswer(responses, queuedConflict)).toMatchObject({ status: 'failed', error: { message: expect.stringMatching(/contradict/) } });
    expect(translate(responses, chat, queuedConflict).status).toBe(502);

    // A terminal response carrying an explicit failed/cancelled status still wins over an earlier conflict.
    const completedFailed = translate(responses, chat, added + delta + conflicts[0] + event('response.completed', {
      response: { status: 'failed', error: { code: 'rate_limit_exceeded', message: 'terminal limit' } },
    }));
    expect(completedFailed.status).toBe(429);
    expect(completedFailed.json().error.message).toBe('terminal limit');

    // Broken data after a conflict still falls back to the contradiction failure at EOF instead of null.
    const brokenAfterConflict = `${added}${delta}${conflicts[0]}event: response.output_text.delta\ndata: broken\n\n`;
    expect(bufferedSseAnswer(responses, brokenAfterConflict)).toMatchObject({ status: 'failed', error: { message: expect.stringMatching(/contradict/) } });
    expect(translate(responses, chat, brokenAfterConflict).status).toBe(502);

    // A lone-CR (WHATWG) SSE stream collapses cleanly too.
    const loneCr = `event: response.completed\rdata: ${JSON.stringify({ response: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'cr ok' }] }] } })}\r\r`;
    expect(translate(responses, chat, loneCr).json().choices[0].message.content).toBe('cr ok');

    // Completed no-argument Chat SSE tool calls serialize arguments as "{}" in both Responses JSON and synthesized SSE.
    const noArgChatSse = 'data: {"id":"chatcmpl-1","model":"gpt-5","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"ping","arguments":""}}]}}]}\n\n'
      + 'data: {"id":"chatcmpl-1","model":"gpt-5","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n'
      + 'data: [DONE]\n\n';
    const jsonResp = translate(chat, responses, noArgChatSse, false);
    expect(jsonResp.status).toBe(200);
    expect(jsonResp.json().output[0]).toMatchObject({ type: 'function_call', call_id: 'call_1', name: 'ping', status: 'completed', arguments: '{}' });
    expect(JSON.parse(jsonResp.json().output[0].arguments)).toEqual({});
    const sseResp = translate(chat, responses, noArgChatSse, true);
    expect(sseResp.status).toBe(200);
    const collapsedSse = bufferedSseAnswer(responses, sseResp.text);
    const sseCall = (collapsedSse?.output as Array<{ type: string; arguments: string; status: string }>)[0];
    expect(sseCall).toMatchObject({ type: 'function_call', status: 'completed', arguments: '{}' });
    expect(JSON.parse(sseCall.arguments)).toEqual({});
    // Live streaming Chat -> Responses also normalizes completed no-argument calls to "{}" on done and completed events.
    const liveAdapter = createStreamingAdapter({ from: chat, to: responses, fallbackModel: 'gpt-5' });
    const liveSse = [
      ...(liveAdapter?.adaptChunk({ requestId: 'req-live-noarg', data: new TextEncoder().encode(noArgChatSse), done: true }) ?? []),
    ].map((c) => new TextDecoder().decode(c.data)).join('');
    expect(liveSse).toContain('"type":"response.function_call_arguments.done"');
    expect(liveSse).toContain('"arguments":"{}"');
    const collapsedLive = bufferedSseAnswer(responses, liveSse);
    expect((collapsedLive?.output as Array<{ arguments: string; status: string }>)[0]).toMatchObject({ status: 'completed', arguments: '{}' });

    // A replacement response ID clears the earlier conflict; a stray failure after a completed response is ignored.
    const replaced = event('response.created', { response: { id: 'resp_1', status: 'in_progress' } })
      + added + delta + conflicts[0]
      + event('response.created', { response: { id: 'resp_2', status: 'in_progress' } })
      + event('response.completed', { response: { id: 'resp_2', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'fresh' }] }] } });
    expect(translate(responses, chat, replaced).json().choices[0].message.content).toBe('fresh');

    const completedThenFailed = event('response.completed', { response: { id: 'resp_1', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'done' }] }] } })
      + event('response.failed', { response: { id: 'resp_1', status: 'failed', error: { code: 'rate_limit_exceeded', message: 'late' } } });
    expect(translate(responses, chat, completedThenFailed).status).toBe(200);
    expect(translate(responses, chat, completedThenFailed).json().choices[0].message.content).toBe('done');
  });

  it('rejects a terminal event without a response object even after deltas', () => {
    const partial = event('response.output_text.delta', { delta: 'half' });
    for (const ended of [event('response.completed', {}), event('response.completed', { response: 'bad' }), event('response.incomplete', { response: null })]) {
      const result = translate(responses, chat, partial + ended);
      expect(result.status).toBe(502);
      expect(result.noAnswer).toBeUndefined();
    }
  });

  it('keeps the created usage, id and model when the terminal response omits or nulls them', () => {
    const created = event('response.created', { response: {
      id: 'resp_1', model: 'gpt-x', usage: { input_tokens: 9, output_tokens: 0, input_tokens_details: { cached_tokens: 4 } },
    } });
    const text = event('response.output_text.delta', { delta: 'hi' });
    const nulled = translate(responses, chat, created + text + event('response.completed', { response: {
      id: null, model: '', usage: null, output: [],
    } })).json();
    expect(nulled).toMatchObject({ id: 'resp_1', model: 'gpt-x', usage: { prompt_tokens: 9, prompt_tokens_details: { cached_tokens: 4 } } });
    const partial = translate(responses, chat, created + text + event('response.completed', { response: {
      usage: { output_tokens: 5, input_tokens: null }, output: [],
    } })).json();
    expect(partial.usage).toMatchObject({ prompt_tokens: 9, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 4 } });
  });

  it('reports a plain-text response.failed or response.cancelled with its text', () => {
    for (const [type, text] of [['response.failed', 'upstream exploded'], ['response.cancelled', 'upstream stopped']]) {
      const result = translate(responses, chat, `event: ${type}\ndata: ${text}\n\n`);
      expect(result.status).toBe(502);
      expect(result.json().error.message).toBe(text);
    }
  });

  it('drops an earlier Messages output breakdown when a newer total comes with a null one', () => {
    const body = event('message_start', { message: { id: 'msg_1', usage: { input_tokens: 5, output_tokens: 1 } } })
      + event('content_block_delta', { delta: { type: 'text_delta', text: 'answer' } })
      + event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3, output_tokens_details: { thinking_tokens: 2 } } })
      + event('message_delta', { usage: { output_tokens: 6, output_tokens_details: null } })
      + event('message_stop', {});
    const usage = translate(messages, chat, body).json().usage;
    expect(usage).toMatchObject({ prompt_tokens: 5, completion_tokens: 6 });
    expect(usage.completion_tokens_details).toBeUndefined();
  });

  it('rejects Messages tool input whose content_block_start never declared a tool', () => {
    const start = (content_block: object) => event('content_block_start', { index: 0, content_block });
    const input = (partial_json: string) => event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json } });
    const body = input('{"x":') + input('1}') + event('message_delta', { delta: { stop_reason: 'tool_use' } }) + event('message_stop', {});
    for (const undeclared of [body, start({ type: 'text', text: '' }) + body]) {
      const result = translate(messages, chat, undeclared);
      expect(result.status).toBe(502);
      expect(result.text).not.toContain('tool_calls');
    }
    const declared = translate(messages, chat, start({ type: 'tool_use', id: 'tool_9', name: 'lookup', input: {} }) + body);
    expect(declared.status).toBe(200);
    expect(declared.json().choices[0].message.tool_calls).toEqual([
      { id: 'tool_9', type: 'function', function: { name: 'lookup', arguments: '{"x":1}' } },
    ]);
  });

  it('keeps an answer beside a hosted tool call that streamed its own input', () => {
    const body = event('content_block_start', { index: 0, content_block: { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: {} } })
      + event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{"query":"x"}' } })
      + event('content_block_delta', { index: 1, delta: { type: 'text_delta', text: 'answer' } })
      + event('message_delta', { delta: { stop_reason: 'end_turn' } }) + event('message_stop', {});
    expect(translate(messages, chat, body).json().choices[0].message.content).toBe('answer');
  });

  it('never reads usage counts from a __proto__ field of a usage report', () => {
    const usage: unknown = JSON.parse('{"__proto__":{"input_tokens":999},"output_tokens":5}');
    const body = event('content_block_delta', { delta: { type: 'text_delta', text: 'answer' } })
      + event('message_delta', { delta: { stop_reason: 'end_turn' }, usage }) + event('message_stop', {});
    expect(translate(messages, chat, body).json().usage).toMatchObject({ prompt_tokens: 0, completion_tokens: 5 });
  });

  it('keeps what a Responses part says beside its text, and the arguments of calls that are no function call', () => {
    const annotations = [{ type: 'url_citation', url: 'https://example.com' }];
    const mcpCall = { type: 'mcp_call', id: 'mcp_1', name: 'search', arguments: '{"q":1}', output: 'found' };
    const body = event('response.output_item.done', { output_index: 0, item: mcpCall })
      + event('response.output_text.delta', { output_index: 1, delta: 'ans' })
      + event('response.content_part.done', { output_index: 1, part: { type: 'output_text', text: 'answer', annotations } })
      + event('response.completed', { response: { status: 'completed', output: null } });
    expect(bufferedSseAnswer(responses, body)?.output).toEqual([
      mcpCall,
      { type: 'message', content: [{ type: 'output_text', text: 'answer', annotations }] },
    ]);
  });

  it('keeps an explicit Responses HTTP 502 whatever its error says, and maps only a failure inside an HTTP 200', () => {
    for (const code of ['context_length_exceeded', 'rate_limit_exceeded', 'server_error']) {
      for (const error of [{ type: code, message: 'failed' }, { type: 'api_error', code, message: 'failed' }]) {
        for (const to of [chat, messages] as const) {
          expect(translate(responses, to, { error }, false, 502).status).toBe(502);
        }
      }
    }
    for (const [code, status] of [['context_length_exceeded', 400], ['rate_limit_exceeded', 429]] as const) {
      for (const to of [chat, messages] as const) {
        expect(translate(responses, to, { status: 'failed', error: { code, message: 'failed' } }).status).toBe(status);
      }
    }
    expect(translate(responses, chat, { error: 'context_length_exceeded' }, false, 502).status).toBe(502);
    expect(translate(responses, chat, { error: { code: 'context_length_exceeded' } }, false, 503).status).toBe(503);
    expect(translate(chat, responses, { error: { code: 'context_length_exceeded' } }, false, 502).status).toBe(502);
  });

  it('ends a Messages refusal as a Chat content_filter, keeping its text, in JSON and SSE', () => {
    const json = { content: [{ type: 'text', text: 'I cannot help.' }], stop_reason: 'refusal' };
    const sse = event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'I cannot help.' } })
      + event('message_delta', { delta: { stop_reason: 'refusal' } }) + event('message_stop', {});
    for (const body of [json, sse]) {
      expect(translate(messages, chat, body).json().choices[0]).toMatchObject({
        message: { content: 'I cannot help.' }, finish_reason: 'content_filter',
      });
      const chunks = streamed(translate(messages, chat, body, true).text);
      expect(chunks.map((chunk) => chunk.choices[0].delta.content ?? '').join('')).toBe('I cannot help.');
      expect(chunks.at(-1).choices[0].finish_reason).toBe('content_filter');
    }
  });

  it('falls back to the error type when error.code is empty', () => {
    expect(translate(responses, chat, { status: 'failed', error: { code: '', type: 'rate_limit_exceeded', message: 'slow' } }).status).toBe(429);
    expect(translate(responses, chat, { status: 'failed', error: { code: ' ', type: 'context_length_exceeded', message: 'long' } }).status).toBe(400);
  });

  it('never maps an upstream billing_error to 402, and maps overloaded to the standard 503', () => {
    const failure = (type: string) => ({ type: 'error', error: { type, message: 'upstream' } });
    for (const to of [chat, responses] as const) {
      for (const stream of [false, true]) {
        expect(translate(messages, to, failure('billing_error'), stream).status).toBe(502);
        expect(translate(messages, to, failure('overloaded_error'), stream).status).toBe(503);
      }
      // An Anthropic 529 relayed as the HTTP status is no status an OpenAI client knows.
      expect(translate(messages, to, failure('overloaded_error'), false, 529).status).toBe(503);
      for (const stream of [false, true]) {
        // A relayed HTTP 402 is the seller's upstream out of credit too; Antseed's own payment 402 stays.
        expect(translate(messages, to, failure('billing_error'), stream, 402).status).toBe(502);
        expect(translate(messages, to, { error: 'payment_required', message: 'pay' }, stream, 402).status).toBe(402);
      }
    }
  });

  it('under a cut, accepts only arguments that stop mid-object, never another JSON value or text', () => {
    const chatCalls = (...args: unknown[]) => ({ choices: [{ finish_reason: 'length', message: { tool_calls: args.map((value, index) => ({
      id: `call_${index + 1}`, type: 'function', function: { name: 'lookup', arguments: value },
    })) } }] });
    for (const args of ['[]', 'null', 'true', '123', '"text"', 'oops', null]) {
      expect(translate(chat, responses, chatCalls(args)).status).toBe(502);
      expect(translate(chat, responses, chatCalls(args, '{"x":')).status).toBe(502);
    }
    const cut = translate(chat, responses, chatCalls('{"a":1}', '{"x":'));
    expect(cut.status).toBe(200);
    expect(cut.json().output.map((item: { status: string }) => item.status)).toEqual(['completed', 'incomplete']);
    for (const input of [[], null, 'text', '[1]']) {
      const body = { stop_reason: 'max_tokens', content: [{ type: 'tool_use', id: 'tool_1', name: 'lookup', input }] };
      expect(translate(messages, responses, body).status).toBe(502);
    }
    // An item the upstream itself marked completed was not cut.
    const completedCall = { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [{ ...call('{"x":'), status: 'completed' }] };
    expect(translate(responses, chat, completedCall).status).toBe(502);
  });

  it('under a cut, accepts only a prefix of an object whose root never closed', () => {
    const cutChat = (args: string) => ({ choices: [{ finish_reason: 'length', message: { tool_calls: [{
      id: 'call_1', type: 'function', function: { name: 'lookup', arguments: args },
    }] } }] });
    const broken = ['{"a":1} trailing', '{"a":1}}', '{"a":1,}', '{a:1}', '{"a":[1,]}', '{"a":01}', '{"a":"\\q"}', '{"a":undefined}', '{"a":1.}',
      '{a:1', '{"a":01', '{"a":1,,', '{"a":"\\q', '{"a":"\n'];
    for (const args of broken) expect(translate(chat, responses, cutChat(args)).status, args).toBe(502);
    const prefixes = ['{', '{"a":', '{"a":"hel', '{"a":"hel\\', '{"a":"hel\\u12', '{"a":1e-', '{"a":tru', '{"a":[1,', '{"a":1'];
    for (const args of prefixes) expect(translate(chat, responses, cutChat(args)).status, args).toBe(200);
  });

  /** The names of the calls a Responses reply translated to Messages and Chat, JSON and SSE, offers to execute. */
  function executableCalls(body: unknown): string[][] {
    return [false, true].flatMap((stream) => {
      const toMessages = translate(responses, messages, body, stream);
      const blocks = stream
        ? streamed(toMessages.text).filter((data) => data.type === 'content_block_start').map((data) => data.content_block)
        : toMessages.json().content;
      const toChat = translate(responses, chat, body, stream);
      const calls = stream
        ? streamed(toChat.text).flatMap((data) => data.choices[0].delta.tool_calls ?? [])
        : toChat.json().choices[0].message.tool_calls ?? [];
      for (const result of [toMessages, toChat]) {
        expect(result.status).toBe(200);
        expect(result.text).not.toContain('"cut"');
      }
      return [
        blocks.filter((block: { type: string }) => block.type === 'tool_use').map((block: { name: string }) => block.name),
        calls.map((item: { function: { name: string } }) => item.function.name),
      ];
    });
  }

  it('never renders a call the upstream marked incomplete or in progress as an executable Messages or Chat call', () => {
    for (const status of ['incomplete', 'in_progress']) {
      for (const args of ['', '{"x":1}']) {
        const body = { status: 'completed', output: [
          { ...call('{"a":1}'), status: 'completed' },
          { type: 'function_call', name: 'cut', call_id: 'call_2', arguments: args, status },
        ] };
        expect(executableCalls(body)).toEqual(Array(4).fill(['lookup']));
      }
    }
  });

  it('leaves a streamed call out of a cut answer when only output_item.added announced it', () => {
    const body = [
      event('response.created', { response: { id: 'resp_1', status: 'in_progress' } }),
      event('response.output_item.done', { output_index: 0, item: { ...call('{"a":1}'), status: 'completed' } }),
      event('response.output_item.added', {
        output_index: 1, item: { type: 'function_call', name: 'cut', call_id: 'call_2', arguments: '', status: 'in_progress' },
      }),
      event('response.function_call_arguments.delta', { output_index: 1, delta: '{"x":1}' }),
      event('response.incomplete', { response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] } }),
    ].join('');
    expect(executableCalls(body)).toEqual(Array(4).fill(['lookup']));
  });

  it('keeps a call a completed stream announced but never closed with output_item.done', () => {
    const body = [
      event('response.output_item.added', { output_index: 0, item: { ...call(''), status: 'in_progress' } }),
      event('response.function_call_arguments.delta', { output_index: 0, delta: '{"x":1}' }),
      event('response.completed', { response: { status: 'completed', output: [] } }),
    ].join('');
    expect(executableCalls(body)).toEqual(Array(4).fill(['lookup']));
    expect(translate(responses, chat, body).json().choices[0].finish_reason).toBe('tool_calls');
  });

  it('rejects a call a completed stream left open without any arguments, but keeps a closed one or explicit {}', () => {
    const completed = event('response.completed', { response: { status: 'completed', output: [] } });
    const added = (item: object) => event('response.output_item.added', { output_index: 0, item: { ...call(''), status: 'in_progress', ...item } });
    for (const opened of [added({}), added({ arguments: undefined }), added({ arguments: ' ' })]) {
      expect(translate(responses, chat, opened + completed).status, opened).toBe(502);
      expect(translate(responses, messages, opened + completed).status, opened).toBe(502);
    }
    for (const finished of [
      added({}) + event('response.output_item.done', { output_index: 0, item: { ...call(''), status: 'completed' } }),
      added({}) + event('response.function_call_arguments.delta', { output_index: 0, delta: '{}' }),
    ]) {
      expect(translate(responses, chat, finished + completed).status, finished).toBe(200);
    }
  });

  it('leaves out of a cut answer a streamed call it never closed, whatever status it was added with', () => {
    const done = event('response.output_item.done', { output_index: 0, item: { ...call('{"a":1}'), status: 'completed' } });
    const cut = { type: 'function_call', name: 'cut', call_id: 'call_2', arguments: '' };
    const added = (item: object) => event('response.output_item.added', { output_index: 1, item: { ...cut, ...item } });
    const args = event('response.function_call_arguments.delta', { output_index: 1, delta: '{"x":1}' });
    const ended = (type: string, output: unknown[]) => event(type, {
      response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output },
    });
    const incomplete = ended('response.incomplete', []);
    const lookup = { ...call('{"a":1}'), status: 'completed' };
    for (const body of [
      done + added({}) + args + incomplete,
      done + added({ status: null }) + args + incomplete,
      done + added({}) + incomplete,
      done + args + incomplete,
      // A terminal item without a status ends no `in_progress` when the response itself is incomplete.
      done + added({ status: 'in_progress' }) + args + ended('response.completed', [lookup, { ...cut, arguments: '{"x":1}' }]),
      // A cut answer's terminal item without a definite status does not close a call the stream left open.
      done + added({}) + args + ended('response.incomplete', [lookup, { ...cut, arguments: '{"x":1}' }]),
      done + added({ status: 'in_progress' }) + args + ended('response.incomplete', [lookup, { ...cut, arguments: '{"x":1}', status: null }]),
    ]) {
      expect(executableCalls(body)).toEqual(Array(4).fill(['lookup']));
    }
    // A terminal output that holds only the unfinished call holds no call to execute.
    expect(executableCalls(done + added({}) + args + ended('response.incomplete', [{ ...cut, arguments: '{"x":1}' }]))).toEqual(Array(4).fill([]));
  });

  it('leaves out a call a cut answer ended before any arguments, which Responses marks incomplete', () => {
    const chatCut = { choices: [{ finish_reason: 'length', message: { tool_calls: [{
      id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '' },
    }] } }] };
    const start = event('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'tool_1', name: 'lookup', input: {} } });
    const maxTokens = event('message_delta', { delta: { stop_reason: 'max_tokens' } });
    for (const stream of [false, true]) {
      const toMessages = translate(chat, messages, chatCut, stream);
      expect(toMessages.status).toBe(200);
      expect(toMessages.text).not.toContain('tool_use');
      const toChat = translate(messages, chat, start + maxTokens, stream);
      expect(toChat.status).toBe(200);
      expect(toChat.text).not.toContain('tool_calls');
    }
    expect(translate(chat, responses, chatCut).json().output[0]).toMatchObject({ status: 'incomplete', arguments: '' });
    expect(translate(messages, responses, start + maxTokens).json().output[0]).toMatchObject({ status: 'incomplete', arguments: '' });
    // A block the upstream closed before the cut is a whole call with no arguments.
    const closed = start + event('content_block_stop', { index: 0 }) + maxTokens;
    expect(translate(messages, chat, closed).json().choices[0].message.tool_calls).toMatchObject([
      { type: 'function', function: { name: 'lookup', arguments: '{}' } },
    ]);
    expect(translate(messages, responses, closed).json().output[0]).toMatchObject({ name: 'lookup', arguments: '{}' });
  });

  it('treats a Messages refusal as a cut for the call it was still writing', () => {
    const start = event('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'tool_1', name: 'lookup', input: {} } });
    const partial = event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{"x":' } });
    const refusal = event('message_delta', { delta: { stop_reason: 'refusal' } });
    for (const [body, args] of [[start + refusal, ''], [start + partial + refusal, '{"x":']]) {
      for (const stream of [false, true]) {
        const toChat = translate(messages, chat, body, stream);
        expect(toChat.status).toBe(200);
        // A block the refusal left open is no finished call, with or without arguments.
        expect(toChat.text).not.toContain('tool_calls');
        expect(translate(messages, responses, body, stream).status).toBe(200);
      }
      expect(translate(messages, responses, body).json().output[0]).toMatchObject({ status: 'incomplete', arguments: args });
    }
  });

  it('reports a buffered stream that ends unfinished as a 502 error, while a completed event after queued succeeds', () => {
    const created = (status: string, id?: string) => event('response.created', { response: { id, status } });
    const queued = (id?: string) => event('response.queued', { response: { id, status: 'queued' } });
    const completed = event('response.completed', {
      response: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'done' }] }] },
    });
    const inProgress = event('response.in_progress', { response: { id: 'resp_1', status: 'in_progress' } });
    for (const stream of [false, true]) {
      const foreground = created('in_progress', 'resp_1') + event('response.output_text.delta', { output_index: 0, delta: 'par' });
      for (const body of [
        queued('resp_1'),
        created('queued', 'resp_1'),
        `${queued('resp_1')}data: [DONE]\n\n`,
        queued('resp_1') + inProgress,
        queued(),
        foreground,
      ]) {
        expect(translate(responses, chat, body, stream).status).toBe(502);
      }
      // A terminal event after the job was queued still decides the outcome.
      const answered = translate(responses, chat, queued('resp_1') + completed, stream);
      expect(answered.status).toBe(200);
      expect(answered.text).toContain('done');
    }
  });

  it('matches a streamed item to its terminal snapshot by item_id when the output is sparse', () => {
    const completed = (item: object) => event('response.completed', { response: { status: 'completed', output: [item] } });
    const text = event('response.output_text.delta', { output_index: 1, item_id: 'msg_1', delta: 'ok' })
      + completed({ type: 'message', id: 'msg_1', content: [{ type: 'output_text', text: 'ok' }] });
    expect(translate(responses, chat, text).json().choices[0].message.content).toBe('ok');
    const args = event('response.function_call_arguments.delta', { output_index: 1, item_id: 'fc_1', delta: '{"a":1}' })
      + completed({ ...call('{"a":1}'), id: 'fc_1' });
    expect(translate(responses, messages, args).json().content).toEqual([
      { type: 'tool_use', id: 'call_1', name: 'lookup', input: { a: 1 } },
    ]);
  });

  it('rejects streamed Chat arguments that are no string, and keeps empty or absent ones', () => {
    const chunk = (fn: object, finish_reason: string | null = null) => `data: ${JSON.stringify({ choices: [{
      delta: { tool_calls: [{ index: 0, id: 'call_1', function: fn }] }, finish_reason,
    }] })}\n\n`;
    for (const args of [null, [], 123, true, {}]) {
      expect(translate(chat, messages, chunk({ name: 'lookup', arguments: args }, 'tool_calls')).status).toBe(502);
      expect(translate(chat, messages, chunk({ name: 'lookup', arguments: '{}' }) + chunk({ arguments: args }, 'tool_calls')).status).toBe(502);
    }
    for (const fn of [{ name: 'lookup', arguments: '' }, { name: 'lookup' }]) {
      const result = translate(chat, messages, chunk(fn) + chunk({}, 'tool_calls'));
      expect(result.json().content).toEqual([{ type: 'tool_use', id: 'call_1', name: 'lookup', input: {} }]);
    }
  });

  it('rejects Responses arguments no event ever declared a function for', () => {
    const done = event('response.function_call_arguments.done', { output_index: 0, arguments: '{}' });
    const completed = event('response.completed', { response: { status: 'completed', output: [] } });
    for (const to of [chat, messages] as const) {
      const result = translate(responses, to, done + completed);
      expect(result.status).toBe(502);
      expect(result.json().error.message).toMatch(/without declaring a tool call/);
    }
    const declared = event('response.output_item.done', { output_index: 0, item: call('{}') });
    expect(executableCalls(done + declared + completed)).toEqual(Array(4).fill(['lookup']));
  });

  it('keeps the text beside an unnamed call a completed buffered stream still reports in progress, as in JSON', () => {
    const unnamed = { type: 'function_call', call_id: 'call_2', arguments: '', status: 'in_progress' };
    const response = { status: 'completed', output: [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'kept' }] }, unnamed,
    ] };
    for (const body of [response, event('response.completed', { response })]) {
      const toChat = translate(responses, chat, body);
      expect(toChat.status).toBe(200);
      expect(toChat.json().choices[0].message.content).toBe('kept');
      expect(toChat.text).not.toContain('tool_calls');
      const toMessages = translate(responses, messages, body);
      expect(toMessages.status).toBe(200);
      expect(toMessages.json().content).toEqual([{ type: 'text', text: 'kept' }]);
    }
    // An earlier `in_progress` a completed answer ended excuses no missing name.
    const stale = event('response.output_item.added', { output_index: 0, item: unnamed })
      + event('response.completed', { response: { status: 'completed', output: [] } });
    expect(translate(responses, chat, stale).status).toBe(502);
  });

  it('keeps the code and message a flat response.failed carries beside its type', () => {
    const failed = event('response.failed', { code: 'context_length_exceeded', message: 'too long', param: 'input' });
    const result = translate(responses, chat, failed);
    expect(result.status).toBe(400);
    expect(result.json().error).toEqual({ type: 'api_error', code: 'context_length_exceeded', message: 'too long', param: 'input' });
  });

  it('never streams the input of a hosted Messages tool, or of no declared tool, as a Chat tool call', () => {
    const live = (body: string) => {
      const adapter = createStreamingAdapter({ from: messages, to: chat });
      if (!adapter) throw new Error('no stream translation');
      const chunks = adapter.adaptChunk({ requestId: 'r', data: new TextEncoder().encode(body), done: true });
      return { text: chunks.map(({ data }) => new TextDecoder().decode(data)).join(''), outcome: adapter.outcome?.() };
    };
    const input = event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{"query":"x"}' } });
    const rest = event('content_block_stop', { index: 0 })
      + event('content_block_start', { index: 1, content_block: { type: 'text', text: '' } })
      + event('content_block_delta', { index: 1, delta: { type: 'text_delta', text: 'answer' } })
      + event('message_delta', { delta: { stop_reason: 'end_turn' } }) + event('message_stop', {});
    for (const type of ['server_tool_use', 'mcp_tool_use']) {
      const start = event('content_block_start', { index: 0, content_block: { type, id: 'srv_1', name: 'web_search', input: {} } });
      const { text, outcome } = live(start + input + rest);
      expect(text).not.toContain('tool_calls');
      expect(streamed(text).map((data) => data.choices[0].delta.content ?? '').join('')).toBe('answer');
      expect(streamed(text).at(-1).choices[0].finish_reason).toBe('stop');
      expect(outcome).toBe('completed');
    }
    const undeclared = live(input + rest);
    expect(undeclared.text).not.toContain('tool_calls');
    expect(undeclared.outcome).toBe('error');
  });

  it('streams a translated JSON answer with the same cached usage as the JSON answer', () => {
    const chatBody = {
      choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 40 } },
    };
    const messagesEvents = streamed(translate(chat, messages, chatBody, true).text);
    expect(messagesEvents[0].message.usage).toEqual({ input_tokens: 60, output_tokens: 0, cache_read_input_tokens: 40 });
    const messagesUsage = translate(chat, messages, chatBody).json().usage;
    expect(messagesUsage).toEqual({ input_tokens: 60, output_tokens: 5, cache_read_input_tokens: 40 });
    expect(messagesEvents.find((data) => data.type === 'message_delta').usage).toEqual(messagesUsage);

    const messagesBody = {
      content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn',
      usage: { input_tokens: 10, cache_read_input_tokens: 30, cache_creation_input_tokens: 5, output_tokens: 2 },
    };
    const chatEvents = streamed(translate(messages, chat, messagesBody, true).text);
    const chatUsage = translate(messages, chat, messagesBody).json().usage;
    expect(chatUsage).toMatchObject({ prompt_tokens: 45, prompt_tokens_details: { cached_tokens: 30 } });
    expect(chatEvents.at(-1).usage).toEqual(chatUsage);
    const responsesEvents = streamed(translate(messages, responses, messagesBody, true).text);
    const responsesUsage = translate(messages, responses, messagesBody).json().usage;
    expect(responsesUsage).toMatchObject({ input_tokens: 45, input_tokens_details: { cached_tokens: 30 } });
    expect(responsesEvents.at(-1).response.usage).toEqual(responsesUsage);
  });

  it('reads empty tool arguments as a call with no arguments, in history and in answers', () => {
    const history = (args: string) => {
      const body = { model: 'm', messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: args } }] },
        { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
      ] };
      const result = transformRequest({
        requestId: 'r', method: 'POST', path: '/v1/chat/completions', headers: {}, body: new TextEncoder().encode(JSON.stringify(body)),
      }, { from: chat, to: messages });
      if (!result) throw new Error('no request translation');
      const translated = JSON.parse(new TextDecoder().decode(result.request.body));
      const blocks = translated.messages.flatMap((message: { content: unknown }) => Array.isArray(message.content) ? message.content : []);
      return blocks.find((block: { type: string }) => block.type === 'tool_use').input;
    };
    expect(history('')).toEqual({});
    expect(history('  ')).toEqual({});
    expect(history('oops')).toEqual({ raw: 'oops' });
    for (const args of ['', ' ']) {
      const answer = { choices: [{ message: { tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: args } }] }, finish_reason: 'tool_calls' }] };
      expect(translate(chat, messages, answer).json().content).toEqual([{ type: 'tool_use', id: 'call_1', name: 'lookup', input: {} }]);
      expect(translate(chat, responses, answer).status).toBe(200);
    }
  });

  it('drops what an earlier response streamed once events for another response arrive', () => {
    const body = event('response.created', { response: { id: 'resp_a' } })
      + event('response.output_text.delta', { output_index: 0, content_index: 0, delta: 'from a' })
      + event('response.completed', { response: { id: 'resp_b', status: 'completed', output: [
        { type: 'message', content: [{ type: 'output_text', text: 'from b' }] },
      ] } });
    const result = translate(responses, chat, body);
    expect(result.status).toBe(200);
    expect(result.json().id).toBe('resp_b');
    expect(result.json().choices[0].message.content).toBe('from b');
  });

  it('ends a stream at its completed event even when that response still says queued or in_progress', () => {
    const message = { type: 'message', content: [{ type: 'output_text', text: 'done' }] };
    const queued = event('response.queued', { response: { id: 'resp_1', status: 'queued' } });
    for (const status of ['queued', 'in_progress']) {
      const result = translate(responses, chat, queued + event('response.completed', { response: { id: 'resp_1', status, output: [message] } }));
      expect(result.status).toBe(200);
      expect(result.json().choices[0].message.content).toBe('done');
    }
  });

  it('reads a flat terminal event that carries its output, or only its text, beside its type', () => {
    for (const type of ['response.completed', 'response.incomplete']) {
      const flat = translate(responses, chat, event(type, { output_text: 'flat text' }));
      expect(flat.status).toBe(200);
      expect(flat.json().choices[0].message.content).toBe('flat text');
      const output = [{ type: 'message', content: [{ type: 'output_text', text: 'from output' }] }];
      expect(translate(responses, chat, event(type, { output, output_text: 'from output' })).json().choices[0].message.content).toBe('from output');
    }
    // An empty output, or one with only reasoning, still leaves the text to `output_text`.
    for (const output of [[], [{ type: 'reasoning', summary: [] }]]) {
      const result = translate(responses, chat, event('response.completed', { response: { status: 'completed', output, output_text: 'hi' } }));
      expect(result.status).toBe(200);
      expect(result.noAnswer).toBe(false);
      expect(result.json().choices[0].message.content).toBe('hi');
    }
    // Text the deltas already streamed is never repeated.
    const streamedText = event('response.output_text.delta', { output_index: 0, content_index: 0, delta: 'hi' })
      + event('response.completed', { response: { status: 'completed', output: [], output_text: 'hi' } });
    expect(translate(responses, chat, streamedText).json().choices[0].message.content).toBe('hi');
  });

  it('never offers a Messages tool block a cut answer left open as a finished call, keeping the closed ones', () => {
    const start = (index: number, id: string, name: string) => event('content_block_start', { index, content_block: { type: 'tool_use', id, name, input: {} } });
    const input = (index: number, partial_json: string) => event('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json } });
    const stop = (index: number) => event('content_block_stop', { index });
    const text = event('content_block_delta', { index: 2, delta: { type: 'text_delta', text: 'after' } });
    for (const stop_reason of ['max_tokens', 'model_context_window_exceeded', 'refusal']) {
      const ended = event('message_delta', { delta: { stop_reason } });
      const body = start(0, 'tool_1', 'lookup') + input(0, '{"a":1}') + stop(0) + start(1, 'tool_2', 'write') + input(1, '{"x":1}') + text + ended;
      for (const stream of [false, true]) {
        const toChat = translate(messages, chat, body, stream);
        expect(toChat.status).toBe(200);
        const calls = stream
          ? streamed(toChat.text).flatMap((data) => data.choices[0].delta.tool_calls ?? [])
          : toChat.json().choices[0].message.tool_calls;
        expect(calls.map((item: { function: { name: string } }) => item.function.name)).toEqual(['lookup']);
        const toResponses = translate(messages, responses, body, stream);
        expect(toResponses.status).toBe(200);
        const output = stream ? streamed(toResponses.text).at(-1).response.output : toResponses.json().output;
        expect(output.filter((item: { type: string }) => item.type === 'function_call')
          .map((item: { name: string; status: string }) => [item.name, item.status])).toEqual([['lookup', 'completed'], ['write', 'incomplete']]);
      }
    }
    // A cut call may close its block with partial input: still a cut answer, never a broken one.
    const closedPartial = start(0, 'tool_1', 'lookup') + input(0, '{"a":') + stop(0) + event('message_delta', { delta: { stop_reason: 'max_tokens' } });
    expect(translate(messages, chat, closedPartial).status).toBe(200);
    expect(translate(messages, responses, closedPartial).json().output[0]).toMatchObject({ status: 'incomplete', arguments: '{"a":' });
    // A call closed whole stays finished even when it is the last block of a cut answer.
    for (const stop_reason of ['max_tokens', 'model_context_window_exceeded', 'refusal']) {
      const body = start(0, 'tool_1', 'lookup') + input(0, '{"a":1}') + start(1, 'tool_2', 'write') + input(1, '{}') + stop(1)
        + event('message_delta', { delta: { stop_reason } });
      const toChat = translate(messages, chat, body);
      expect(toChat.status).toBe(200);
      expect(toChat.json().choices[0].message.tool_calls.map((item: { function: { name: string } }) => item.function.name)).toEqual(['write']);
      const toResponses = translate(messages, responses, body);
      expect(toResponses.status).toBe(200);
      expect(toResponses.json().output.map((item: { name: string; status: string }) => [item.name, item.status]))
        .toEqual([['lookup', 'incomplete'], ['write', 'completed']]);
    }
  });

  it('keeps the text beside an unfinished Responses call that omits its arguments', () => {
    const body = { status: 'completed', output: [
      { type: 'message', content: [{ type: 'output_text', text: 'kept' }] },
      { type: 'function_call', name: 'lookup', call_id: 'call_2', status: 'in_progress' },
    ] };
    const toChat = translate(responses, chat, body);
    expect(toChat.status).toBe(200);
    expect(toChat.json().choices[0].message).toMatchObject({ content: 'kept' });
    expect(toChat.text).not.toContain('tool_calls');
    expect(translate(responses, messages, body).json().content).toEqual([{ type: 'text', text: 'kept' }]);
  });

  it('rejects a finished tool call without a name from every source, but not arguments sent before the name', () => {
    for (const name of [undefined, '', '  ']) {
      const named = name === undefined ? {} : { name };
      const fn = { ...named, arguments: '{"x":1}' };
      const sources: Array<[ServiceApiProtocol, unknown]> = [
        [chat, { choices: [{ message: { tool_calls: [{ id: 'call_1', type: 'function', function: fn }] }, finish_reason: 'tool_calls' }] }],
        [chat, `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: fn }] }, finish_reason: 'tool_calls' }] })}\n\n`],
        [responses, { status: 'completed', output: [{ type: 'function_call', call_id: 'call_1', arguments: '{"x":1}', ...named }] }],
        [messages, { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tool_1', input: { x: 1 }, ...named }] }],
      ];
      for (const [from, body] of sources) {
        for (const to of [chat, responses, messages].filter((protocol) => protocol !== from)) {
          expect(translate(from, to, body).status, `${from} to ${to}, name ${JSON.stringify(name)}`).toBe(502);
        }
      }
    }
    const chunk = (fn: object, finish_reason: string | null = null) => `data: ${JSON.stringify({ choices: [{
      delta: { tool_calls: [{ index: 0, id: 'call_1', function: fn }] }, finish_reason,
    }] })}\n\n`;
    const late = chunk({ arguments: '{"x":' }) + chunk({ name: 'lookup', arguments: '1}' }, 'tool_calls');
    expect(translate(chat, messages, late).json().content).toEqual([{ type: 'tool_use', id: 'call_1', name: 'lookup', input: { x: 1 } }]);
  });

  it('skips empty heartbeat data, but never an empty error or terminal event', () => {
    const completed = event('response.completed', { response: { status: 'completed', output: [
      { type: 'message', content: [{ type: 'output_text', text: 'done' }] },
    ] } });
    const chatText = 'data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\n';
    for (const heartbeat of ['data:\n\n', 'data:   \n\n']) {
      expect(translate(responses, chat, heartbeat + completed).json().choices[0].message.content).toBe('done');
      expect(translate(chat, messages, heartbeat + chatText).json().content).toEqual([{ type: 'text', text: 'done' }]);
    }
    expect(translate(responses, chat, `event: error\ndata:\n\n${completed}`).status).toBe(502);
    expect(translate(responses, chat, 'event: response.completed\ndata:\n\n').status).toBe(502);
    const unended = 'data: {"choices":[{"delta":{"content":"done"}}]}\n\n';
    expect(translate(chat, messages, `${unended}data: [DONE] \n\n`).json().content).toEqual([{ type: 'text', text: 'done' }]);
  });

  it('keeps Chat usage that a buffered stream sends after its finish reason', () => {
    const chunk = (body: object) => `data: ${JSON.stringify(body)}\n\n`;
    const body = chunk({ choices: [{ delta: { content: 'hi' } }] })
      + chunk({ choices: [{ delta: {}, finish_reason: 'stop' }] })
      + chunk({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 40 } } })
      + 'data: [DONE]\n\n';
    expect(translate(chat, messages, body).json()).toMatchObject({
      content: [{ type: 'text', text: 'hi' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 60, cache_read_input_tokens: 40, output_tokens: 5 },
    });
    expect(translate(chat, responses, body).json().usage).toMatchObject({
      input_tokens: 100, input_tokens_details: { cached_tokens: 40 }, output_tokens: 5,
    });
  });

  it('reads buffered SSE only for the protocols it knows', () => {
    expect(bufferedSseAnswer('openai-images', 'data: {"type":"response.completed","output":[]}\n\n')).toBeNull();
  });

  it('never offers Chat a Messages call a cut answer closed with partial input, keeping a whole one after it', () => {
    const start = (index: number, id: string, name: string) => event('content_block_start', { index, content_block: { type: 'tool_use', id, name, input: {} } });
    const input = (index: number, partial_json: string) => event('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json } });
    const stop = (index: number) => event('content_block_stop', { index });
    const partial = start(0, 'tool_1', 'cut') + input(0, '{"a":') + stop(0);
    const whole = start(1, 'tool_2', 'lookup') + input(1, '{"x":1}') + stop(1);
    for (const [stop_reason, finish] of [['max_tokens', 'length'], ['model_context_window_exceeded', 'length'], ['refusal', 'content_filter']]) {
      const ended = event('message_delta', { delta: { stop_reason } });
      for (const [body, names] of [[partial + ended, []], [partial + whole + ended, ['lookup']]] as const) {
        const json = translate(messages, chat, body);
        expect(json.status).toBe(200);
        expect(json.json().choices[0].finish_reason).toBe(finish);
        expect((json.json().choices[0].message.tool_calls ?? []).map((item: { function: { name: string } }) => item.function.name)).toEqual(names);
        const sse = translate(messages, chat, body, true);
        expect(sse.status).toBe(200);
        const chunks = streamed(sse.text);
        expect(chunks.flatMap((data) => data.choices[0].delta.tool_calls ?? [])
          .map((item: { index: number; function: { name: string } }) => [item.index, item.function.name]))
          .toEqual(names.map((name, index) => [index, name]));
        expect(chunks.at(-1).choices[0].finish_reason).toBe(finish);
      }
    }
  });

  it('leaves out every streamed call a non-empty completed output omits, and keeps one closed whole only when the output is empty', () => {
    const message = { type: 'message', content: [{ type: 'output_text', text: 'done' }] };
    const completed = (output: unknown[]) => event('response.completed', { response: { status: 'completed', output } });
    const added = (item: object) => event('response.output_item.added', { output_index: 0, item: { ...call(''), ...item } });
    const args = (delta: string) => event('response.function_call_arguments.delta', { output_index: 0, delta });
    const argsDone = event('response.function_call_arguments.done', { output_index: 0, arguments: '{"x":1}' });
    const closed = (item: object) => event('response.output_item.done', { output_index: 0, item: { ...call(undefined), ...item } });
    for (const stream of [
      // Open calls: whatever status they were added with, and even with all their arguments.
      added({ status: 'in_progress' }) + args('{"x":1}'),
      added({}) + args('{"x":1}'),
      added({ status: 'in_progress' }) + args('{"x":1}') + argsDone,
      args('{"x":1}') + argsDone,
      // Closed calls whose arguments were cut.
      added({}) + args('{"x":') + closed({}),
      added({}) + args('{"x":') + closed({ arguments: '' }),
      // A call closed whole: the terminal output says which calls the answer holds.
      added({}) + args('{"x":1}') + closed({}),
    ]) {
      const body = stream + completed([message]);
      for (const to of [chat, messages]) {
        const result = translate(responses, to, body);
        expect(result.status).toBe(200);
        expect(result.text).not.toContain('lookup');
      }
      expect(translate(responses, chat, body).json().choices[0]).toMatchObject({ message: { content: 'done' }, finish_reason: 'stop' });
      const answer = bufferedSseAnswer(responses, body);
      expect(answer?.output).toEqual([message]);
    }
    // An empty terminal output says nothing of the calls: the cut arguments stay, and are rejected.
    const cutClosed = added({}) + args('{"x":') + closed({});
    expect(translate(responses, chat, cutClosed + completed([])).status).toBe(502);
    // A call the stream closed whole is the answer when the terminal output is empty.
    const whole = added({}) + args('{"x":1}') + closed({}) + completed([]);
    expect(translate(responses, chat, whole).json().choices[0].message).toMatchObject({
      tool_calls: [{ function: { name: 'lookup', arguments: '{"x":1}' } }],
    });
  });

  it('leaves out a closed function or custom tool call a terminal [message] omits, but keeps one beside flat text', () => {
    const message = { type: 'message', content: [{ type: 'output_text', text: 'done' }] };
    const completed = (response: object) => event('response.completed', { response: { status: 'completed', ...response } });
    const fc = { ...call('{"x":1}'), id: 'fc_1', status: 'completed' };
    const patch = { type: 'custom_tool_call', id: 'ctc_1', call_id: 'call_2', name: 'apply_patch', input: '*** Begin Patch', status: 'completed' };
    for (const item of [fc, patch]) {
      const closed = event('response.output_item.done', { output_index: 0, item });
      expect(bufferedSseAnswer(responses, closed + completed({ output: [message] }))?.output).toEqual([message]);
      for (const to of [chat, messages] as const) {
        const result = translate(responses, to, closed + completed({ output: [message] }));
        expect(result.status).toBe(200);
        expect(result.text).not.toContain(item.name);
      }
      // Flat text says nothing of the calls: one the stream closed stays.
      expect(bufferedSseAnswer(responses, closed + completed({ output: [], output_text: 'done' }))?.output).toEqual([item, message]);
    }
  });

  it('takes corrected text from a terminal output or item snapshot over the streamed text', () => {
    const delta = event('response.output_text.delta', { output_index: 0, delta: 'Meet on Monday' });
    const message = (text: string) => ({ type: 'message', content: [{ type: 'output_text', text }] });
    const ended = (type: string, output: unknown[]) => event(type, {
      response: type === 'response.incomplete'
        ? { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output }
        : { status: 'completed', output },
    });
    for (const type of ['response.completed', 'response.incomplete']) {
      for (const text of ['Meet on Tuesday', 'Meet']) {
        for (const body of [
          delta + ended(type, [message(text)]),
          delta + event('response.output_item.done', { output_index: 0, item: message(text) }) + ended(type, []),
        ]) {
          expect(translate(responses, chat, body).json().choices[0].message.content, `${type} ${text}`).toBe(text);
          expect(bufferedSseAnswer(responses, body)?.output).toEqual([message(text)]);
        }
      }
      // Empty-shell output_item.done keeps streamed deltas.
      for (const shell of [{ type: 'message', content: [] }, message('')]) {
        const body = delta + event('response.output_item.done', { output_index: 0, item: shell }) + ended(type, []);
        expect(translate(responses, chat, body).json().choices[0].message.content).toBe('Meet on Monday');
        expect(bufferedSseAnswer(responses, body)?.output).toEqual([message('Meet on Monday')]);
      }
    }
    const refusal = event('response.refusal.delta', { output_index: 0, delta: 'No.' })
      + ended('response.completed', [{ type: 'message', content: [{ type: 'refusal', refusal: 'I cannot help.' }] }]);
    expect(translate(responses, chat, refusal).json().choices[0].message.content).toBe('I cannot help.');
  });

  it('matches streamed text without an item_id to the terminal message that repeats it, wherever it streamed', () => {
    const body = event('response.output_text.delta', { output_index: 1, delta: 'ok' })
      + event('response.completed', { response: { status: 'completed', output: [
        { type: 'message', content: [{ type: 'output_text', text: 'ok' }] },
      ] } });
    expect(translate(responses, chat, body).json().choices[0].message.content).toBe('ok');
    expect(bufferedSseAnswer(responses, body)?.output).toEqual([{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }]);
  });

  it('ignores a leading colonless id or unknown field before a valid stream, with LF and CRLF', () => {
    const completed = event('response.completed', { response: { status: 'completed', output: [
      { type: 'message', content: [{ type: 'output_text', text: 'done' }] },
    ] } });
    const chatText = 'data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\n';
    for (const field of ['id\n', 'vendor-extension: ignored\n', 'id\n\n', 'vendor-extension: ignored\n\n']) {
      for (const crlf of [false, true]) {
        const lines = (text: string) => (crlf ? text.replaceAll('\n', '\r\n') : text);
        expect(translate(responses, chat, lines(field + completed)).json().choices[0].message.content).toBe('done');
        expect(translate(chat, messages, lines(field + chatText)).json().content).toEqual([{ type: 'text', text: 'done' }]);
      }
    }
  });

  it('skips a keepalive named as no event of the protocol, but never broken data of an event it knows', () => {
    const ping = 'event: ping\ndata: keepalive\n\n';
    const delta = (text: string) => event('response.output_text.delta', { output_index: 0, delta: text });
    const completed = event('response.completed', { response: { status: 'completed', output: [] } });
    for (const body of [ping + delta('do') + delta('ne') + completed, delta('do') + ping + delta('ne') + ping + completed]) {
      const result = translate(responses, chat, body);
      expect(result.status).toBe(200);
      expect(result.json().choices[0].message.content).toBe('done');
    }
    const chatText = 'data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\n';
    expect(translate(chat, messages, ping + chatText).json().content).toEqual([{ type: 'text', text: 'done' }]);
    const messagesText = event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'done' } }) + event('message_stop', {});
    expect(translate(messages, chat, ping + messagesText).json().choices[0].message.content).toBe('done');
    for (const broken of [
      'data: broken\n\n',
      'event: message\ndata: broken\n\n',
      'event: response.output_text.delta\ndata: broken\n\n',
      'event: response.completed\ndata: broken\n\n',
    ]) {
      expect(translate(responses, chat, delta('do') + broken + delta('ne') + completed).status, broken).toBe(502);
    }
    for (const broken of ['event: content_block_delta\ndata: broken\n\n', 'event: message_start\ndata: broken\n\n']) {
      expect(translate(messages, chat, broken + messagesText).status, broken).toBe(502);
    }
  });

  describe('matching a sparse terminal output to the streamed items', () => {
    const text = (value: string) => ({ type: 'message', content: [{ type: 'output_text', text: value }] });
    const completed = (output: unknown[]) => event('response.completed', { response: { status: 'completed', output } });
    const delta = (output_index: number, value: string, item_id?: string) => event('response.output_text.delta', { output_index, delta: value, ...(item_id ? { item_id } : {}) });
    const named = (name: string, args: string) => ({ type: 'function_call', name, call_id: `call_${name}`, arguments: args });
    const inputs = (body: string) => translate(responses, messages, body).json().content
      .map((block: { name: string; input: unknown }) => [block.name, block.input]);

    it('gives streamed arguments to the call at their own position, never the first call of their kind', () => {
      const args = event('response.function_call_arguments.delta', { output_index: 1, delta: '{"n":1}' });
      expect(inputs(args + completed([named('first', ''), named('second', '')]))).toEqual([['first', {}], ['second', { n: 1 }]]);
      const own = translate(responses, messages, args + completed([named('first', '{"a":2}'), named('second', '')]));
      expect(own.status).toBe(200);
      expect(inputs(args + completed([named('first', '{"a":2}'), named('second', '')]))).toEqual([['first', { a: 2 }], ['second', { n: 1 }]]);
    });

    it('keeps each streamed message once, matching by position, by text, or by a renamed item at the same place', () => {
      const output = (body: string) => bufferedSseAnswer(responses, body)?.output;
      // The empty shell at position 1 repeats the streamed message there; the first one is new.
      expect(output(delta(1, 'second') + completed([text('first'), { type: 'message', content: [] }]))).toEqual([text('first'), text('second')]);
      // Of two streamed messages, the terminal one repeats the one with its text; the message it omits goes with it.
      expect(output(delta(1, 'first') + delta(2, 'second') + completed([text('second')]))).toEqual([text('second')]);
      // A terminal message renamed at the same position is the same message, and its text stands.
      const renamed = delta(0, 'Monday', 'msg_a') + completed([{ id: 'msg_b', ...text('Tuesday') }]);
      expect(output(renamed)).toEqual([{ id: 'msg_b', ...text('Tuesday') }]);
      expect(translate(responses, chat, renamed).json().choices[0].message.content).toBe('Tuesday');
      expect(output(delta(1, 'ok') + completed([text('ok')]))).toEqual([text('ok')]);
    });
  });

  it('replaces a streamed text part with a terminal refusal, and plain streamed text with the flat output_text', () => {
    const part = event('response.content_part.done', { output_index: 0, content_index: 0, part: { type: 'output_text', text: 'draft', annotations: [] } });
    const refusal = event('response.completed', { response: { status: 'completed', output: [
      { type: 'message', content: [{ type: 'refusal', refusal: 'sorry' }] },
    ] } });
    expect(translate(responses, chat, part + refusal).json().choices[0].message.content).toBe('sorry');
    expect(bufferedSseAnswer(responses, part + refusal)?.output).toEqual([{ type: 'message', content: [{ type: 'refusal', refusal: 'sorry' }] }]);
    const flat = event('response.output_text.delta', { output_index: 0, delta: 'Mon' })
      + event('response.completed', { response: { status: 'completed', output: [], output_text: 'Tue' } });
    expect(translate(responses, chat, flat).json().choices[0].message.content).toBe('Tue');
    // Text of several parts, or a refusal, is more than the flat text says, so it stays.
    const parts = event('response.output_text.delta', { output_index: 0, content_index: 0, delta: 'one' })
      + event('response.refusal.delta', { output_index: 0, content_index: 1, delta: 'two' })
      + event('response.completed', { response: { status: 'completed', output: [], output_text: 'one' } });
    expect(translate(responses, chat, parts).json().choices[0].message.content).toBe('one\ntwo');
  });

  it('never repeats streamed text that a terminal aggregate or a one-part message already holds', () => {
    const text = (value: string) => ({ type: 'message', content: [{ type: 'output_text', text: value }] });
    const delta = (output_index: number, value: string, content_index = 0) => event('response.output_text.delta', { output_index, content_index, delta: value });
    const shell = (output_index: number) => event('response.output_item.added', { output_index, item: { type: 'message', content: [] } });
    const completed = (response: object) => event('response.completed', { response: { status: 'completed', ...response } });
    const flat = completed({ output: [], output_text: 'First. Second.' });
    // Two streamed messages keep their boundaries: the aggregate is both of them.
    const two = delta(0, 'First. ') + delta(1, 'Second.') + flat;
    expect(bufferedSseAnswer(responses, two)?.output).toEqual([text('First. '), text('Second.')]);
    expect(translate(responses, chat, two).json().choices[0].message.content.match(/Second\./g)).toHaveLength(1);
    // An empty shell beside a text message, in either order, takes no copy of the text.
    for (const body of [shell(0) + delta(1, 'Hello') + completed({ output: [], output_text: 'Hello' }), delta(0, 'Hello') + shell(1) + completed({ output: [], output_text: 'Hello' })]) {
      expect(translate(responses, chat, body).json().choices[0].message.content).toBe('Hello');
    }
    // A lone empty shell takes the flat text.
    expect(bufferedSseAnswer(responses, shell(0) + completed({ output: [], output_text: 'Hello' }))?.output).toEqual([text('Hello')]);
    // Two streamed parts of one message: a one-part terminal message is the whole of it.
    const parts = delta(0, 'First. ', 0) + delta(0, 'Second.', 1) + completed({ output: [text('First. Second.')] });
    expect(bufferedSseAnswer(responses, parts)?.output).toEqual([text('First. Second.')]);
    expect(translate(responses, chat, parts).json().choices[0].message.content).toBe('First. Second.');
  });

  it('keeps a terminal content part the reader does not assemble at its place', () => {
    const custom = (n: number) => ({ type: 'x_relay_part', data: `kept ${n}` });
    const annotations = [{ type: 'url_citation', url: 'https://example.com' }];
    const delta = (content_index: number, value: string) => event('response.output_text.delta', { output_index: 0, content_index, delta: value });
    const completed = (content: unknown[]) => event('response.completed', { response: { status: 'completed', output: [{ type: 'message', content }] } });
    const content = (body: string) => (bufferedSseAnswer(responses, body)?.output as Array<{ content: unknown }>)[0]?.content;
    const textPart = { type: 'output_text', text: 'answer', annotations };
    expect(content(delta(1, 'ans') + completed([custom(0), textPart, custom(2)]))).toEqual([custom(0), textPart, custom(2)]);
    // Streamed text beside a part only the terminal output gives.
    expect(content(delta(1, 'hi') + completed([custom(0)]))).toEqual([custom(0), { type: 'output_text', text: 'hi' }]);
    // A terminal part of another kind replaces the text streamed at its place.
    expect(content(delta(0, 'draft') + completed([custom(0)]))).toEqual([custom(0)]);
  });

  it('never returns an item left open, or reconstructed arguments, that the answer did not finish', () => {
    const added = (item: object, status?: string) => event('response.output_item.added', {
      output_index: 0, item: { type: 'function_call', name: 'lookup', call_id: 'call_1', arguments: '', ...(status ? { status } : {}), ...item },
    });
    const args = (delta: string) => event('response.function_call_arguments.delta', { output_index: 0, delta });
    const done = (item: object) => event('response.output_item.done', { output_index: 0, item: { type: 'function_call', name: 'lookup', call_id: 'call_1', ...item } });
    const message = { type: 'message', content: [{ type: 'output_text', text: 'done' }] };
    const completed = (response: object) => event('response.completed', { response: { status: 'completed', ...response } });
    // Another kind of item left open is no item at all, with or without a terminal message.
    const custom = event('response.output_item.added', { output_index: 0, item: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'call_1', input: '', status: 'in_progress' } });
    expect(bufferedSseAnswer(responses, custom + completed({ output: [] }))?.output).toEqual([]);
    expect(bufferedSseAnswer(responses, custom + event('response.output_item.done', { output_index: 1, item: message }) + completed({ output: [] }))?.output).toEqual([message]);
    // A flat text answer leaves out an open call just as a terminal output does.
    const flat = bufferedSseAnswer(responses, added({}, 'in_progress') + args('{}') + completed({ output: [], output_text: 'done' }));
    expect(flat?.output).toEqual([{ type: 'message', content: [{ type: 'output_text', text: 'done' }] }]);
    // A cut answer leaves unfinished a call it never closed, even one added as completed.
    const cut = added({}, 'completed') + args('{}')
      + event('response.incomplete', { response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] } });
    expect(translate(responses, chat, cut).text).not.toContain('lookup');
    // Arguments the stream pieced together must make a whole object, even when the terminal output repeats an empty shell.
    for (const body of [
      added({}) + args('{"x":') + done({ arguments: '' }) + completed({ output: [] }),
      added({}) + args('{"x":') + done({ arguments: '' }) + completed({ output: [{ type: 'function_call', name: 'lookup', call_id: 'call_1', arguments: '' }] }),
    ]) {
      expect(bufferedSseAnswer(responses, body)).toMatchObject({ status: 'failed', error: { message: 'The upstream returned invalid tool arguments' } });
    }
    // Arguments the terminal output states are passed on as sent.
    const stated = added({}) + args('{"x":') + completed({ output: [{ type: 'function_call', name: 'lookup', call_id: 'call_1', arguments: '{"x":' }] });
    expect(bufferedSseAnswer(responses, stated)?.output).toEqual([{ type: 'function_call', name: 'lookup', call_id: 'call_1', arguments: '{"x":' }]);
  });

  it('does not dispatch a trailing SSE event missing its blank line', () => {
    const completed = event('response.completed', { response: { id: 'resp_1', status: 'completed', output: [
      { type: 'message', content: [{ type: 'output_text', text: 'done' }] },
    ] } }).slice(0, -2);
    for (const ending of ['\n', '']) {
      expect(bufferedSseAnswer(responses, completed + ending)).toBeNull();
      expect(translate(responses, chat, completed + ending).status).toBe(502);
    }
  });

  it('never skips broken data of a custom-named Chat event as a keepalive', () => {
    const chatText = 'data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\n';
    expect(translate(chat, messages, 'event: chat.completion.chunk\ndata: broken\n\n' + chatText).status).toBe(502);
  });

  it('never offers a Messages tool block a normal stop left open without deltas as a call', () => {
    const start = (index: number, id: string, input: object = {}) => event('content_block_start', {
      index, content_block: { type: 'tool_use', id, name: 'lookup', input },
    });
    const input = (index: number, partial_json: string) => event('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json } });
    const stop = (index: number) => event('content_block_stop', { index });
    const endings = [
      ...['tool_use', 'end_turn'].map((stop_reason) => event('message_delta', { delta: { stop_reason } }) + event('message_stop', {})),
      event('message_stop', {}),
    ];
    for (const ending of endings) {
      for (const body of [
        start(0, 'tool_open') + ending,
        start(0, 'tool_open') + input(0, '') + ending,
        start(0, 'tool_open', { a: 1 }) + ending,
        start(0, 'tool_done') + input(0, '{"a":1}') + stop(0) + start(1, 'tool_open') + ending,
      ]) {
        for (const to of [chat, responses] as const) {
          for (const stream of [false, true]) {
            const result = translate(messages, to, body, stream);
            expect(result.status, body).toBe(502);
            expect(result.text).not.toContain('tool_open');
          }
        }
      }
      // A closed call (with `{}` or initial input) and a call that received explicit JSON deltas are whole calls.
      for (const body of [
        start(0, 'tool_1') + stop(0) + ending,
        start(0, 'tool_1') + input(0, '{}') + ending,
        start(0, 'tool_1', { a: 1 }) + stop(0) + ending,
      ]) {
        const result = translate(messages, chat, body);
        expect(result.status, body).toBe(200);
        expect(result.json().choices[0].message.tool_calls.map((item: { id: string }) => item.id)).toEqual(['tool_1']);
      }
    }
  });

  it('reads each buffered Chat reasoning delta from the field it uses, in order', () => {
    const chunk = (delta: object, finish_reason: string | null = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`;
    const end = `${chunk({ content: 'answer' }, 'stop')}data: [DONE]\n\n`;
    const thinking = (body: string): string => {
      const result = transformResponseWithOutcome({
        requestId: 'r', statusCode: 200, headers: {}, body: new TextEncoder().encode(body + end),
      }, { from: chat, to: messages, includeReasoning: true });
      if (!result) throw new Error('no translation');
      const content: Array<{ type: string; thinking?: string }> = JSON.parse(new TextDecoder().decode(result.response.body)).content;
      return content.filter((block) => block.type === 'thinking').map((block) => block.thinking).join('');
    };
    expect(thinking(chunk({ reasoning: 'A' }) + chunk({ reasoning_content: 'B' }))).toBe('AB');
    expect(thinking(chunk({ reasoning_content: 'A' }) + chunk({ reasoning: 'B' }))).toBe('AB');
    // A chunk with both fields carries the same text twice.
    expect(thinking(chunk({ reasoning_content: 'A', reasoning: 'A' }) + chunk({ reasoning: 'B' }))).toBe('AB');
    expect(thinking(chunk({ reasoning_content: '', reasoning: 'A' }) + chunk({ reasoning_content: 'B' }))).toBe('AB');
    // An encryption marker split across the two fields still hides the encrypted reasoning.
    expect(thinking(chunk({ reasoning: '__ENCRYPTED_' }) + chunk({ reasoning_content: 'REASONING__abc' }))).toBe('');
  });

  it('maps an Anthropic HTTP 529 without a JSON body to 503 for an OpenAI client, keeping its bytes', () => {
    for (const body of ['overloaded', '']) {
      for (const stream of [false, true]) {
        for (const to of [chat, responses] as const) {
          const result = translate(messages, to, body, stream, 529);
          expect(result.status).toBe(503);
          expect(result.text).toBe(body);
        }
        expect(translate(messages, messages, body, stream, 529).status).toBe(529);
        for (const status of [500, 402]) {
          const result = translate(messages, chat, body, stream, status);
          expect(result.status).toBe(status);
          expect(result.text).toBe(body);
        }
      }
    }
  });

  it('keeps the outer message of an SSE failure whose nested error has none', () => {
    const nested = { code: 'context_length_exceeded' };
    for (const body of [
      event('error', { message: 'Input is too long', error: nested }),
      event('response.failed', { message: 'Input is too long', error: nested }),
      event('response.failed', { message: 'Input is too long', response: { error: nested } }),
      event('response.failed', { response: { message: 'Input is too long', error: nested } }),
      event('response.failed', { message: 'Input is too long', response: { error: { ...nested, message: ' ' } } }),
    ]) {
      const result = translate(responses, chat, body);
      expect(result.status, body).toBe(400);
      expect(result.json().error).toMatchObject({ code: 'context_length_exceeded', message: 'Input is too long' });
    }
    const own = translate(responses, chat, event('response.failed', { message: 'outer', response: { error: { ...nested, message: 'inner' } } }));
    expect(own.json().error.message).toBe('inner');
  });

  it('keeps the outer message of an SSE failure whose error is a blank string, but never replaces a written one', () => {
    for (const type of ['error', 'response.failed', 'response.cancelled']) {
      for (const error of ['', ' ']) {
        const body = event(type, { message: 'Input is too long', error });
        expect(translate(responses, chat, body).json().error.message, body).toBe('Input is too long');
      }
    }
    const own = translate(responses, chat, event('error', { message: 'outer', error: 'inner' }));
    expect(own.json().error.message).toBe('inner');
  });

  it('reports a failure that follows broken data in a buffered Responses stream, and returns null if unfinished', () => {
    const queued = event('response.queued', { response: { id: 'resp_1', status: 'queued' } });
    const broken = 'event: response.output_text.delta\ndata: broken\n\n';
    const failed = event('response.failed', { response: { id: 'resp_1', error: { message: 'failed' } } });
    expect(bufferedSseAnswer(responses, queued + broken + failed)).toMatchObject({ status: 'failed', error: { message: 'failed' } });
    expect(bufferedSseAnswer(responses, queued + broken)).toBeNull();
    for (const body of [queued + broken + failed, queued + broken]) {
      for (const stream of [false, true]) {
        expect(translate(responses, chat, body, stream).status).toBe(502);
      }
    }
  });

  it('after broken data, answers only with a terminal response whole by itself, never with what streamed around it', () => {
    const text = (value: string) => ({ type: 'message', content: [{ type: 'output_text', text: value }] });
    const broken = 'event: response.output_text.delta\ndata: broken\n\n';
    const before = event('response.output_text.delta', { output_index: 0, delta: 'stale' })
      + event('response.output_item.done', { output_index: 1, item: { ...call('{"x":1}'), id: 'fc_1' } });
    const after = event('response.output_text.delta', { output_index: 0, delta: 'late' })
      + event('response.output_item.done', { output_index: 1, item: { ...call('{"y":2}'), id: 'fc_2' } });
    const completed = (response: object) => event('response.completed', { response: { status: 'completed', ...response } });
    for (const ending of [completed({ output: [text('Final')] }), completed({ output: [], output_text: 'Final' })]) {
      const body = before + broken + after + ending;
      expect(bufferedSseAnswer(responses, body)?.output).toEqual([text('Final')]);
      const result = translate(responses, chat, body);
      expect(result.status).toBe(200);
      expect(result.json().choices[0].message.content).toBe('Final');
      expect(result.text).not.toContain('lookup');
    }
    // A terminal response that needs the stream it came after is no answer.
    for (const ending of [
      completed({ output: [] }),
      completed({ output: [{ type: 'message', content: [] }] }),
      completed({ output: [{ ...call(''), id: 'fc_1' }] }),
      '',
    ]) {
      expect(bufferedSseAnswer(responses, before + broken + after + ending), ending).toBeNull();
    }
    // A terminal completion event reporting nested failure after broken data still preserves its actionable upstream error.
    for (const terminalType of ['response.completed', 'response.incomplete'] as const) {
      const nestedBadRequest = event(terminalType, {
        response: { status: 'failed', output: [], error: { code: 'invalid_request_error', message: 'bad input' } },
      });
      const result = translate(responses, chat, before + broken + nestedBadRequest);
      expect(result.status, terminalType).toBe(400);
      expect(result.json().error.message).toBe('bad input');
    }
    // Chat and Messages still stop at broken data.
    const chatText = 'data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\n';
    expect(bufferedSseAnswer(chat, 'event: chat.completion.chunk\ndata: broken\n\n' + chatText)).toBeNull();
    const messagesText = event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'done' } }) + event('message_stop', {});
    expect(bufferedSseAnswer(messages, 'event: content_block_delta\ndata: broken\n\n' + messagesText)).toBeNull();
  });

  it('never takes an event a seller named [EOF] for the end of the stream', () => {
    const queued = event('response.queued', { response: { id: 'resp_1', status: 'queued' } });
    const completed = event('response.completed', { response: { id: 'resp_1', status: 'completed', output: [
      { type: 'message', content: [{ type: 'output_text', text: 'done' }] },
    ] } });
    const answer = bufferedSseAnswer(responses, `${queued}data: {"type":"[EOF]"}\n\n${completed}`);
    expect(answer).toMatchObject({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'done' }] }] });
  });
});

describe('reconciling a buffered Responses stream with its terminal response', () => {
  const text = (value: string, id?: string) => ({ ...(id ? { id } : {}), type: 'message', content: [{ type: 'output_text', text: value }] });
  const delta = (output_index: number, value: string, extra: object = {}) => event('response.output_text.delta', { output_index, delta: value, ...extra });
  const completed = (response: object) => event('response.completed', { response: { status: 'completed', ...response } });
  const output = (body: string) => bufferedSseAnswer(responses, body)?.output;
  const chatContent = (body: string) => translate(responses, chat, body).json().choices[0].message.content;
  const broken = 'event: response.output_text.delta\ndata: broken\n\n';

  it('takes the messages a terminal message gives over separate streamed ones, never repeating or overwriting them', () => {
    const plain = delta(0, 'First. ') + delta(1, 'Second.');
    const ided = delta(0, 'First. ', { item_id: 'msg_a' }) + delta(1, 'Second.', { item_id: 'msg_b' });
    for (const [body, expected] of [
      [plain + completed({ output: [text('First. Second.')] }), text('First. Second.')],
      [ided + completed({ output: [text('First. Second.', 'msg_a')] }), text('First. Second.', 'msg_a')],
      [plain + completed({ output: [text('Second.')] }), text('Second.')],
    ] as const) {
      expect(output(body)).toEqual([expected]);
      expect(chatContent(body)).toBe(expected.content[0].text);
    }
    // Streamed text still stands beside a terminal call or an empty message shell.
    const lookup = { type: 'function_call', name: 'lookup', call_id: 'call_1', arguments: '{}' };
    expect(output(delta(0, 'Hello') + completed({ output: [lookup] }))).toEqual([text('Hello'), lookup]);
    expect(output(delta(0, 'Hello') + completed({ output: [{ type: 'message', content: [] }] }))).toEqual([text('Hello')]);
    // A whole item snapshot covers the parts streamed past its end, as a terminal message does.
    const parts = delta(0, 'A', { content_index: 0 }) + delta(0, 'B', { content_index: 1 })
      + event('response.output_item.done', { output_index: 0, item: text('AB') }) + completed({ output: [] });
    expect(output(parts)).toEqual([text('AB')]);
    expect(chatContent(parts)).toBe('AB');
  });

  it('gives flat output_text to empty message shells, or beside a part of another kind', () => {
    const shell = { type: 'message', content: [] };
    const added = (output_index: number) => event('response.output_item.added', { output_index, item: shell });
    for (const body of [
      completed({ output: [shell, shell], output_text: 'Final' }),
      added(0) + added(1) + completed({ output: [], output_text: 'Final' }),
    ]) {
      expect(output(body)).toEqual([text('Final'), shell]);
      const result = translate(responses, chat, body);
      expect(result.noAnswer).toBeFalsy();
      expect(result.json().choices[0].message.content).toBe('Final');
    }
    const partial = added(0) + delta(1, 'Hel') + completed({ output: [], output_text: 'Hello' });
    expect(output(partial)).toEqual([shell, text('Hello')]);
    expect(chatContent(partial)).toBe('Hello');
    const custom = { type: 'x_relay_part', data: 'kept' };
    const beside = completed({ output: [{ type: 'message', content: [custom] }], output_text: 'Final' });
    expect(output(beside)).toEqual([{ type: 'message', content: [custom, { type: 'output_text', text: 'Final' }] }]);
    expect(chatContent(beside)).toBe('Final');
  });

  it("matches a sparse terminal call to the streamed call of its name, never another call's arguments", () => {
    const closed = (output_index: number, name: string, args: string) => event('response.output_item.done', {
      output_index, item: { type: 'function_call', id: `fc_${name}`, call_id: `call_${name}`, name, arguments: args, status: 'completed' },
    });
    const body = closed(0, 'first', '{"x":1}') + closed(1, 'second', '{"x":2}')
      + completed({ output: [{ type: 'function_call', name: 'second', arguments: '' }] });
    expect(output(body)).toEqual([
      { type: 'function_call', id: 'fc_second', call_id: 'call_second', name: 'second', arguments: '{"x":2}', status: 'completed' },
    ]);
    expect(translate(responses, messages, body).json().content).toEqual([
      expect.objectContaining({ type: 'tool_use', id: 'call_second', name: 'second', input: { x: 2 } }),
    ]);
    // An ID shared with a streamed call of another name or call ID is no repeat of it.
    for (const other of [{ name: 'other' }, { call_id: 'call_other' }]) {
      const item = { type: 'function_call', id: 'fc_first', call_id: 'call_first', name: 'first', arguments: '{"y":3}', ...other };
      expect(output(closed(0, 'first', '{"x":1}') + completed({ output: [item] }))).toEqual([item]);
    }
  });

  it('after broken data, never offers an unfinished call for execution, nor answers with an output shell', () => {
    const opened = event('response.output_item.added', {
      output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '', status: 'in_progress' },
    });
    const incomplete = (item: object) => event('response.incomplete', { response: {
      status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
      output: [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '{"a":1}', ...item }],
    } });
    for (const [item, status] of [[{}, 'incomplete'], [{ status: 'completed' }, 'completed']] as const) {
      const ending = incomplete(item);
      expect(bufferedSseAnswer(responses, opened + broken + ending)?.output).toMatchObject([{ name: 'lookup', status }]);
      const translated = translate(responses, chat, opened + broken + ending);
      expect(translated.status).toBe(200);
      if (status === 'completed') expect(translated.json().choices[0].message.tool_calls).toHaveLength(1);
      else expect(translated.text).not.toContain('lookup');
    }
    for (const shell of [[{ type: 'reasoning' }], [{ type: 'custom_tool_call', name: 'x', call_id: 'c1' }], [null]]) {
      const body = delta(0, 'stale') + broken + completed({ output: shell });
      expect(bufferedSseAnswer(responses, body), JSON.stringify(shell)).toBeNull();
      expect(translate(responses, chat, body).status).toBe(502);
    }
    // A whole custom tool call, or reasoning beside an answer, still stands.
    const customCall = { type: 'custom_tool_call', name: 'x', call_id: 'c1', input: 'patch' };
    expect(output(delta(0, 'stale') + broken + completed({ output: [customCall] }))).toEqual([customCall]);
    const reasoning = { type: 'reasoning', summary: [] };
    expect(output(delta(0, 'stale') + broken + completed({ output: [reasoning, text('Final')] }))).toEqual([reasoning, text('Final')]);
  });

  it('keeps final flat output_text when multiple streamed parts or messages are incomplete, while preserving agreeing boundaries and non-text parts', () => {
    const flat = (output_text: string, extra: object = {}) => completed({ output: [], output_text, ...extra });
    const custom = { type: 'x_relay_part', data: 'kept' };
    // Two partial text parts in one message (in order and out of order): terminal flat text completes the answer once.
    for (const body of [
      delta(0, 'First. ', { content_index: 0 }) + delta(0, 'Sec', { content_index: 1 }) + flat('First. Second.'),
      delta(0, 'Sec', { content_index: 1 }) + delta(0, 'First. ', { content_index: 0 }) + flat('First. Second.'),
      delta(0, 'First. ') + delta(1, 'Sec') + flat('First. Second.'),
      delta(1, 'Sec') + delta(0, 'First. ') + flat('First. Second.'),
    ]) {
      expect(output(body)).toEqual([text('First. Second.')]);
      expect(chatContent(body)).toBe('First. Second.');
    }
    // Agreeing multi-part and multi-message streams keep their original boundaries and render exact flatText.
    const agreeingParts = delta(0, 'First. ', { content_index: 0 }) + delta(0, 'Second.', { content_index: 1 }) + flat('First. Second.');
    expect(output(agreeingParts)).toEqual([{ type: 'message', content: [{ type: 'output_text', text: 'First. ' }, { type: 'output_text', text: 'Second.' }] }]);
    expect(chatContent(agreeingParts)).toBe('First. Second.');
    const agreeingMessages = delta(0, 'First. ') + delta(1, 'Second.') + flat('First. Second.');
    expect(output(agreeingMessages)).toEqual([text('First. '), text('Second.')]);
    expect(chatContent(agreeingMessages)).toBe('First. Second.');

    // Refusals and custom parts stay intact when flat text replaces incomplete plain text.
    const withRefusal = delta(0, 'First. ', { content_index: 0 })
      + event('response.refusal.delta', { output_index: 0, content_index: 1, delta: 'Nope' })
      + flat('First. Second.');
    expect(output(withRefusal)).toEqual([{ type: 'message', content: [{ type: 'output_text', text: 'First. Second.' }, { type: 'refusal', refusal: 'Nope' }] }]);
    expect(chatContent(withRefusal)).toBe('First. Second.\nNope');

    const withCustom = delta(0, 'Sec', { content_index: 1 })
      + completed({ output: [{ type: 'message', content: [custom] }], output_text: 'Second.' });
    expect(output(withCustom)).toEqual([{ type: 'message', content: [custom, { type: 'output_text', text: 'Second.' }] }]);
    expect(chatContent(withCustom)).toBe('Second.');

    // Explicit structured terminal text wins over a differing aggregate output_text.
    const explicit = delta(0, 'First. ', { content_index: 0 }) + delta(0, 'Sec', { content_index: 1 })
      + completed({ output: [text('Structured')], output_text: 'Different' });
    expect(output(explicit)).toEqual([text('Structured')]);
    expect(chatContent(explicit)).toBe('Structured');
  });

  it('keeps the annotations of an empty terminal text part the stream gave its text, letting newer metadata win', () => {
    const annotations = [{ type: 'url_citation', url: 'https://example.com' }];
    const earlier = [{ type: 'url_citation', url: 'https://earlier.example.com' }];
    const custom = { type: 'x_relay_part', data: 'kept' };
    const body = delta(0, 'cited') + completed({ output: [{ type: 'message', content: [{ type: 'output_text', text: '', annotations }, custom] }] });
    expect(output(body)).toEqual([{ type: 'message', content: [{ type: 'output_text', text: 'cited', annotations }, custom] }]);
    expect(chatContent(body)).toBe('cited');

    // Terminal citations replace earlier empty annotations while keeping streamed fields the terminal part omitted.
    const replaced = event('response.content_part.done', { output_index: 0, content_index: 0, part: { type: 'output_text', text: 'cited', annotations: [], logprobs: [1] } })
      + completed({ output: [{ type: 'message', content: [{ type: 'output_text', text: '', annotations }] }] });
    expect(output(replaced)).toEqual([{ type: 'message', content: [{ type: 'output_text', text: 'cited', annotations, logprobs: [1] }] }]);

    // Terminal explicitly empty annotations replace an earlier citation.
    const cleared = event('response.content_part.done', { output_index: 0, content_index: 0, part: { type: 'output_text', text: 'cited', annotations: earlier } })
      + completed({ output: [{ type: 'message', content: [{ type: 'output_text', text: '', annotations: [] }] }] });
    expect(output(cleared)).toEqual([{ type: 'message', content: [{ type: 'output_text', text: 'cited', annotations: [] }] }]);

    // output_text.done annotations replace earlier output_item.added empty annotations without leaking envelope fields.
    const addedEmpty = event('response.output_item.added', { output_index: 0, item: { type: 'message', content: [{ type: 'output_text', text: '', annotations: [] }] } });
    const doneCited = event('response.output_text.done', { output_index: 0, content_index: 0, item_id: 'msg_1', sequence_number: 5, text: 'hi', annotations });
    expect(output(addedEmpty + doneCited + completed({ output: [] }))).toEqual([
      { type: 'message', id: 'msg_1', content: [{ type: 'output_text', text: 'hi', annotations }] },
    ]);

    // content_part.done citations replace earlier output_item.added empty annotations too.
    const partCited = event('response.content_part.done', { output_index: 0, content_index: 0, part: { type: 'output_text', text: 'hi', annotations } });
    expect(output(addedEmpty + partCited + completed({ output: [] }))).toEqual([
      { type: 'message', content: [{ type: 'output_text', text: 'hi', annotations }] },
    ]);

    // An empty terminal refusal keeps the streamed refusal text.
    const refusal = event('response.refusal.delta', { output_index: 0, content_index: 0, delta: 'second' })
      + completed({ output: [{ type: 'message', content: [{ type: 'refusal', refusal: '' }] }] });
    expect(output(refusal)).toEqual([{ type: 'message', content: [{ type: 'refusal', refusal: 'second' }] }]);
  });

  it('preserves the terminal output order when matched items streamed in another order', () => {
    const itemA = { type: 'message', id: 'msg_a', content: [{ type: 'output_text', text: 'First' }] };
    const itemB = { type: 'function_call', id: 'fc_b', call_id: 'call_b', name: 'lookup', arguments: '{"x":1}', status: 'completed' };
    // Stream sees B at index 0, terminal supplies [A, B] -> output is [A, B], not [B, A].
    const streamedB = event('response.output_item.done', { output_index: 0, item: itemB });
    expect(output(streamedB + completed({ output: [itemA, { ...itemB, arguments: '' }] }))).toEqual([itemA, itemB]);
    // Stream sees B at 0 and A at 1, terminal supplies [A, B] -> output is [A, B].
    const streamedBA = streamedB + event('response.output_item.done', { output_index: 1, item: itemA });
    expect(output(streamedBA + completed({ output: [{ ...itemA, content: [] }, { ...itemB, arguments: '' }] }))).toEqual([itemA, itemB]);
  });

  it('requires content_block_stop before completing a no-argument Messages tool call as {} on live Responses streams', () => {
    const start = event('message_start', { message: { id: 'msg_1', model: 'claude-test', usage: { input_tokens: 1, output_tokens: 1 } } });
    const openTool = event('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_time', input: {} } });
    const stopTool = event('content_block_stop', { index: 0 });
    const done = (stop_reason: string) => [
      event('message_delta', { delta: { stop_reason }, usage: { output_tokens: 2 } }),
      event('message_stop', {}),
    ];

    // Closed no-arg block completes with "{}".
    const closedEvents = runLive(messages, responses, [start, openTool, stopTool, ...done('tool_use')], 'claude-test').events;
    const closedDoneArgs = closedEvents.find((e) => e.type === 'response.function_call_arguments.done');
    const closedCompleted = closedEvents.find((e) => e.type === 'response.completed');
    expect(closedDoneArgs?.arguments).toBe('{}');
    expect(closedCompleted?.response.output[0]).toMatchObject({ type: 'function_call', status: 'completed', arguments: '{}' });

    // Unclosed no-arg block stays incomplete with "" even under a normal stop reason.
    for (const stopReason of ['tool_use', 'end_turn']) {
      const unclosedEvents = runLive(messages, responses, [start, openTool, ...done(stopReason)], 'claude-test').events;
      const unclosedDoneArgs = unclosedEvents.find((e) => e.type === 'response.function_call_arguments.done');
      const unclosedCompleted = unclosedEvents.find((e) => e.type === 'response.completed');
      expect(unclosedDoneArgs?.arguments, stopReason).toBe('');
      expect(unclosedCompleted?.response.output[0], stopReason).toMatchObject({ type: 'function_call', status: 'incomplete', arguments: '' });
    }
  });

  it('applies the Messages tool-block closure rule to cut live Responses streams on max_tokens and refusal', () => {
    const start = event('message_start', { message: { id: 'msg_1', model: 'claude-test', usage: { input_tokens: 1, output_tokens: 1 } } });
    const toolStart = (index: number, id: string, name: string) =>
      event('content_block_start', { index, content_block: { type: 'tool_use', id, name, input: {} } });
    const toolDelta = (index: number, partial_json: string) =>
      event('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json } });
    const toolStop = (index: number) => event('content_block_stop', { index });
    const end = (stop_reason: string) => [
      event('message_delta', { delta: { stop_reason }, usage: { output_tokens: 4 } }),
      event('message_stop', {}),
    ];

    for (const [stopReason, terminalEvent] of [['max_tokens', 'response.incomplete'], ['refusal', 'response.completed']] as const) {
      // Whole-but-open first tool stays incomplete; closed final tool (object args) and closed no-arg tool complete.
      const { events } = runLive(messages, responses, [
        start,
        toolStart(0, 'toolu_open', 'first'),
        toolDelta(0, '{"a":1}'),
        toolStart(1, 'toolu_closed_empty', 'second'),
        toolStop(1),
        toolStart(2, 'toolu_closed_partial', 'third'),
        toolDelta(2, '{"c":'),
        toolStop(2),
        toolStart(3, 'toolu_closed_final', 'fourth'),
        toolDelta(3, '{"d":2}'),
        toolStop(3),
        ...end(stopReason),
      ], 'claude-test');
      const terminal = events.find((e) => e.type === terminalEvent);
      expect(terminal?.response.output, stopReason).toMatchObject([
        { call_id: 'toolu_open', name: 'first', arguments: '{"a":1}', status: 'incomplete' },
        { call_id: 'toolu_closed_empty', name: 'second', arguments: '{}', status: 'completed' },
        { call_id: 'toolu_closed_partial', name: 'third', arguments: '{"c":', status: 'incomplete' },
        { call_id: 'toolu_closed_final', name: 'fourth', arguments: '{"d":2}', status: 'completed' },
      ]);
    }
  });

  it('emits an explicit cancellation error on live Responses response.cancelled instead of cut_off', () => {
    const created = event('response.created', { response: { id: 'resp_1', model: 'gpt-5', status: 'in_progress' } });
    for (const to of [chat, messages] as const) {
      const clean = runLive(responses, to, [created, event('response.cancelled', { response: { id: 'resp_1', status: 'cancelled', error: null } })]);
      expect(clean.outcome, to).toBe('error');
      expect(clean.events.find((e) => e.error)?.error?.message, to).toBe('The response was cancelled');

      const withReason = runLive(responses, to, [created, event('response.cancelled', { response: { id: 'resp_1', status: 'cancelled', error: { message: 'stopped by user' } } })]);
      expect(withReason.outcome, to).toBe('error');
      expect(withReason.events.find((e) => e.error)?.error?.message, to).toBe('stopped by user');

      const plainText = runLive(responses, to, [created, 'event: response.cancelled\ndata: upstream cancelled\n\n']);
      expect(plainText.outcome, to).toBe('error');
      expect(plainText.events.find((e) => e.error)?.error?.message, to).toBe('upstream cancelled');

      // A response.completed event whose nested status is failed or cancelled emits an error too.
      const completedFailed = runLive(responses, to, [created, event('response.completed', { response: { id: 'resp_1', status: 'failed', error: { message: 'nested failure' } } })]);
      expect(completedFailed.outcome, to).toBe('error');
      expect(completedFailed.events.find((e) => e.error)?.error?.message, to).toBe('nested failure');

      const completedCancelled = runLive(responses, to, [created, event('response.completed', { response: { id: 'resp_1', status: 'cancelled', error: null } })]);
      expect(completedCancelled.outcome, to).toBe('error');
      expect(completedCancelled.events.find((e) => e.error)?.error?.message, to).toBe('The response was cancelled');
    }
  });

  it('preserves nested response.error precedence and outer message fallback on live Responses failures', () => {
    const created = event('response.created', { response: { id: 'resp_1', model: 'gpt-5', status: 'in_progress' } });
    // Top-level error beside a more specific nested response.error: nested wins.
    const nestedWinsFrame = event('response.failed', {
      error: { code: 'server_error', message: 'outer generic' },
      response: { id: 'resp_1', status: 'failed', error: { code: 'rate_limit_exceeded', message: 'nested limit' } },
    });
    // Nested error code without a message + outer message beside response: outer message fills it in.
    const outerMsgFrame = event('response.failed', {
      message: 'Input is too long',
      response: { id: 'resp_1', status: 'failed', error: { code: 'context_length_exceeded' } },
    });
    for (const to of [chat, messages] as const) {
      const nestedWins = runLive(responses, to, [created, nestedWinsFrame]);
      expect(nestedWins.outcome, to).toBe('error');
      const nestedErr = nestedWins.events.find((e) => e.error)?.error;
      expect(nestedErr?.message, to).toBe('nested limit');
      if (to === chat) expect(nestedErr?.type).toBe('rate_limit_exceeded');

      const outerMsg = runLive(responses, to, [created, outerMsgFrame]);
      expect(outerMsg.outcome, to).toBe('error');
      const outerErr = outerMsg.events.find((e) => e.error)?.error;
      expect(outerErr?.message, to).toBe('Input is too long');
      if (to === chat) expect(outerErr?.type).toBe('context_length_exceeded');
    }
  });

  it('does not complete an open blank function call when response.completed repeats it as an unconfirmed shell', () => {
    const opened = event('response.output_item.added', {
      output_index: 0,
      item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '', status: 'in_progress' },
    });
    const unconfirmedShell = completed({
      output: [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '' }],
    });
    expect(bufferedSseAnswer(responses, opened + unconfirmedShell)).toMatchObject({
      status: 'failed',
      error: { message: 'The upstream ended a tool call without finishing its arguments' },
    });
    for (const to of [chat, messages] as const) {
      const result = translate(responses, to, opened + unconfirmedShell);
      expect(result.status, to).toBe(502);
      expect(result.text, to).not.toContain('lookup');
    }
    // Explicit terminal status: 'in_progress' beside a message stays 200, keeping the message text and omitting the unfinished call.
    const keptMessage = { type: 'message', content: [{ type: 'output_text', text: 'kept' }] };
    const explicitInProgress = opened + completed({
      output: [keptMessage, { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '', status: 'in_progress' }],
    });
    const keptChat = translate(responses, chat, explicitInProgress);
    expect(keptChat.status).toBe(200);
    expect(keptChat.json().choices[0].message.content).toBe('kept');
    expect(keptChat.text).not.toContain('lookup');
    const keptMessages = translate(responses, messages, explicitInProgress);
    expect(keptMessages.status).toBe(200);
    expect(keptMessages.json().content).toEqual([{ type: 'text', text: 'kept' }]);
    // Explicit terminal status: 'completed', or prior output_item.done closure, or non-blank arguments still completes it.
    for (const confirmed of [
      opened + completed({ output: [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '', status: 'completed' }] }),
      opened + event('response.output_item.done', { output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '' } }) + unconfirmedShell,
      opened + event('response.function_call_arguments.delta', { output_index: 0, delta: '{"q":"ok"}' }) + unconfirmedShell,
    ]) {
      const result = translate(responses, messages, confirmed);
      expect(result.status).toBe(200);
      expect(result.json().content[0]).toMatchObject({ type: 'tool_use', id: 'call_1', name: 'lookup' });
    }
  });

  it('preserves nonempty tool input supplied in a Messages content_block_start on buffered and live paths', () => {
    const start = event('message_start', { message: { id: 'msg_1', model: 'claude-test', usage: { input_tokens: 1, output_tokens: 1 } } });
    const toolWithInput = event('content_block_start', {
      index: 0,
      content_block: { type: 'tool_use', id: 'toolu_1', name: 'search', input: { limit: 5 } },
    });
    const stopTool = event('content_block_stop', { index: 0 });
    const end = [
      event('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } }),
      event('message_stop', {}),
    ];
    const frames = [start, toolWithInput, stopTool, ...end];

    // Buffered path -> Responses and Chat.
    expect(translate(messages, responses, frames.join('')).json().output[0]).toMatchObject({
      type: 'function_call', call_id: 'toolu_1', name: 'search', arguments: '{"limit":5}', status: 'completed',
    });
    expect(translate(messages, chat, frames.join('')).json().choices[0].message.tool_calls[0]).toMatchObject({
      id: 'toolu_1', function: { name: 'search', arguments: '{"limit":5}' },
    });

    // Live path -> Responses.
    const liveResponses = runLive(messages, responses, frames, 'claude-test');
    expect(liveResponses.events.find((e) => e.type === 'response.function_call_arguments.done')?.arguments).toBe('{"limit":5}');
    expect(liveResponses.events.find((e) => e.type === 'response.completed')?.response.output[0]).toMatchObject({
      type: 'function_call', call_id: 'toolu_1', name: 'search', arguments: '{"limit":5}', status: 'completed',
    });

    // Live path -> Chat.
    const liveChat = runLive(messages, chat, frames, 'claude-test');
    const chatArgs = liveChat.events
      .flatMap((e) => e.choices?.[0]?.delta?.tool_calls ?? [])
      .map((tc: { function?: { arguments?: string } }) => tc.function?.arguments ?? '')
      .join('');
    expect(chatArgs).toBe('{"limit":5}');

    // When input_json_delta arrives, deltas override the start block's input.
    const overrideFrames = [
      start,
      toolWithInput,
      event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{"limit":10}' } }),
      stopTool,
      ...end,
    ];
    const overridden = runLive(messages, responses, overrideFrames, 'claude-test');
    expect(overridden.events.find((e) => e.type === 'response.completed')?.response.output[0]).toMatchObject({
      arguments: '{"limit":10}', status: 'completed',
    });

    // Without content_block_stop and without deltas, neither buffered nor live exposes a completed call.
    const unclosedFrames = [start, toolWithInput, ...end];
    expect(bufferedSseAnswer(messages, unclosedFrames.join(''))).toBeNull();
    for (const to of [responses, chat] as const) {
      const bufferedUnclosed = translate(messages, to, unclosedFrames.join(''));
      expect(bufferedUnclosed.status, `buffered ${to}`).toBe(502);
      expect(bufferedUnclosed.text, `buffered ${to}`).not.toContain('search');
    }
    const liveUnclosedResponses = runLive(messages, responses, unclosedFrames, 'claude-test');
    expect(liveUnclosedResponses.events.find((e) => e.type === 'response.completed')?.response.output[0]).toMatchObject({
      type: 'function_call', call_id: 'toolu_1', name: 'search', arguments: '', status: 'incomplete',
    });
    expect(liveUnclosedResponses.text).not.toContain('"limit":5');
    const liveUnclosedChat = runLive(messages, chat, unclosedFrames, 'claude-test');
    expect(liveUnclosedChat.text).not.toContain('"limit":5');
  });

  it('redacts upstream seller-account errors to a generic 502 while preserving actionable request errors', () => {
    const accountCases: Array<[ServiceApiProtocol, ServiceApiProtocol, unknown, number, Record<string, string>?]> = [
      [messages, chat, { type: 'error', error: { type: 'billing_error', message: 'Org acct_secret balance $0.00', account_id: 'acct_secret', balance: 0 } }, 200],
      [messages, responses, { type: 'error', error: { type: 'billing_error', message: 'Org acct_secret balance $0.00', org: 'org_secret' } }, 402],
      [messages, chat, event('error', { error: { type: 'billing_error', message: 'Org acct_secret balance $0.00', account_id: 'acct_secret' } }), 402, { 'content-type': 'text/event-stream' }],
      [messages, responses, event('error', { error: { type: 'billing_error', message: 'Org acct_secret balance $0.00', account_id: 'acct_secret' } }), 402, { 'content-type': 'text/event-stream' }],
      [messages, chat, event('error', { error: { type: 'billing_error', message: 'Credit exhausted for acct_secret', account_id: 'acct_secret' } }), 200],
      [messages, chat, { type: 'error', error: { type: 'authentication_error', message: 'Invalid key sk-ant-secret', key_id: 'key_1' } }, 200],
      [messages, chat, { type: 'error', error: { type: 'permission_error', message: 'Workspace ws_secret blocked', workspace_id: 'ws_secret' } }, 200],
      [responses, messages, { status: 'failed', error: { code: 'insufficient_quota', type: 'insufficient_quota', message: 'Quota exceeded for org_secret', org: 'org_secret' } }, 200],
      [chat, responses, { error: { code: 'invalid_api_key', type: 'invalid_request_error', message: 'Bad key sk-proj-secret', account_id: 'acct_secret' } }, 401],
      [responses, chat, { status: 'failed', error: { code: 'billing_hard_limit_reached', message: 'Hard limit reached for org_secret' } }, 200],
      // Flat and mixed-envelope Responses SSE failures carrying frame-level account-error codes.
      [responses, chat, event('response.failed', { code: 'insufficient_quota', message: 'Quota exceeded for org_secret' }), 200],
      [responses, messages, event('response.failed', { code: 'insufficient_quota', message: 'Quota exceeded for org_secret' }), 200],
      [responses, chat, event('response.failed', { code: 'insufficient_quota', response: { error: { message: 'account balance $0.00 for org_secret' } } }), 200],
      [responses, messages, event('response.failed', { code: 'insufficient_quota', response: { error: { message: 'account balance $0.00 for org_secret' } } }), 200],
    ];
    for (const [from, to, body, status, headers] of accountCases) {
      for (const stream of [false, true]) {
        const result = translate(from, to, body, stream, status, headers);
        expect(result.status, `${from}->${to} ${status}`).toBe(502);
        expect(result.response.headers['content-type'], `${from}->${to} ${status}`).toBe('application/json');
        expect(result.text).not.toMatch(/acct_secret|org_secret|ws_secret|sk-ant|sk-proj|balance|Credit exhausted|Hard limit|insufficient_quota|billing_error/);
        const json = result.json();
        if (to === messages) {
          expect(json).toEqual({ type: 'error', error: { type: 'api_error', message: 'Upstream provider unavailable' } });
        } else {
          expect(json).toEqual({ error: { type: 'api_error', message: 'Upstream provider unavailable' } });
        }
      }
    }
    // Actionable buyer request errors keep their status and details.
    const badReq = translate(messages, chat, {
      type: 'error',
      error: { type: 'invalid_request_error', message: 'messages: max_tokens must be positive' },
    }, false, 200);
    expect(badReq.status).toBe(400);
    expect(badReq.json().error.message).toBe('messages: max_tokens must be positive');

    // Live streams redact mid-stream seller-account errors too (zero upstream details or account error codes).
    const msgStart = event('message_start', { message: { id: 'msg_1', model: 'claude-test', usage: { input_tokens: 1, output_tokens: 1 } } });
    for (const errType of ['billing_error', 'authentication_error'] as const) {
      const errFrame = event('error', { error: { type: errType, message: 'Org acct_secret balance $0.00 sk-ant-secret' } });
      for (const to of [chat, responses] as const) {
        const live = runLive(messages, to, [msgStart, errFrame], 'claude-test');
        expect(live.outcome, `${errType}->${to}`).toBe('error');
        expect(live.text, `${errType}->${to}`).not.toMatch(/acct_secret|sk-ant-secret|balance|billing_error|authentication_error/);
        expect(live.text, `${errType}->${to}`).toContain('Upstream provider unavailable');
      }
    }
    const respStart = event('response.created', { response: { id: 'resp_1', model: 'gpt-5', status: 'in_progress' } });
    const respAccountFrames = [
      event('response.failed', {
        response: { id: 'resp_1', status: 'failed', error: { code: 'insufficient_quota', message: 'Quota exceeded for org_secret' } },
      }),
      event('response.failed', { code: 'insufficient_quota', message: 'Quota exceeded for org_secret' }),
      event('response.failed', { code: 'insufficient_quota', response: { error: { message: 'account balance $0.00 for org_secret' } } }),
    ];
    for (const frame of respAccountFrames) {
      for (const to of [chat, messages] as const) {
        const liveResp = runLive(responses, to, [respStart, frame]);
        expect(liveResp.outcome, `${to} ${frame}`).toBe('error');
        expect(liveResp.text, `${to} ${frame}`).not.toMatch(/org_secret|insufficient_quota|Quota exceeded|balance/);
        expect(liveResp.text, `${to} ${frame}`).toContain('Upstream provider unavailable');
      }
    }
  });

  it('reconciles whitespace-only streamed tool arguments with a final {} snapshot without conflict', () => {
    const added = event('response.output_item.added', { output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'ping', arguments: '', status: 'in_progress' } });
    const wsDelta = event('response.function_call_arguments.delta', { output_index: 0, delta: '   ' });
    const doneArgs = event('response.function_call_arguments.done', { output_index: 0, arguments: '{}' });
    const doneItem = event('response.output_item.done', { output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'ping', arguments: '{}', status: 'completed' } });
    const body = added + wsDelta + doneArgs + doneItem + completed({ output: [] });
    expect(bufferedSseAnswer(responses, body)?.output).toMatchObject([{ call_id: 'call_1', name: 'ping', arguments: '{}', status: 'completed' }]);
    expect(translate(responses, messages, body).json().content).toEqual([{ type: 'tool_use', id: 'call_1', name: 'ping', input: {} }]);

    // Round-trip a live Chat stream with whitespace-only arguments through live Responses SSE -> bufferedSseAnswer.
    const chatFrames = [
      `data: ${JSON.stringify({ id: 'c1', model: 'gpt-5', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_ws', type: 'function', function: { name: 'ping', arguments: '  ' } }] }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ id: 'c1', model: 'gpt-5', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
      'data: [DONE]\n\n',
    ];
    const emittedSse = runLive(chat, responses, chatFrames).text;
    expect(bufferedSseAnswer(responses, emittedSse)?.output).toMatchObject([{ call_id: 'call_ws', name: 'ping', arguments: '{}', status: 'completed' }]);
  });

  it('strips stale Content-Length and transfer/encoding headers when synthesizing SSE from a buffered answer', () => {
    const upstream = {
      requestId: 'r-stream-hdr',
      statusCode: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': '42',
        'Content-Encoding': 'gzip',
        'Transfer-Encoding': 'chunked',
        'Cache-Control': 'max-age=60',
        'x-request-id': 'upstream-1',
      },
      body: new TextEncoder().encode(JSON.stringify({
        id: 'chatcmpl-1',
        model: 'gpt-5',
        choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
      })),
    };
    const result = transformResponseWithOutcome(upstream, { from: chat, to: responses, streamRequested: true });
    expect(result?.response.statusCode).toBe(200);
    expect(result?.response.headers).toEqual({
      'x-request-id': 'upstream-1',
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
    });
  });
});
