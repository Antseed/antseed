import { describe, expect, it } from 'vitest';
import { transformResponse } from '../src/response-transform.js';
import { transformRequest, withoutAdapterReasoningItems, withoutAdapterThinkingBlocks } from '../src/request-transform.js';

const encoder = new TextEncoder();

const chatAnswer = {
  id: 'chatcmpl-1', object: 'chat.completion', created: 1, model: 'example-model',
  choices: [{ index: 0, message: { role: 'assistant', content: 'Done.', refusal: null }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
};

/** A seller's headers, named in its own letter case, describing its own body. */
const sellerHeaders = { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': '231', 'X-Request-Id': 'abc' };

function translated(statusCode: number, body: unknown, streamRequested: boolean) {
  return transformResponse(
    { requestId: 'r', statusCode, headers: sellerHeaders, body: encoder.encode(JSON.stringify(body)) },
    { from: 'openai-chat-completions', to: 'anthropic-messages', streamRequested, fallbackModel: 'example-model' },
  )!;
}

describe('the headers of a body the adapter rewrote', () => {
  it.each([
    ['a JSON answer', 200, chatAnswer, false, 'application/json'],
    ['a stream built from a JSON answer', 200, chatAnswer, true, 'text/event-stream'],
    ['an error', 429, { error: { message: 'Slow down', type: 'rate_limit_error' } }, false, 'application/json'],
  ])('%s has one content type, its own, and no stale length', (_name, statusCode, body, streamRequested, type) => {
    const headers = translated(statusCode, body, streamRequested).headers;
    const contentTypes = Object.keys(headers).filter((name) => name.toLowerCase() === 'content-type');
    expect(contentTypes).toEqual(['content-type']);
    expect(headers['content-type']).toBe(type);
    expect(Object.keys(headers).some((name) => name.toLowerCase() === 'content-length')).toBe(false);
    expect(headers['X-Request-Id']).toBe('abc');
  });
});

describe('the headers of a request the adapter rewrote', () => {
  const clientHeaders = { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': '57', 'X-Trace': 't' };
  const body = encoder.encode(JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }));

  it('has one content type and no stale length after translation (AR33)', () => {
    const result = transformRequest({ requestId: 'r', method: 'POST', path: '/v1/chat/completions', headers: clientHeaders, body }, {
      from: 'openai-chat-completions', to: 'anthropic-messages',
    })!;
    const names = Object.keys(result.request.headers);
    expect(names.filter((name) => name.toLowerCase() === 'content-type')).toEqual(['content-type']);
    expect(result.request.headers['content-type']).toBe('application/json');
    expect(names.some((name) => name.toLowerCase() === 'content-length')).toBe(false);
    expect(result.request.headers['X-Trace']).toBe('t');
  });

  it('keeps a native Responses item_reference as the client wrote it (AR34)', () => {
    const native = encoder.encode(JSON.stringify({ model: 'm', input: [{ type: 'item_reference', id: 'call_beta' }, { role: 'user', content: 'next' }] }));
    const req = { requestId: 'r', method: 'POST', path: '/v1/responses', headers: { 'content-type': 'application/json', 'content-length': String(native.length) }, body: native };
    const result = transformRequest(req, { from: 'openai-responses', to: 'openai-responses' })!;
    expect(result.request).toBe(req);
  });

  it('gives a repaired same-protocol request its new length (AR34)', () => {
    const adapterReasoning = { type: 'reasoning', summary: [], encrypted_content: 'antseed.reasoning.v1:m#x' };
    const legacy = encoder.encode(JSON.stringify({ model: 'm', input: [{ role: 'user', content: 'q' }, adapterReasoning, { role: 'assistant', content: 'a' }, { role: 'user', content: 'next' }] }));
    const req = { requestId: 'r', method: 'POST', path: '/v1/responses', headers: { 'Content-Length': String(legacy.length) }, body: legacy };
    const result = transformRequest(req, { from: 'openai-responses', to: 'openai-responses' })!;
    expect(result.request.body).not.toEqual(legacy);
    expect(result.request.headers['Content-Length']).toBe(String(result.request.body.length));
  });
});

describe('adapter reasoning sent back to a native seller', () => {
  it('is found when the client escaped its tag in the JSON (AS23a)', () => {
    const escaped = `{"model":"m","input":[{"type":"reasoning","summary":[],"encrypted_content":"antseed\\u002ereasoning.v1:m#x"},{"role":"user","content":"hi"}]}`;
    const req = { requestId: 'r', method: 'POST', path: '/v1/responses', headers: {}, body: encoder.encode(escaped) };
    const stripped = JSON.parse(new TextDecoder().decode(withoutAdapterReasoningItems(req).body)) as { input: unknown[] };
    expect(stripped.input).toEqual([{ role: 'user', content: 'hi' }]);
    const thinking = `{"model":"m","max_tokens":5,"messages":[{"role":"user","content":"q"},{"role":"assistant","content":[{"type":"thinking","thinking":"t","signature":"antseed\\u002ereasoning.v1:m#x"},{"type":"text","text":"a"}]},{"role":"user","content":"b"}]}`;
    const messages = JSON.parse(new TextDecoder().decode(withoutAdapterThinkingBlocks({ ...req, path: '/v1/messages', body: encoder.encode(thinking) }).body)) as { messages: Array<{ content: unknown }> };
    expect(messages.messages[1]!.content).toEqual([{ type: 'text', text: 'a' }]);
  });
});

describe('a Messages client that omits its thinking display', () => {
  it('is not sent reasoning text (AB1)', () => {
    const body = encoder.encode(JSON.stringify({ model: 'm', max_tokens: 2048, thinking: { type: 'enabled', budget_tokens: 1024, display: 'omitted' }, messages: [{ role: 'user', content: 'hi' }] }));
    const result = transformRequest({ requestId: 'r', method: 'POST', path: '/v1/messages', headers: {}, body }, { from: 'anthropic-messages', to: 'openai-chat-completions' })!;
    expect(result.includeReasoning).toBe(false);
    const shown = encoder.encode(JSON.stringify({ model: 'm', max_tokens: 2048, thinking: { type: 'adaptive', display: 'summarized' }, messages: [{ role: 'user', content: 'hi' }] }));
    expect(transformRequest({ requestId: 'r', method: 'POST', path: '/v1/messages', headers: {}, body: shown }, { from: 'anthropic-messages', to: 'openai-chat-completions' })!.includeReasoning).toBe(true);
  });
});
