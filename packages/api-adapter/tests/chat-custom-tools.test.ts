import { describe, expect, it } from 'vitest';
import { transformRequest } from '../src/request-transform.js';
import { transformResponse } from '../src/response-transform.js';
import { createStreamingAdapter } from '../src/stream-transform.js';
import { untranslatableRequest } from '../src/untranslatable.js';
import type { ServiceApiProtocol } from '../src/types.js';
import { sseEvents } from './chat-stream-support.js';

// A Chat Completions client can define `custom` tools too (ChatCompletionCustomTool): the model writes their input
// as plain text, and calls come back as `{ type: 'custom', custom: { name, input } }`. A seller of another API gets
// such a tool as a function of one string, `input`, as a Responses custom tool goes to a Chat or Messages seller.

const encoder = new TextEncoder();
const decoder = new TextDecoder();
type Json = Record<string, any>;

const GRAMMAR = 'start: "*** Begin Patch" LF hunk+ "*** End Patch"';
const PATCH = '*** Begin Patch\n*** Add File: a.txt\n+say "hi"\n*** End Patch\n';
const APPLY_PATCH = { type: 'custom', custom: { name: 'apply_patch', description: 'Edit files.', format: { type: 'grammar', grammar: { syntax: 'lark', definition: GRAMMAR } } } };
const EXEC = { type: 'function', function: { name: 'exec_command', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } } };

const CHAT_REQUEST: Json = {
  model: 'example-model',
  messages: [
    { role: 'user', content: 'Fix it.' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'custom', custom: { name: 'apply_patch', input: PATCH } }] },
    { role: 'tool', tool_call_id: 'call_1', content: 'Done.' },
    { role: 'user', content: 'And again.' },
  ],
  tools: [EXEC, APPLY_PATCH],
  tool_choice: { type: 'custom', custom: { name: 'apply_patch' } },
};

const INPUT_SCHEMA = { type: 'object', properties: { input: { type: 'string', description: expect.any(String) } }, required: ['input'], additionalProperties: false };

function translate(to: ServiceApiProtocol, body: Json = CHAT_REQUEST) {
  const request = { requestId: 'r', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(body)) };
  expect(untranslatableRequest('openai-chat-completions', to, request)).toBeNull();
  const result = transformRequest(request, { from: 'openai-chat-completions', to })!;
  expect(result).not.toBeNull();
  return { ...result, sent: JSON.parse(decoder.decode(result.request.body)) as Json };
}

describe('a Chat Completions custom tool sent to a Responses or Messages seller', () => {
  it('reaches a Responses seller as a function of one string, input, forced by the tool choice, with its history call', () => {
    const { sent, namespacedTools } = translate('openai-responses');
    const tool = sent.tools.find((candidate: Json) => candidate.name === 'apply_patch');
    expect(tool).toMatchObject({ type: 'function', name: 'apply_patch', parameters: INPUT_SCHEMA });
    expect(tool.description).toContain('Edit files.');
    expect(tool.description).toContain(GRAMMAR);
    expect(sent.tool_choice).toEqual({ type: 'function', name: 'apply_patch' });
    const call = sent.input.find((item: Json) => item.type === 'function_call');
    expect(call).toMatchObject({ name: 'apply_patch' });
    expect(JSON.parse(call.arguments)).toEqual({ input: PATCH });
    expect(sent.input.find((item: Json) => item.type === 'function_call_output')).toMatchObject({ call_id: call.call_id, output: 'Done.' });
    expect(namespacedTools).toEqual({ apply_patch: { name: 'apply_patch', custom: true } });
  });

  it('reaches a Messages seller as a tool of one string, input, forced by the tool choice, with its history call', () => {
    const { sent } = translate('anthropic-messages');
    const tool = sent.tools.find((candidate: Json) => candidate.name === 'apply_patch');
    expect(tool).toMatchObject({ name: 'apply_patch', input_schema: INPUT_SCHEMA });
    expect(tool.description).toContain(GRAMMAR);
    expect(sent.tool_choice).toEqual({ type: 'tool', name: 'apply_patch' });
    const use = sent.messages.flatMap((message: Json) => message.content).find((block: Json) => block.type === 'tool_use');
    expect(use).toMatchObject({ type: 'tool_use', id: 'call_1', name: 'apply_patch', input: { input: PATCH } });
  });

  it('maps an allowed_tools entry naming the custom tool to its function', () => {
    const { sent } = translate('openai-responses', { ...CHAT_REQUEST, tool_choice: { type: 'allowed_tools', allowed_tools: { mode: 'auto', tools: [{ type: 'custom', custom: { name: 'apply_patch' } }] } } });
    expect(sent.tool_choice).toEqual({ type: 'allowed_tools', mode: 'auto', tools: [{ type: 'function', name: 'apply_patch' }] });
  });
});

describe('a seller\'s call to a Chat client\'s custom tool', () => {
  const { namespacedTools } = translate('openai-responses');
  const args = JSON.stringify({ input: PATCH });
  const responsesAnswer = {
    id: 'resp_1', object: 'response', model: 'example-model', status: 'completed',
    output: [{ type: 'function_call', id: 'fc_call_9', call_id: 'call_9', name: 'apply_patch', arguments: args, status: 'completed' }],
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  const messagesAnswer = {
    id: 'msg_1', type: 'message', role: 'assistant', model: 'example-model', stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id: 'toolu_9', name: 'apply_patch', input: { input: PATCH } }],
    usage: { input_tokens: 1, output_tokens: 1 },
  };

  it('reaches the Chat client as a custom call with the input as plain text, from a whole answer', () => {
    for (const [from, answer] of [['openai-responses', responsesAnswer], ['anthropic-messages', messagesAnswer]] as const) {
      const result = transformResponse(
        { requestId: 'r', statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(answer)) },
        { from, to: 'openai-chat-completions', fallbackModel: 'example-model', namespacedTools },
      )!;
      const call = (JSON.parse(decoder.decode(result.body)) as Json).choices[0].message.tool_calls[0];
      expect(call, from).toMatchObject({ type: 'custom', custom: { name: 'apply_patch', input: PATCH } });
      expect(call, from).not.toHaveProperty('function');
    }
  });

  it('reaches the Chat client as a custom call whose input streams as plain text', () => {
    const event = (type: string, data: Json): string => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    const item = { type: 'function_call', id: 'fc_call_9', call_id: 'call_9', name: 'apply_patch', arguments: '' };
    const frames = [
      event('response.created', { response: { id: 'resp_1', model: 'example-model', status: 'in_progress', output: [] } }),
      event('response.output_item.added', { output_index: 0, item }),
      ...[...args].map((ch) => event('response.function_call_arguments.delta', { output_index: 0, item_id: 'fc_call_9', delta: ch })),
      event('response.output_item.done', { output_index: 0, item: { ...item, arguments: args, status: 'completed' } }),
      event('response.completed', { response: { ...responsesAnswer } }),
    ];
    const adapter = createStreamingAdapter({ from: 'openai-responses', to: 'openai-chat-completions', fallbackModel: 'example-model', namespacedTools })!;
    let sse = '';
    for (const frame of frames) for (const out of adapter.adaptChunk({ requestId: 'r', data: encoder.encode(frame), done: false })) sse += decoder.decode(out.data);
    for (const out of adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true })) sse += decoder.decode(out.data);
    const calls = sseEvents(sse).flatMap((e) => e.data.choices?.[0]?.delta?.tool_calls ?? []) as Json[];
    expect(calls[0]).toMatchObject({ index: 0, type: 'custom', custom: { name: 'apply_patch' } });
    for (const call of calls) expect(call).not.toHaveProperty('function');
    expect(calls.map((call) => call.custom?.input ?? '').join('')).toBe(PATCH);
  });
});
