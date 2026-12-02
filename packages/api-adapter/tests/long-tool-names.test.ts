import { describe, expect, it } from 'vitest';
import { transformRequest } from '../src/request-transform.js';
import { transformResponse } from '../src/response-transform.js';
import { createStreamingAdapter } from '../src/stream-transform.js';
import type { ServiceApiProtocol } from '../src/types.js';
import { sseEvents } from './chat-stream-support.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
type Json = Record<string, any>;

// A Messages tool name may have 128 characters; an OpenAI function name 64.
const LONG = `mcp__${'example_server_'.repeat(5)}lookup_customer_record_by_identifier`;
const LONG_TWIN = `${LONG.slice(0, 70)}_other_tool_with_the_same_start_and_more`;

const messagesRequest = {
  model: 'example-model',
  max_tokens: 1024,
  tools: [
    { name: LONG, description: 'Looks up a record.', input_schema: { type: 'object', properties: { id: { type: 'string' } } } },
    { name: LONG_TWIN, input_schema: { type: 'object', properties: {} } },
    { name: 'short_tool', input_schema: { type: 'object', properties: {} } },
  ],
  tool_choice: { type: 'tool', name: LONG },
  messages: [
    { role: 'user', content: 'Find record 7.' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: LONG, input: { id: '7' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'Not found.' }] },
  ],
};

function translateRequest(to: ServiceApiProtocol) {
  const result = transformRequest(
    { requestId: 'r', method: 'POST', path: '/v1/messages', headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(messagesRequest)) },
    { from: 'anthropic-messages', to },
  )!;
  return { result, body: JSON.parse(decoder.decode(result.request.body)) as Json };
}

const VALID_OPENAI_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

describe('a Messages tool whose name is longer than an OpenAI function name may be', () => {
  it('reaches a Chat seller under a short name of its own, everywhere the request names it', () => {
    const { body } = translateRequest('openai-chat-completions');
    const names: string[] = body.tools.map((tool: Json) => tool.function.name);
    for (const name of names) expect(name).toMatch(VALID_OPENAI_NAME);
    expect(new Set(names).size).toBe(3);
    expect(names[2]).toBe('short_tool');
    expect(body.tool_choice).toEqual({ type: 'function', function: { name: names[0] } });
    const history = body.messages.find((message: Json) => Array.isArray(message.tool_calls));
    expect(history.tool_calls[0].function.name).toBe(names[0]);
  });

  it('reaches a Responses seller under a short name too', () => {
    const { body } = translateRequest('openai-responses');
    for (const tool of body.tools) expect(tool.name).toMatch(VALID_OPENAI_NAME);
    expect(body.input.find((item: Json) => item.type === 'function_call').name).toBe(body.tools[0].name);
  });

  it('comes back to the Messages client under its own name in a JSON answer', () => {
    const { result, body } = translateRequest('openai-chat-completions');
    const shortName = body.tools[0].function.name;
    const answer = transformResponse({
      requestId: 'r', statusCode: 200, headers: { 'content-type': 'application/json' },
      body: encoder.encode(JSON.stringify({
        id: 'chatcmpl-1', object: 'chat.completion', model: 'example-model',
        choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: shortName, arguments: '{"id":"8"}' } }] }, finish_reason: 'tool_calls' }],
      })),
    }, { from: 'openai-chat-completions', to: 'anthropic-messages', namespacedTools: result.namespacedTools })!;
    const content = (JSON.parse(decoder.decode(answer.body)) as Json).content;
    expect(content).toEqual([{ type: 'tool_use', id: 'call_1', name: LONG, input: { id: '8' } }]);
  });

  it('comes back to the Messages client under its own name in a stream', () => {
    const { result, body } = translateRequest('openai-chat-completions');
    const shortName = body.tools[0].function.name;
    const adapter = createStreamingAdapter({ from: 'openai-chat-completions', to: 'anthropic-messages', namespacedTools: result.namespacedTools })!;
    const frame = (delta: Json, finish: string | null = null) => `data: ${JSON.stringify({ id: 'chatcmpl-1', model: 'example-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    const sse = frame({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: shortName, arguments: '{"id":"8"}' } }] })
      + frame({}, 'tool_calls') + 'data: [DONE]\n\n';
    let out = '';
    for (const piece of adapter.adaptChunk({ requestId: 'r', data: encoder.encode(sse), done: true })) out += decoder.decode(piece.data);
    const start = sseEvents(out).find((event) => event.event === 'content_block_start');
    expect(start?.data.content_block.name).toBe(LONG);
  });

  it('leaves a request whose names all fit as it was', () => {
    const result = transformRequest(
      { requestId: 'r', method: 'POST', path: '/v1/messages', headers: {}, body: encoder.encode(JSON.stringify({ ...messagesRequest, tools: [messagesRequest.tools[2]], tool_choice: undefined, messages: [messagesRequest.messages[0]] })) },
      { from: 'anthropic-messages', to: 'openai-chat-completions' },
    )!;
    expect(result.namespacedTools).toEqual({});
  });
});
