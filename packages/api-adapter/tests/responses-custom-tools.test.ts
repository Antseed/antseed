import { describe, expect, it } from 'vitest';
import { transformRequest } from '../src/request-transform.js';
import { transformResponse } from '../src/response-transform.js';
import { createStreamingAdapter } from '../src/stream-transform.js';
import { sseEvents } from './chat-stream-support.js';

// Codex sends some tools as Responses `custom` tools (apply_patch, with a Lark grammar): the model writes their
// input as plain text, and the call comes back as a `custom_tool_call` with an `input` string. A Chat Completions
// or Messages seller knows only functions, so such a tool goes there as a function of one string, `input`.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

type Json = Record<string, any>;

const GRAMMAR = 'start: begin_patch hunk+ end_patch\nbegin_patch: "*** Begin Patch" LF\nend_patch: "*** End Patch" LF?';
const APPLY_PATCH: Json = {
  type: 'custom',
  name: 'apply_patch',
  description: 'Use the `apply_patch` tool to edit files.',
  format: { type: 'grammar', syntax: 'lark', definition: GRAMMAR },
};
const fn = (name: string): Json => ({ type: 'function', name, description: `Does ${name}.`, parameters: { type: 'object', properties: {} } });
const TOOLS: Json[] = [fn('exec_command'), APPLY_PATCH, { type: 'web_search', external_web_access: false }];

const PATCH = '*** Begin Patch\n*** Add File: a.txt\n+say "hi" \\ é 😀\n*** End Patch\n';

const request = (extra: Json = {}): Json => ({ model: 'example-model', stream: true, input: 'Fix it.', tools: TOOLS, tool_choice: 'auto', ...extra });

function translate(body: Json, to: 'openai-chat-completions' | 'anthropic-messages' = 'openai-chat-completions') {
  const result = transformRequest(
    { requestId: 'r', method: 'POST', path: '/v1/responses', headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(body)) },
    { from: 'openai-responses', to },
  )!;
  return { ...result, sent: JSON.parse(decoder.decode(result.request.body)) as Json };
}

const INPUT_SCHEMA = {
  type: 'object',
  properties: { input: { type: 'string', description: expect.any(String) } },
  required: ['input'],
  additionalProperties: false,
};

describe('a Responses custom tool sent to a seller without custom tools', () => {
  it('becomes a chat function of one string, input, whose description carries the grammar', () => {
    const { sent, namespacedTools } = translate(request());
    expect(sent.tools.map((tool: Json) => tool.function.name)).toEqual(['exec_command', 'apply_patch']);
    const tool = sent.tools[1];
    expect(tool).toEqual({ type: 'function', function: { name: 'apply_patch', description: expect.any(String), parameters: INPUT_SCHEMA } });
    expect(tool.function.description).toContain('Use the `apply_patch` tool to edit files.');
    expect(tool.function.description).toContain('lark');
    expect(tool.function.description).toContain(GRAMMAR);
    expect(namespacedTools).toEqual({ apply_patch: { name: 'apply_patch', custom: true } });
  });

  it('becomes a Messages tool of one string, input', () => {
    const { sent } = translate(request(), 'anthropic-messages');
    const tool = sent.tools.find((candidate: Json) => candidate.name === 'apply_patch');
    expect(tool).toMatchObject({ name: 'apply_patch', input_schema: INPUT_SCHEMA });
    expect(tool.description).toContain(GRAMMAR);
    expect(sent.tools.map((candidate: Json) => candidate.name)).not.toContain('web_search');
  });

  it('says the input is free-form text when the tool has a text format or none', () => {
    for (const format of [{ type: 'text' }, undefined]) {
      const { sent } = translate(request({ tools: [{ type: 'custom', name: 'note', ...(format ? { format } : {}) }] }));
      expect(sent.tools).toEqual([{ type: 'function', function: { name: 'note', description: expect.stringContaining('free-form text'), parameters: INPUT_SCHEMA } }]);
    }
  });

  it('names a custom tool in a namespace like a namespace function, and maps it back with its namespace', () => {
    const { sent, namespacedTools } = translate(request({ tools: [{ type: 'namespace', name: 'edit', description: 'Edits.', tools: [APPLY_PATCH] }] }));
    expect(sent.tools.map((tool: Json) => tool.function.name)).toEqual(['apply_patch']);
    expect(namespacedTools).toEqual({ apply_patch: { namespace: 'edit', name: 'apply_patch', custom: true } });
  });

  it('gives a custom tool whose name a function has a name of its own', () => {
    const { sent, namespacedTools } = translate(request({ tools: [fn('apply_patch'), APPLY_PATCH] }));
    expect(sent.tools.map((tool: Json) => tool.function.name)).toEqual(['apply_patch', 'apply_patch_2']);
    expect(namespacedTools).toEqual({ apply_patch_2: { name: 'apply_patch', custom: true } });
  });

  it('maps a tool_choice naming the custom tool to its function', () => {
    expect(translate(request({ tool_choice: { type: 'custom', name: 'apply_patch' } })).sent.tool_choice)
      .toEqual({ type: 'function', function: { name: 'apply_patch' } });
    expect(translate(request({ tool_choice: { type: 'custom', name: 'apply_patch' } }), 'anthropic-messages').sent.tool_choice)
      .toEqual({ type: 'tool', name: 'apply_patch' });
  });

  it('sends a custom tool call and its output in the history as a function call and its result', () => {
    const input = [
      { role: 'user', content: 'Fix it.' },
      { type: 'custom_tool_call', id: 'ctc_1', call_id: 'call_p', name: 'apply_patch', input: PATCH, status: 'completed' },
      { type: 'custom_tool_call_output', call_id: 'call_p', output: 'Done.' },
    ];
    const chat = translate(request({ input })).sent;
    expect(chat.messages.slice(1)).toEqual([
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_p', type: 'function', function: { name: 'apply_patch', arguments: JSON.stringify({ input: PATCH }) } }] },
      { role: 'tool', tool_call_id: 'call_p', content: 'Done.' },
    ]);

    const messages = translate(request({ input }), 'anthropic-messages').sent.messages;
    expect(messages[1].content).toEqual([expect.objectContaining({ type: 'tool_use', id: 'call_p', name: 'apply_patch', input: { input: PATCH } })]);
    expect(messages[2].content).toEqual([expect.objectContaining({ type: 'tool_result', tool_use_id: 'call_p', content: 'Done.' })]);
  });

  it('sends a namespaced custom call in the history under the flat name its tool has', () => {
    const chat = translate(request({
      tools: [fn('apply_patch'), { type: 'namespace', name: 'edit', description: 'Edits.', tools: [APPLY_PATCH] }],
      input: [
        { role: 'user', content: 'Fix it.' },
        { type: 'custom_tool_call', call_id: 'call_p', namespace: 'edit', name: 'apply_patch', input: PATCH },
        { type: 'custom_tool_call_output', call_id: 'call_p', output: 'Done.' },
      ],
    })).sent;
    expect(chat.messages[1].tool_calls[0].function.name).toBe('edit__apply_patch');
  });

  it('gives a history call to a custom tool no longer offered a name no offered function has', () => {
    const chat = translate(request({
      tools: [fn('apply_patch')],
      input: [
        { role: 'user', content: 'Fix it.' },
        { type: 'custom_tool_call', call_id: 'call_p', name: 'apply_patch', input: PATCH },
        { type: 'custom_tool_call_output', call_id: 'call_p', output: 'Done.' },
      ],
    })).sent;
    expect(chat.messages[1].tool_calls[0].function.name).toBe('apply_patch_2');
    expect(chat.tools.map((tool: Json) => tool.function.name)).toEqual(['apply_patch']);
  });
});

const CUSTOM_CALL = { type: 'custom_tool_call', id: 'ctc_call_p', call_id: 'call_p', name: 'apply_patch', input: PATCH, status: 'completed' };

const customCallsOf = (items: Json[]): Json[] => items.filter((item) => item.type === 'custom_tool_call');

describe('a seller\'s call to a custom tool, returned to a Responses client', () => {
  const { namespacedTools } = translate(request());
  const chatAnswer = {
    id: 'chatcmpl-c',
    object: 'chat.completion',
    model: 'm',
    choices: [{
      index: 0,
      message: { role: 'assistant', content: null, tool_calls: [
        { id: 'call_e', type: 'function', function: { name: 'exec_command', arguments: '{}' } },
        { id: 'call_p', type: 'function', function: { name: 'apply_patch', arguments: JSON.stringify({ input: PATCH }) } },
      ] },
      finish_reason: 'tool_calls',
    }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  };
  const buffered = (streamRequested: boolean) => transformResponse(
    { requestId: 'r', statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(chatAnswer)) },
    { from: 'openai-chat-completions', to: 'openai-responses', streamRequested, namespacedTools },
  )!;

  it('is a custom_tool_call with the input as plain text in a buffered answer', () => {
    const answer = JSON.parse(decoder.decode(buffered(false).body)) as Json;
    expect(answer.output.map((item: Json) => item.type)).toEqual(['function_call', 'custom_tool_call']);
    expect(customCallsOf(answer.output)).toEqual([CUSTOM_CALL]);
  });

  it('is a custom_tool_call with its input events in a buffered answer sent as a stream', () => {
    const events = sseEvents(decoder.decode(buffered(true).body));
    expect(customCallsOf(events.filter((e) => e.event === 'response.output_item.done').map((e) => e.data.item))).toEqual([CUSTOM_CALL]);
    const done = events.find((e) => e.event === 'response.custom_tool_call_input.done')!.data;
    expect(done).toMatchObject({ item_id: 'ctc_call_p', input: PATCH });
    expect(events.filter((e) => e.event === 'response.function_call_arguments.done').map((e) => e.data.name)).toEqual(['exec_command']);
  });

  it('is an incomplete custom_tool_call with the input written so far when the answer was cut in it', () => {
    const cut = {
      ...chatAnswer,
      choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [
        { id: 'call_p', type: 'function', function: { name: 'apply_patch', arguments: '{"input":"*** Begin Patch\\n*** Add File: a.txt\\n+say \\"hi' } },
      ] }, finish_reason: 'length' }],
    };
    const answer = JSON.parse(decoder.decode(transformResponse(
      { requestId: 'r', statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(cut)) },
      { from: 'openai-chat-completions', to: 'openai-responses', namespacedTools },
    )!.body)) as Json;
    expect(answer.status).toBe('incomplete');
    expect(answer.output).toEqual([{ ...CUSTOM_CALL, input: '*** Begin Patch\n*** Add File: a.txt\n+say "hi', status: 'incomplete' }]);
  });

  it('is a custom_tool_call from a Messages seller\'s tool_use', () => {
    const messagesAnswer = {
      id: 'msg_c', type: 'message', role: 'assistant', model: 'm',
      content: [{ type: 'tool_use', id: 'call_p', name: 'apply_patch', input: { input: PATCH } }],
      stop_reason: 'tool_use',
      usage: { input_tokens: 1, output_tokens: 1 },
    };
    const answer = JSON.parse(decoder.decode(transformResponse(
      { requestId: 'r', statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(messagesAnswer)) },
      { from: 'anthropic-messages', to: 'openai-responses', namespacedTools },
    )!.body)) as Json;
    expect(answer.output).toEqual([CUSTOM_CALL]);
  });

  it('streams a custom_tool_call: its input arrives as plain-text deltas, never as function arguments', () => {
    const adapter = createStreamingAdapter({ from: 'openai-chat-completions', to: 'openai-responses', namespacedTools })!;
    const frame = (delta: Json, finish: string | null = null) => `data: ${JSON.stringify({ id: 'chatcmpl-c', model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    let sse = '';
    const feed = (data: string, done = false) => {
      for (const out of adapter.adaptChunk({ requestId: 'r', data: encoder.encode(data), done })) sse += decoder.decode(out.data);
    };
    const args = JSON.stringify({ input: PATCH });
    feed(frame({ role: 'assistant' }));
    feed(frame({ tool_calls: [{ index: 0, id: 'call_p', type: 'function', function: { name: 'apply_patch', arguments: '' } }] }));
    // Split the JSON arguments at every character, so escapes and surrogate pairs arrive in pieces.
    for (const piece of args) feed(frame({ tool_calls: [{ index: 0, function: { arguments: piece } }] }));
    feed(frame({}, 'tool_calls'));
    feed('data: [DONE]\n\n', true);

    const events = sseEvents(sse);
    const added = events.filter((e) => e.event === 'response.output_item.added').map((e) => e.data.item);
    expect(added).toEqual([{ type: 'custom_tool_call', id: 'ctc_call_p', call_id: 'call_p', name: 'apply_patch', input: '', status: 'in_progress' }]);
    expect(events.some((e) => String(e.event).startsWith('response.function_call_arguments'))).toBe(false);
    const deltas = events.filter((e) => e.event === 'response.custom_tool_call_input.delta');
    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.every((e) => e.data.item_id === 'ctc_call_p' && e.data.output_index === 0)).toBe(true);
    expect(deltas.map((e) => e.data.delta).join('')).toBe(PATCH);
    expect(events.find((e) => e.event === 'response.custom_tool_call_input.done')!.data).toMatchObject({ item_id: 'ctc_call_p', output_index: 0, input: PATCH });
    expect(events.find((e) => e.event === 'response.output_item.done')!.data.item).toEqual(CUSTOM_CALL);
    expect(customCallsOf(events.find((e) => e.event === 'response.completed')!.data.response.output)).toEqual([CUSTOM_CALL]);
  });

  it('streams a namespaced custom call back with its namespace', () => {
    const { namespacedTools: map } = translate(request({ tools: [{ type: 'namespace', name: 'edit', description: 'Edits.', tools: [APPLY_PATCH] }] }));
    const adapter = createStreamingAdapter({ from: 'openai-chat-completions', to: 'openai-responses', namespacedTools: map })!;
    const frame = (delta: Json, finish: string | null = null) => `data: ${JSON.stringify({ id: 'chatcmpl-c', model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    let sse = '';
    for (const data of [
      frame({ role: 'assistant' }),
      frame({ tool_calls: [{ index: 0, id: 'call_p', type: 'function', function: { name: 'apply_patch', arguments: JSON.stringify({ input: PATCH }) } }] }),
      frame({}, 'tool_calls'),
    ]) for (const out of adapter.adaptChunk({ requestId: 'r', data: encoder.encode(data), done: false })) sse += decoder.decode(out.data);
    for (const out of adapter.adaptChunk({ requestId: 'r', data: encoder.encode('data: [DONE]\n\n'), done: true })) sse += decoder.decode(out.data);
    const item = sseEvents(sse).find((e) => e.event === 'response.output_item.done')!.data.item;
    expect(item).toEqual({ ...CUSTOM_CALL, namespace: 'edit' });
  });
});

describe('a custom tool call beside other output, returned to a Responses client', () => {
  const { namespacedTools } = translate(request());
  const messagesAnswer = (content: Json[]): Json => ({
    id: 'msg_c', type: 'message', role: 'assistant', model: 'm', content, stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 },
  });
  const bufferedFromMessages = (answer: Json): Json => JSON.parse(decoder.decode(transformResponse(
    { requestId: 'r', statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(answer)) },
    { from: 'anthropic-messages', to: 'openai-responses', namespacedTools },
  )!.body)) as Json;
  const streamFromMessages = (blocks: Json[]): ReturnType<typeof sseEvents> => {
    const adapter = createStreamingAdapter({ from: 'anthropic-messages', to: 'openai-responses', namespacedTools })!;
    const event = (name: string, data: Json) => `event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`;
    let sse = '';
    const feed = (data: string, done = false) => {
      for (const out of adapter.adaptChunk({ requestId: 'r', data: encoder.encode(data), done })) sse += decoder.decode(out.data);
    };
    feed(event('message_start', { message: { id: 'msg_c', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } }));
    blocks.forEach((block, index) => {
      if (block.type === 'text') {
        feed(event('content_block_start', { index, content_block: { type: 'text', text: '' } }));
        feed(event('content_block_delta', { index, delta: { type: 'text_delta', text: block.text } }));
      } else {
        feed(event('content_block_start', { index, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } }));
        feed(event('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } }));
      }
      feed(event('content_block_stop', { index }));
    });
    feed(event('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 1 } }));
    feed(event('message_stop', {}), true);
    return sseEvents(sse);
  };
  const twoCalls = [
    { type: 'tool_use', id: 'call_p', name: 'apply_patch', input: { input: PATCH } },
    { type: 'tool_use', id: 'call_p', name: 'apply_patch', input: { input: 'second' } },
  ];
  const distinct = (values: unknown[]) => expect(new Set(values).size).toBe(values.length);

  it('gives two custom calls that repeat one id distinct call ids and item ids in a buffered answer', () => {
    const calls = customCallsOf(bufferedFromMessages(messagesAnswer(twoCalls)).output);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual(CUSTOM_CALL);
    distinct(calls.map((call) => call.call_id));
    distinct(calls.map((call) => call.id));
    expect(calls.every((call) => String(call.id).startsWith('ctc_'))).toBe(true);
  });

  it('gives two streamed custom calls that repeat one id distinct ids, the same in every event of a call', () => {
    const events = streamFromMessages(twoCalls);
    const added = events.filter((e) => e.event === 'response.output_item.added').map((e) => e.data.item);
    const done = events.filter((e) => e.event === 'response.output_item.done').map((e) => e.data.item);
    expect(added.map((item) => item.type)).toEqual(['custom_tool_call', 'custom_tool_call']);
    distinct(added.map((item) => item.call_id));
    distinct(added.map((item) => item.id));
    expect(added.every((item) => String(item.id).startsWith('ctc_'))).toBe(true);
    expect(done.map((item) => [item.id, item.call_id])).toEqual(added.map((item) => [item.id, item.call_id]));
    const inputDone = events.filter((e) => e.event === 'response.custom_tool_call_input.done').map((e) => e.data.item_id);
    expect(inputDone).toEqual(added.map((item) => item.id));
    const deltaIds = new Set(events.filter((e) => e.event === 'response.custom_tool_call_input.delta').map((e) => e.data.item_id));
    expect([...deltaIds]).toEqual(added.map((item) => item.id));
    const final = customCallsOf(events.find((e) => e.event === 'response.completed')!.data.response.output);
    expect(final.map((item) => [item.id, item.call_id])).toEqual(added.map((item) => [item.id, item.call_id]));
  });

  it('keeps text written after a custom call in its own message, after the call, in a buffered answer', () => {
    const answer = bufferedFromMessages(messagesAnswer([
      { type: 'text', text: 'Patching.' },
      { type: 'tool_use', id: 'call_p', name: 'apply_patch', input: { input: PATCH } },
      { type: 'text', text: 'Then checking.' },
    ]));
    expect(answer.output.map((item: Json) => item.type)).toEqual(['message', 'custom_tool_call', 'message']);
    expect(answer.output[0].content[0].text).toBe('Patching.');
    expect(answer.output[1]).toEqual(CUSTOM_CALL);
    expect(answer.output[2].content[0].text).toBe('Then checking.');
  });

  it('keeps text streamed after a custom call in its own message, after the call', () => {
    const events = streamFromMessages([
      { type: 'text', text: 'Patching.' },
      { type: 'tool_use', id: 'call_p', name: 'apply_patch', input: { input: PATCH } },
      { type: 'text', text: 'Then checking.' },
    ]);
    const output = events.find((e) => e.event === 'response.completed')!.data.response.output as Json[];
    expect(output.map((item) => item.type)).toEqual(['message', 'custom_tool_call', 'message']);
    expect(output[1]).toEqual(CUSTOM_CALL);
    expect(output[2].content[0].text).toBe('Then checking.');
  });
});

describe('custom tool input that is not a JSON object (FA11a)', () => {
  it('reaches the client as the raw text the seller wrote', async () => {
    const { customToolInput } = await import('../src/utils.js');
    expect(customToolInput('*** Begin Patch\n*** End Patch')).toBe('*** Begin Patch\n*** End Patch');
    expect(customToolInput('"quoted text"')).toBe('quoted text');
    expect(customToolInput('{"input":"x"}')).toBe('x');
  });
});
