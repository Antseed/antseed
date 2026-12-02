import { describe, expect, it } from 'vitest';
import { extractUsage } from '../src/utils.js';
import { json, responsesSse, translate } from './buffered-support.js';

const CHAT = 'openai-chat-completions';
const RESPONSES = 'openai-responses';
const MESSAGES = 'anthropic-messages';

const chatAnswer = (message: Record<string, unknown>, finish: string, extra: Record<string, unknown> = {}) => ({
  id: 'chatcmpl-1', object: 'chat.completion', created: 1_700_000_000, model: 'example-model',
  choices: [{ index: 0, message: { role: 'assistant', content: null, ...message }, finish_reason: finish }],
  usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
  ...extra,
});

describe('a 2xx body that holds no answer is an error, never an answer (AB2)', () => {
  it('a Chat error body without choices', () => {
    const res = translate(CHAT, MESSAGES, 200, { error: { message: 'model crashed', type: 'server_error', code: null } });
    expect(res.statusCode).toBeGreaterThanOrEqual(500);
    expect(json(res)).toMatchObject({ type: 'error', error: { message: 'model crashed' } });
  });

  it('a Messages error body', () => {
    const res = translate(MESSAGES, CHAT, 200, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } });
    expect(res.statusCode).toBe(529);
    expect(json(res).error).toMatchObject({ message: 'Overloaded' });
  });

  it('a body that is not JSON', () => {
    const res = translate(CHAT, RESPONSES, 200, '{"id":"chatcmpl-1","choi');
    expect(res.statusCode).toBe(502);
    expect(json(res).error).toMatchObject({ type: expect.any(String), message: expect.any(String) });
  });

  it('a Responses job still queued or running', () => {
    for (const status of ['queued', 'in_progress']) {
      const res = translate(RESPONSES, CHAT, 200, { id: 'resp_1', object: 'response', status, output: [] });
      expect(res.statusCode).toBe(502);
    }
  });

  it('an empty object', () => {
    const res = translate(CHAT, MESSAGES, 200, {});
    expect(res.statusCode).toBe(502);
    expect(json(res).type).toBe('error');
  });
});

describe('a streamed seller answer for a client that did not stream (AB6, AS8, AS11)', () => {
  it('that holds only a keep-alive comment is an error, not the raw stream', () => {
    const res = translate(RESPONSES, CHAT, 200, ': ping\n\n', { contentType: 'text/event-stream' });
    expect(res.statusCode).toBe(502);
    expect(json(res).error).toBeDefined();
  });

  it('keeps the text of an incomplete answer that was only streamed as deltas', () => {
    const sse = responsesSse([
      ['response.created', { response: { id: 'resp_1', status: 'in_progress', output: [] } }],
      ['response.output_item.added', { output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', content: [] } }],
      ['response.output_text.delta', { output_index: 0, item_id: 'msg_1', content_index: 0, delta: 'half' }],
      ['response.incomplete', { response: { id: 'resp_1', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] } }],
    ]);
    const body = json(translate(RESPONSES, CHAT, 200, sse, { contentType: 'text/event-stream' }));
    expect(body.choices[0]).toMatchObject({ message: { content: 'half' }, finish_reason: 'length' });
  });

  it('does not take a last event the stream never ended as delivered', () => {
    const sse = responsesSse([
      ['response.output_item.done', { output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'ok', annotations: [] }] } }],
    ]) + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [] } })}`;
    expect(translate(RESPONSES, CHAT, 200, sse, { contentType: 'text/event-stream' }).statusCode).toBe(502);
  });

  it('collapses a Chat seller\'s stream', () => {
    const chunk = (delta: Record<string, unknown>, finish: string | null = null, usage?: unknown) => `data: ${JSON.stringify({ id: 'chatcmpl-9', object: 'chat.completion.chunk', created: 5, model: 'example-model', choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`;
    const sse = chunk({ role: 'assistant', content: 'Hel' }) + chunk({ content: 'lo' })
      + chunk({ tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'f', arguments: '{"x"' } }] })
      + chunk({ tool_calls: [{ index: 0, function: { arguments: ':1}' } }] })
      + chunk({}, 'tool_calls', { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 }) + 'data: [DONE]\n\n';
    const body = json(translate(CHAT, MESSAGES, 200, sse, { contentType: 'text/event-stream' }));
    expect(body.content).toEqual([{ type: 'text', text: 'Hello', citations: null }, { type: 'tool_use', id: 'call_a', name: 'f', input: { x: 1 } }]);
    expect(body.stop_reason).toBe('tool_use');
    expect(body.usage).toMatchObject({ input_tokens: 2, output_tokens: 3 });
  });

  it('collapses a Messages seller\'s stream', () => {
    const ev = (type: string, data: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    const sse = ev('message_start', { message: { id: 'msg_9', type: 'message', role: 'assistant', model: 'example-model', content: [], usage: { input_tokens: 4, output_tokens: 0 } } })
      + ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      + ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Hi there' } })
      + ev('content_block_stop', { index: 0 })
      + ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 6 } })
      + ev('message_stop', {});
    const body = json(translate(MESSAGES, CHAT, 200, sse, { contentType: 'text/event-stream' }));
    expect(body.choices[0]).toMatchObject({ message: { content: 'Hi there' }, finish_reason: 'stop' });
    expect(body.usage).toMatchObject({ prompt_tokens: 4, completion_tokens: 6 });
  });

  it('takes a Messages stream that never ended as cut', () => {
    const ev = (type: string, data: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    const sse = ev('message_start', { message: { id: 'msg_9', type: 'message', role: 'assistant', model: 'example-model', content: [], usage: { input_tokens: 4, output_tokens: 0 } } })
      + ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      + ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Hi' } });
    expect(translate(MESSAGES, CHAT, 200, sse, { contentType: 'text/event-stream' }).statusCode).toBe(502);
  });
});

describe('tool calls a client could act on (AS3, AB3, FA3, FA4)', () => {
  it('never hands on a call whose arguments are not whole JSON when nothing cut it', () => {
    const res = translate(CHAT, MESSAGES, 200, chatAnswer({ tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'rm', arguments: '{"path":"/tm' } }] }, 'tool_calls'));
    expect(res.statusCode).toBe(502);
  });

  it('reads a Responses call marked incomplete as cut', () => {
    const body = json(translate(RESPONSES, MESSAGES, 200, {
      id: 'resp_1', object: 'response', status: 'completed', model: 'example-model',
      output: [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'rm', arguments: '{"path":"/tm', status: 'incomplete' }],
      usage: { input_tokens: 1, output_tokens: 2 },
    }));
    expect(body.stop_reason).toBe('max_tokens');
  });

  it('says a tool was called when the seller called one but said stop, and not when it said tool_calls with none (FA3)', () => {
    const called = json(translate(CHAT, MESSAGES, 200, chatAnswer({ tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'f', arguments: '{}' } }] }, 'stop')));
    expect(called.stop_reason).toBe('tool_use');
    const none = json(translate(CHAT, MESSAGES, 200, chatAnswer({ content: 'Done.' }, 'tool_calls')));
    expect(none.stop_reason).toBe('end_turn');
    const chat = json(translate(MESSAGES, CHAT, 200, { id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'x' }], stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 } }));
    expect(chat.choices[0].finish_reason).toBe('stop');
  });

  it('makes up call ids no other answer shares (FA4)', () => {
    const idless = (id: string) => chatAnswer({ tool_calls: [{ type: 'function', function: { name: 'f', arguments: '{}' } }] }, 'tool_calls', { id });
    const first = json(translate(CHAT, MESSAGES, 200, idless('chatcmpl-a'))).content[0].id;
    const second = json(translate(CHAT, MESSAGES, 200, idless('chatcmpl-b'))).content[0].id;
    expect(first).not.toBe(second);
  });
});

describe('Messages usage across compaction (AB10b, money path)', () => {
  it('counts every sampling iteration the request was billed for', () => {
    const usage = extractUsage({ usage: {
      input_tokens: 23_000, output_tokens: 1_000,
      iterations: [{ type: 'compaction', input_tokens: 180_000, output_tokens: 3_500 }, { type: 'message', input_tokens: 23_000, output_tokens: 1_000 }],
    } });
    expect(usage).toMatchObject({ inputTokens: 203_000, outputTokens: 4_500, freshInputTokens: 203_000 });
  });

  it('counts the top-level usage alone when no compaction ran', () => {
    const usage = extractUsage({ usage: { input_tokens: 10, output_tokens: 2, iterations: [{ type: 'message', input_tokens: 10, output_tokens: 2 }] } });
    expect(usage).toMatchObject({ inputTokens: 10, outputTokens: 2 });
  });
});

describe('the error a client is told (FA8, FA15a, FA15d, AB19, AS31)', () => {
  it('names a timeout a timeout', () => {
    expect(json(translate(CHAT, MESSAGES, 408, { error: { message: 'Request timed out' } })).error.type).toBe('timeout_error');
  });

  it('gives a typeless OpenAI error the type its status means', () => {
    expect(json(translate(MESSAGES, CHAT, 429, { message: 'Slow down' })).error.type).toBe('rate_limit_exceeded');
    expect(json(translate(MESSAGES, RESPONSES, 401, { message: 'Bad key' })).error.type).toBe('authentication_error');
  });

  it('keeps a failed Responses answer\'s code beside a type its status gives, and blames the request for a context overflow', () => {
    const failed = (code: string) => ({ id: 'resp_1', object: 'response', status: 'failed', error: { code, message: 'No.' }, output: [] });
    const image = translate(RESPONSES, CHAT, 200, failed('invalid_image'));
    expect(image.statusCode).toBe(400);
    expect(json(image).error).toEqual({ type: 'invalid_request_error', code: 'invalid_image', message: 'No.', param: null });
    expect(translate(RESPONSES, MESSAGES, 200, failed('context_length_exceeded')).statusCode).toBe(400);
  });

  it('keeps the type, code and param a Chat seller gave', () => {
    const body = json(translate(CHAT, RESPONSES, 200, { error: { message: 'Bad', type: 'invalid_request_error', code: 'bad_value', param: 'temperature' } }));
    expect(body.error).toMatchObject({ type: 'invalid_request_error', code: 'bad_value', param: 'temperature' });
  });
});
