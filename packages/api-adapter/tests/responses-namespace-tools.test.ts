import { describe, expect, it } from 'vitest';
import { transformRequest } from '../src/request-transform.js';
import { transformResponse } from '../src/response-transform.js';
import { createStreamingAdapter } from '../src/stream-transform.js';
import { sseEvents } from './chat-stream-support.js';

// Codex groups some function tools in a `namespace` tool and expects their calls back with the tool's own
// name and a `namespace` field. A Chat Completions seller knows only flat functions.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

type Json = Record<string, any>;

const fn = (name: string): Json => ({ type: 'function', name, description: `Does ${name}.`, strict: false, parameters: { type: 'object', properties: {} } });

// The tools Codex 0.172 sends: seven functions, one namespace of five, and the hosted web search.
const CODEX_TOOLS: Json[] = [
  fn('exec_command'), fn('write_stdin'), fn('request_user_input'), fn('view_image'),
  {
    type: 'namespace',
    name: 'multi_agent_v1',
    description: 'Tools for spawning and managing sub-agents.',
    tools: [fn('close_agent'), fn('resume_agent'), fn('send_input'), fn('spawn_agent'), fn('wait_agent')],
  },
  fn('get_goal'), fn('create_goal'), fn('update_goal'),
  { type: 'web_search', external_web_access: false },
];

function translate(body: Json) {
  const result = transformRequest(
    { requestId: 'r', method: 'POST', path: '/v1/responses', headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(body)) },
    { from: 'openai-responses', to: 'openai-chat-completions' },
  )!;
  return { ...result, chat: JSON.parse(decoder.decode(result.request.body)) as Json };
}

const toolNames = (chat: Json): string[] => (chat.tools ?? []).map((tool: Json) => tool.function.name);

const request = (tools: Json[], extra: Json = {}): Json => ({ model: 'example-model', stream: true, input: 'Start a helper.', tools, tool_choice: 'auto', ...extra });

describe('Responses tools sent to a chat seller', () => {
  it('flattens a namespace\'s functions into chat functions under their own names, where the namespace was', () => {
    const { chat } = translate(request(CODEX_TOOLS, { parallel_tool_calls: true }));
    expect(toolNames(chat)).toEqual([
      'exec_command', 'write_stdin', 'request_user_input', 'view_image',
      'close_agent', 'resume_agent', 'send_input', 'spawn_agent', 'wait_agent',
      'get_goal', 'create_goal', 'update_goal',
    ]);
    expect(chat.tools.find((tool: Json) => tool.function.name === 'spawn_agent')).toEqual({
      type: 'function',
      // The namespace's description has no field of its own in Chat: it comes first in each of its functions'.
      // The client's strict flag is kept, as every API has one.
      function: { name: 'spawn_agent', description: 'Tools for spawning and managing sub-agents.\n\nDoes spawn_agent.', parameters: { type: 'object', properties: {} }, strict: false },
    });
    expect(chat.tools.find((tool: Json) => tool.function.name === 'exec_command').function.description).toBe('Does exec_command.');
    expect(chat.tool_choice).toBe('auto');
  });

  it('forwards parallel_tool_calls, true or false, only with tools', () => {
    expect(translate(request(CODEX_TOOLS, { parallel_tool_calls: true })).chat.parallel_tool_calls).toBe(true);
    expect(translate(request(CODEX_TOOLS, { parallel_tool_calls: false })).chat.parallel_tool_calls).toBe(false);
    expect(translate(request(CODEX_TOOLS)).chat).not.toHaveProperty('parallel_tool_calls');
    expect(translate(request([], { parallel_tool_calls: true })).chat).not.toHaveProperty('parallel_tool_calls');
  });

  it('drops hosted tools a chat seller cannot run, and sends no tool fields when only they were offered', () => {
    const hosted = [
      { type: 'web_search', external_web_access: false },
      { type: 'web_search_preview' },
      { type: 'file_search', vector_store_ids: ['vs_1'] },
      { type: 'code_interpreter', container: { type: 'auto' } },
      { type: 'image_generation' },
      { type: 'computer_use_preview', display_width: 1, display_height: 1, environment: 'browser' },
      { type: 'mcp', server_label: 'docs', server_url: 'https://example.com/mcp' },
      { type: 'local_shell' },
    ];
    const { chat } = translate(request(hosted, { parallel_tool_calls: true }));
    expect(chat).not.toHaveProperty('tools');
    expect(chat).not.toHaveProperty('tool_choice');
    expect(chat).not.toHaveProperty('parallel_tool_calls');

    expect(toolNames(translate(request(CODEX_TOOLS)).chat)).not.toContain('web_search');
  });

  it('names a namespace function after its namespace when a plain tool or an earlier namespace has its name', () => {
    const tools = [
      fn('spawn_agent'),
      { type: 'namespace', name: 'multi_agent_v1', description: 'Agents.', tools: [fn('spawn_agent'), fn('wait_agent')] },
      { type: 'namespace', name: 'multi_agent_v2', description: 'Agents again.', tools: [fn('wait_agent')] },
    ];
    const { chat, namespacedTools } = translate(request(tools));
    expect(toolNames(chat)).toEqual(['spawn_agent', 'multi_agent_v1__spawn_agent', 'wait_agent', 'multi_agent_v2__wait_agent']);
    expect(namespacedTools).toEqual({
      multi_agent_v1__spawn_agent: { namespace: 'multi_agent_v1', name: 'spawn_agent' },
      wait_agent: { namespace: 'multi_agent_v1', name: 'wait_agent' },
      multi_agent_v2__wait_agent: { namespace: 'multi_agent_v2', name: 'wait_agent' },
    });
  });

  it('keeps a renamed namespace function within the 64 characters a function name may have', () => {
    const long = (label: string) => `mcp__${label.repeat(25)}__`;
    const tools = [
      fn('search'),
      { type: 'namespace', name: long('ab'), description: 'One.', tools: [fn('search')] },
      { type: 'namespace', name: long('cb'), description: 'Two.', tools: [fn('search')] },
    ];
    const { chat, namespacedTools } = translate(request(tools));
    const names = toolNames(chat);
    expect(names.map((name) => name.length <= 64)).toEqual([true, true, true]);
    expect(new Set(names).size).toBe(3);
    expect(names.slice(1).map((name) => /search(_2)?$/.test(name))).toEqual([true, true]);
    expect(names.slice(1).map((name) => namespacedTools[name])).toEqual([
      { namespace: long('ab'), name: 'search' },
      { namespace: long('cb'), name: 'search' },
    ]);
  });

  it('gives two long names that only differ in the part cut off a numbered suffix, and maps each back', () => {
    const tools = [
      fn('search'),
      { type: 'namespace', name: `a${'x'.repeat(70)}`, description: 'One.', tools: [fn('search')] },
      { type: 'namespace', name: `b${'x'.repeat(70)}`, description: 'Two.', tools: [fn('search')] },
    ];
    const { chat, namespacedTools } = translate(request(tools));
    const [, first, second] = toolNames(chat);
    expect(first!.length).toBeLessThanOrEqual(64);
    expect(second!.length).toBeLessThanOrEqual(64);
    expect(first!.endsWith('__search')).toBe(true);
    expect(second!.endsWith('__search_2')).toBe(true);
    expect(namespacedTools[first!]).toEqual({ namespace: `a${'x'.repeat(70)}`, name: 'search' });
    expect(namespacedTools[second!]).toEqual({ namespace: `b${'x'.repeat(70)}`, name: 'search' });
  });

  it('gives a namespace function a flat name Chat Completions and Messages accept, and maps each call back', () => {
    // Responses lets a namespace function's name have dots and run to 128 characters, and a namespace's name
    // anything; a Chat Completions function name is letters, digits, `_` and `-`, at most 64, and Messages the same.
    const valid = /^[a-zA-Z0-9_-]{1,64}$/;
    const longName = `fetch.${'record'.repeat(15)}`;
    const tools = [
      fn('read'),
      { type: 'namespace', name: 'mcp.server/v1', description: 'Files.', tools: [fn('read')] },
      { type: 'namespace', name: 'crm', description: 'Customers.', tools: [fn('get.user'), fn(longName)] },
    ];
    for (const to of ['openai-chat-completions', 'anthropic-messages'] as const) {
      const result = transformRequest(
        { requestId: 'r', method: 'POST', path: '/v1/responses', headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(request(tools))) },
        { from: 'openai-responses', to },
      )!;
      const body = JSON.parse(decoder.decode(result.request.body)) as Json;
      const names: string[] = body.tools.map((tool: Json) => (to === 'anthropic-messages' ? tool.name : tool.function.name));
      expect({ to, invalid: names.filter((name) => !valid.test(name)) }).toEqual({ to, invalid: [] });
      expect(new Set(names).size).toBe(4);
      expect(names[0]).toBe('read');
      expect(names.slice(1).map((name) => result.namespacedTools[name])).toEqual([
        { namespace: 'mcp.server/v1', name: 'read' },
        { namespace: 'crm', name: 'get.user' },
        { namespace: 'crm', name: longName },
      ]);
      if (to !== 'openai-chat-completions') continue;
      // The seller calls the flat names; the client gets each call back under the tool's own name and namespace.
      const answer = {
        id: 'chatcmpl-n', object: 'chat.completion', model: 'm',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: null, tool_calls: names.map((name, i) => ({ id: `call_${i}`, type: 'function', function: { name, arguments: '{}' } })) },
          finish_reason: 'tool_calls',
        }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      };
      const back = JSON.parse(decoder.decode(transformResponse(
        { requestId: 'r', statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(answer)) },
        { from: 'openai-chat-completions', to: 'openai-responses', namespacedTools: result.namespacedTools },
      )!.body)) as Json;
      expect(back.output.map((item: Json) => ({ name: item.name, ...(item.namespace ? { namespace: item.namespace } : {}) }))).toEqual([
        { name: 'read' },
        { name: 'read', namespace: 'mcp.server/v1' },
        { name: 'get.user', namespace: 'crm' },
        { name: longName, namespace: 'crm' },
      ]);
    }
  });

  it('maps back a namespace function named like an Object.prototype member', () => {
    const { namespacedTools } = translate(request([{ type: 'namespace', name: 'ns', description: 'Odd.', tools: [fn('__proto__'), fn('constructor')] }]));
    expect(Object.keys(namespacedTools)).toEqual(['__proto__', 'constructor']);
    expect(Object.hasOwn(namespacedTools, '__proto__')).toBe(true);
    expect(namespacedTools['__proto__']).toEqual({ namespace: 'ns', name: '__proto__' });
  });

  it('sends an earlier namespace call in the history under the name its tool has in this request', () => {
    const tools = [fn('spawn_agent'), { type: 'namespace', name: 'multi_agent_v1', description: 'Agents.', tools: [fn('spawn_agent'), fn('wait_agent')] }];
    const { chat } = translate(request(tools, {
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Start a helper.' }] },
        { type: 'function_call', call_id: 'call_1', name: 'spawn_agent', namespace: 'multi_agent_v1', arguments: '{"message":"hi"}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'agent-1' },
        { type: 'function_call', call_id: 'call_2', name: 'wait_agent', namespace: 'multi_agent_v1', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_2', output: 'done' },
        { type: 'function_call', call_id: 'call_3', name: 'spawn_agent', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_3', output: 'plain' },
      ],
    }));
    const calls = chat.messages.flatMap((message: Json) => message.tool_calls ?? []).map((call: Json) => call.function.name);
    expect(calls).toEqual(['multi_agent_v1__spawn_agent', 'wait_agent', 'spawn_agent']);
  });

  it('forces the flattened function when tool_choice names a namespace function', () => {
    const tools = [fn('spawn_agent'), { type: 'namespace', name: 'multi_agent_v1', description: 'Agents.', tools: [fn('spawn_agent'), fn('wait_agent')] }];
    const forced = (choice: Json) => translate(request(tools, { tool_choice: choice })).chat.tool_choice;
    expect(forced({ type: 'function', name: 'spawn_agent', namespace: 'multi_agent_v1' })).toEqual({ type: 'function', function: { name: 'multi_agent_v1__spawn_agent' } });
    expect(forced({ type: 'function', name: 'wait_agent', namespace: 'multi_agent_v1' })).toEqual({ type: 'function', function: { name: 'wait_agent' } });
    expect(forced({ type: 'function', name: 'spawn_agent' })).toEqual({ type: 'function', function: { name: 'spawn_agent' } });
  });

  it('keeps an earlier call to a namespace no longer offered apart from a live tool of the same flat name', () => {
    const { chat } = translate(request([fn('docs__lookup')], {
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Look it up.' }] },
        { type: 'function_call', call_id: 'call_1', name: 'lookup', namespace: 'docs', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'old result' },
        { type: 'function_call', call_id: 'call_2', name: 'lookup', namespace: 'docs', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_2', output: 'old result again' },
      ],
    }));
    const calls = chat.messages.flatMap((message: Json) => message.tool_calls ?? []).map((call: Json) => call.function.name);
    expect(calls).toEqual(['docs__lookup_2', 'docs__lookup_2']);
    expect(toolNames(chat)).toEqual(['docs__lookup']);
  });

  it('keeps a namespace function apart from a plain function the history called that is no longer offered', () => {
    const { chat, namespacedTools } = translate(request([{ type: 'namespace', name: 'docs', description: 'Docs.', tools: [fn('lookup')] }], {
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Look it up.' }] },
        { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'old result' },
      ],
    }));
    const calls = chat.messages.flatMap((message: Json) => message.tool_calls ?? []).map((call: Json) => call.function.name);
    // The old plain call keeps its name; the namespace function offered now takes another, and maps back.
    expect(calls).toEqual(['lookup']);
    expect(toolNames(chat)).toEqual(['docs__lookup']);
    expect(namespacedTools).toEqual({ docs__lookup: { namespace: 'docs', name: 'lookup' } });
  });

  it('keeps a retired namespace call apart from a plain function the history called', () => {
    const { chat } = translate(request([fn('exec_command')], {
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Look it up.' }] },
        { type: 'function_call', call_id: 'call_1', name: 'docs__lookup', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'plain result' },
        { type: 'function_call', call_id: 'call_2', name: 'lookup', namespace: 'docs', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_2', output: 'namespace result' },
      ],
    }));
    const calls = chat.messages.flatMap((message: Json) => message.tool_calls ?? []).map((call: Json) => call.function.name);
    expect(calls).toEqual(['docs__lookup', 'docs__lookup_2']);
  });

  it('maps nothing for a request without namespaces', () => {
    expect(translate(request([fn('exec_command')])).namespacedTools).toEqual({});
  });
});

// A chat seller's answer that calls a flattened namespace function, a plain one, or a name it was never given.
const COLLIDING_TOOLS = [fn('spawn_agent'), { type: 'namespace', name: 'multi_agent_v1', description: 'Agents.', tools: [fn('spawn_agent'), fn('wait_agent')] }];
const CALLS = [
  { id: 'call_1', name: 'multi_agent_v1__spawn_agent', arguments: '{"message":"hi"}' },
  { id: 'call_2', name: 'wait_agent', arguments: '{}' },
  { id: 'call_3', name: 'spawn_agent', arguments: '{}' },
  { id: 'call_4', name: 'unknown_tool', arguments: '{}' },
];
const EXPECTED_CALLS = [
  { call_id: 'call_1', name: 'spawn_agent', namespace: 'multi_agent_v1', arguments: '{"message":"hi"}' },
  { call_id: 'call_2', name: 'wait_agent', namespace: 'multi_agent_v1', arguments: '{}' },
  { call_id: 'call_3', name: 'spawn_agent', arguments: '{}' },
  { call_id: 'call_4', name: 'unknown_tool', arguments: '{}' },
];

const callsOf = (items: Json[]): Json[] => items
  .filter((item) => item.type === 'function_call')
  .map(({ call_id, name, namespace, arguments: args }) => ({ call_id, name, ...(namespace !== undefined ? { namespace } : {}), arguments: args }));

describe('a chat seller\'s calls to flattened namespace tools, returned to a Responses client', () => {
  const { namespacedTools } = translate(request(COLLIDING_TOOLS));

  it('carry the tool\'s own name and its namespace in a stream', () => {
    const adapter = createStreamingAdapter({ from: 'openai-chat-completions', to: 'openai-responses', namespacedTools })!;
    const frame = (delta: Json, finish: string | null = null) => `data: ${JSON.stringify({ id: 'chatcmpl-n', model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    let sse = '';
    const feed = (data: string, done = false) => {
      for (const out of adapter.adaptChunk({ requestId: 'r', data: encoder.encode(data), done })) sse += decoder.decode(out.data);
    };
    feed(frame({ role: 'assistant' }));
    for (const [index, call] of CALLS.entries()) {
      feed(frame({ tool_calls: [{ index, id: call.id, type: 'function', function: { name: call.name, arguments: '' } }] }));
      feed(frame({ tool_calls: [{ index, function: { arguments: call.arguments } }] }));
    }
    feed(frame({}, 'tool_calls'));
    feed('data: [DONE]\n\n', true);

    const events = sseEvents(sse);
    const added = events.filter((e) => e.event === 'response.output_item.added').map((e) => e.data.item);
    expect(callsOf(added).map(({ arguments: _a, ...call }) => call)).toEqual(EXPECTED_CALLS.map(({ arguments: _a, ...call }) => call));
    expect(callsOf(events.filter((e) => e.event === 'response.output_item.done').map((e) => e.data.item))).toEqual(EXPECTED_CALLS);
    const completed = events.find((e) => e.event === 'response.completed')!.data.response;
    expect(callsOf(completed.output)).toEqual(EXPECTED_CALLS);
    const argsDone = events.filter((e) => e.event === 'response.function_call_arguments.done').map((e) => e.data.name);
    expect(argsDone).toEqual(['spawn_agent', 'wait_agent', 'spawn_agent', 'unknown_tool']);
  });

  const chatAnswer = {
    id: 'chatcmpl-n',
    object: 'chat.completion',
    model: 'm',
    choices: [{
      index: 0,
      message: { role: 'assistant', content: null, tool_calls: CALLS.map((call) => ({ id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } })) },
      finish_reason: 'tool_calls',
    }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  };
  const buffered = (streamRequested: boolean) => transformResponse(
    { requestId: 'r', statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(chatAnswer)) },
    { from: 'openai-chat-completions', to: 'openai-responses', streamRequested, namespacedTools },
  )!;

  it('carry the tool\'s own name and its namespace in a buffered answer, sent as JSON or as a stream', () => {
    const answer = JSON.parse(decoder.decode(buffered(false).body)) as Json;
    expect(callsOf(answer.output)).toEqual(EXPECTED_CALLS);

    const events = sseEvents(decoder.decode(buffered(true).body));
    expect(callsOf(events.filter((e) => e.event === 'response.output_item.done').map((e) => e.data.item))).toEqual(EXPECTED_CALLS);
  });

  it('carry no namespace without a map', () => {
    const answer = JSON.parse(decoder.decode(transformResponse(
      { requestId: 'r', statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(chatAnswer)) },
      { from: 'openai-chat-completions', to: 'openai-responses' },
    )!.body)) as Json;
    expect(callsOf(answer.output).map((call) => call.name)).toEqual(CALLS.map((call) => call.name));
    expect(callsOf(answer.output).some((call) => 'namespace' in call)).toBe(false);
  });
});

describe('parallel_tool_calls from a Chat Completions client to a Responses seller', () => {
  it('is forwarded with the tools', () => {
    const result = transformRequest(
      {
        requestId: 'r', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' },
        body: encoder.encode(JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 'run', parameters: { type: 'object' } } }], parallel_tool_calls: false })),
      },
      { from: 'openai-chat-completions', to: 'openai-responses' },
    )!;
    expect(JSON.parse(decoder.decode(result.request.body)).parallel_tool_calls).toBe(false);
  });
});

describe('parallel_tool_calls and a Messages seller or client', () => {
  const toMessages = (extra: Json): Json => {
    const result = transformRequest(
      { requestId: 'r', method: 'POST', path: '/v1/responses', headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(request([fn('run')], extra))) },
      { from: 'openai-responses', to: 'anthropic-messages' },
    )!;
    return JSON.parse(decoder.decode(result.request.body)) as Json;
  };

  it('false becomes disable_parallel_tool_use on the Messages tool_choice, which none cannot carry', () => {
    expect(toMessages({ parallel_tool_calls: false }).tool_choice).toEqual({ type: 'auto', disable_parallel_tool_use: true });
    expect(toMessages({ parallel_tool_calls: false, tool_choice: 'required' }).tool_choice).toEqual({ type: 'any', disable_parallel_tool_use: true });
    expect(toMessages({ parallel_tool_calls: false, tool_choice: { type: 'function', name: 'run' } }).tool_choice).toEqual({ type: 'tool', name: 'run', disable_parallel_tool_use: true });
    expect(toMessages({ parallel_tool_calls: false, tool_choice: 'none' }).tool_choice).toEqual({ type: 'none' });
    expect(toMessages({ parallel_tool_calls: false, tool_choice: undefined }).tool_choice).toEqual({ type: 'auto', disable_parallel_tool_use: true });
  });

  it('true or unset leaves the Messages tool_choice as it was', () => {
    expect(toMessages({ parallel_tool_calls: true }).tool_choice).toEqual({ type: 'auto' });
    expect(toMessages({}).tool_choice).toEqual({ type: 'auto' });
  });

  it('a Messages client\'s disable_parallel_tool_use reaches a chat seller as parallel_tool_calls false', () => {
    const result = transformRequest(
      {
        requestId: 'r', method: 'POST', path: '/v1/messages', headers: { 'content-type': 'application/json' },
        body: encoder.encode(JSON.stringify({ model: 'm', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 'run', input_schema: { type: 'object' } }], tool_choice: { type: 'auto', disable_parallel_tool_use: true } })),
      },
      { from: 'anthropic-messages', to: 'openai-chat-completions' },
    )!;
    const chat = JSON.parse(decoder.decode(result.request.body)) as Json;
    expect(chat.parallel_tool_calls).toBe(false);
    expect(chat.tool_choice).toBe('auto');
  });
});

describe('a namespace\'s description', () => {
  it('reaches a chat seller in each of its functions\' descriptions', () => {
    const { chat } = translate(request([
      { type: 'namespace', name: 'files', description: 'Work on the user\'s files.', tools: [fn('read'), { type: 'function', name: 'list', parameters: { type: 'object', properties: {} } }] },
    ]));
    expect(chat.tools.map((tool: Json) => tool.function.description)).toEqual([
      'Work on the user\'s files.\n\nDoes read.',
      'Work on the user\'s files.',
    ]);
  });
});
