import { describe, expect, it } from 'vitest';
import { transformResponse } from '../src/response-transform.js';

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
