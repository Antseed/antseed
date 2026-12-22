import { describe, expect, it } from 'vitest';
import { transformRequest } from '../src/request-transform.js';
import { transformResponse } from '../src/response-transform.js';
import { createStreamingAdapter, type ServiceApiStreamTransformOptions } from '../src/stream-transform.js';
import type { ServiceApiProtocol } from '../src/types.js';
import { parseSseBuffer } from '../src/utils.js';

// What a Codex (Responses) or Claude Code (Messages) client meets when a Chat Completions seller answers it.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

type Json = Record<string, any>;

const CHAT = 'openai-chat-completions' satisfies ServiceApiProtocol;
const MESSAGES = 'anthropic-messages' satisfies ServiceApiProtocol;
const RESPONSES = 'openai-responses' satisfies ServiceApiProtocol;

const chunk = (delta: Json, finishReason: string | null = null): string =>
  `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', model: 'm', choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
const toolStart = (name: string, args = ''): Json => ({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name, arguments: args } }] });

const events = (text: string): Json[] => parseSseBuffer(text).events.filter((event) => event.data !== '[DONE]').map((event) => JSON.parse(event.data) as Json);

function open(options: Partial<ServiceApiStreamTransformOptions> & { to: ServiceApiProtocol }) {
  const adapter = createStreamingAdapter({ from: CHAT, fallbackModel: 'm', ...options })!;
  const feed = (text: string, done = false): Json[] =>
    events(adapter.adaptChunk({ requestId: 'r', data: encoder.encode(text), done }).map((part) => decoder.decode(part.data)).join(''));
  return { adapter, feed };
}

function stream(to: ServiceApiProtocol, frames: string[], options: Partial<ServiceApiStreamTransformOptions> = {}): Json[] {
  const { feed } = open({ to, ...options });
  return [...frames.flatMap((frame) => feed(frame)), ...feed('data: [DONE]\n\n', true)];
}

function buffered(to: ServiceApiProtocol, message: Json, options: Partial<ServiceApiStreamTransformOptions> & { streamRequested?: boolean } = {}): string {
  const response = {
    requestId: 'r',
    statusCode: 200,
    headers: { 'content-type': 'application/json' },
    body: encoder.encode(JSON.stringify({ id: 'chatcmpl-1', model: 'm', choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }] })),
  };
  return decoder.decode(transformResponse(response, { from: CHAT, to, fallbackModel: 'm', ...options })!.body);
}

const streamedText = (out: Json[]): string =>
  out.map((event) => (event.type === 'response.output_text.delta' ? event.delta : event.delta?.text) ?? '').join('');

describe('a closing think tag a chat seller leaks at the start of its answer', () => {
  const thoughts = chunk({ role: 'assistant', reasoning_content: 'I should rerun them.' });
  const run = { id: 'call_1', type: 'function', function: { name: 'run', arguments: '{}' } };
  const itemTypes = (response: Json): string[] => response.output.map((item: Json) => item.type);

  for (const tag of ['</mm:think>', '</think>']) {
    it(`is removed when the seller sent the reasoning apart, however the deltas cut it: ${tag}`, () => {
      const text = `${tag}Now let me rerun the tests.`;
      for (const to of [RESPONSES, MESSAGES]) {
        for (let cut = 0; cut <= text.length; cut++) {
          const frames = [text.slice(0, cut), text.slice(cut)].map((content) => chunk({ content }));
          expect(streamedText(stream(to, [thoughts, ...frames, chunk({}, 'stop')]))).toBe('Now let me rerun the tests.');
        }
      }
      const message = { role: 'assistant', reasoning_content: 'Hm.', content: `${tag}Done.` };
      expect(JSON.parse(buffered(RESPONSES, message)).output_text).toBe('Done.');
      expect(JSON.parse(buffered(MESSAGES, message)).content).toEqual([{ type: 'text', text: 'Done.' }]);
    });

    it(`leaves no message beside a tool call, before or after it: ${tag}`, () => {
      const call = chunk({ tool_calls: [{ index: 0, ...run }] });
      for (const frames of [[chunk({ content: tag }), call], [chunk({ content: tag }), chunk({ content: '\n' }), call], [call, chunk({ content: tag })]]) {
        expect(itemTypes(stream(RESPONSES, [...frames, chunk({}, 'tool_calls')]).at(-1)!.response)).toEqual(['function_call']);
      }
      expect(itemTypes(JSON.parse(buffered(RESPONSES, { role: 'assistant', content: tag, tool_calls: [run] })))).toEqual(['function_call']);
    });
  }

  it('is removed from text that comes in one delta with a tool call, and the text stays before the call', () => {
    const text = '</think>Checking now.';
    const out = stream(RESPONSES, [chunk({ content: text, tool_calls: [{ index: 0, ...run }] }), chunk({}, 'tool_calls')]);
    expect(streamedText(out)).toBe('Checking now.');
    expect(itemTypes(out.at(-1)!.response)).toEqual(['message', 'function_call']);
    expect(JSON.parse(buffered(RESPONSES, { role: 'assistant', content: text, tool_calls: [run] })).output_text).toBe('Checking now.');
  });

  it.each(['</think>', '</mm:think>', '</think> closes a block.'])('is the answer when the seller sent no reasoning and no tool call: %j', (text) => {
    for (const deltas of [[text], [...text]]) {
      const out = stream(RESPONSES, [...deltas.map((content) => chunk({ content })), chunk({}, 'stop')]);
      expect(out.at(-1)).toMatchObject({ type: 'response.completed', response: { output_text: text } });
      expect(streamedText(stream(MESSAGES, [...deltas.map((content) => chunk({ content })), chunk({}, 'stop')]))).toBe(text);
    }
    expect(JSON.parse(buffered(RESPONSES, { role: 'assistant', content: text })).output_text).toBe(text);
  });

  it.each(['</think>', '</mm:think>', '</think>\n', '</think> \n\n'])('is the answer when nothing follows it, whatever the seller reasoned: %j', (text) => {
    for (const deltas of [[text], [...text]]) {
      const frames = [thoughts, ...deltas.map((content) => chunk({ content })), chunk({}, 'stop')];
      expect(stream(RESPONSES, frames).at(-1)).toMatchObject({ type: 'response.completed', response: { output_text: text } });
      expect(streamedText(stream(MESSAGES, frames))).toBe(text);
    }
    const message = { role: 'assistant', reasoning_content: 'Hm.', content: text };
    expect(JSON.parse(buffered(RESPONSES, message)).output_text).toBe(text);
    expect(JSON.parse(buffered(MESSAGES, message)).content).toEqual([{ type: 'text', text }]);
  });

  it.each(['<', '</thi', '</thinking>Hi', 'Use </think> to close.', '<think>a</think>b', '```\n</think>\n```'])(
    'any other text stays: %j', (text) => {
      expect(streamedText(stream(RESPONSES, [thoughts, ...[...text].map((content) => chunk({ content })), chunk({}, 'stop')]))).toBe(text);
      expect(JSON.parse(buffered(RESPONSES, { role: 'assistant', reasoning_content: 'Hm.', content: text })).output_text).toBe(text);
    });

  it('text held as a possible tag comes out before the tool call that follows it', () => {
    const out = stream(RESPONSES, [chunk({ content: '<' }), chunk(toolStart('run', '{}')), chunk({}, 'tool_calls')]);
    expect(itemTypes(out.at(-1)!.response)).toEqual(['message', 'function_call']);
  });
});

describe('the keep-alive of a translated stream', () => {
  it('is response.in_progress for a Responses client, in sequence, only between the start and the end', () => {
    const { adapter, feed } = open({ to: RESPONSES });
    expect(adapter.keepAlive()).toBeNull();
    // Some sellers name the role, then say nothing until a whole tool call is ready.
    const [created] = feed(chunk({ role: 'assistant', content: '' }));
    expect(created!.type).toBe('response.created');
    const [alive] = events(decoder.decode(adapter.keepAlive()!));
    expect(alive).toMatchObject({ type: 'response.in_progress', sequence_number: created!.sequence_number + 1, response: { id: created!.response.id, status: 'in_progress', output: [] } });
    const next = feed(chunk(toolStart('run', '{}')));
    expect(next[0]).toMatchObject({ type: 'response.output_item.added', sequence_number: alive!.sequence_number + 1 });
    feed(chunk({}, 'tool_calls'));
    feed('data: [DONE]\n\n', true);
    expect(adapter.keepAlive()).toBeNull();
  });

  it('never makes the stream start under the requested alias when the role frame names no model', () => {
    const roleOnly = `data: ${JSON.stringify({ id: 'chatcmpl-1', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`;
    const responses = stream(RESPONSES, [roleOnly, chunk({ content: 'Hi' }), chunk({}, 'stop')], { fallbackModel: 'alias' });
    for (const event of [responses[0]!, responses.at(-1)!]) expect(event.response).toMatchObject({ id: 'chatcmpl-1', model: 'm' });
    const messages = stream(MESSAGES, [roleOnly, chunk({ content: 'Hi' }), chunk({}, 'stop')], { fallbackModel: 'alias' });
    expect(messages[0]!.message).toMatchObject({ id: 'chatcmpl-1', model: 'm' });
    // A seller that never names one: the requested model stands in.
    const unnamed = stream(RESPONSES, [chunk({ content: 'Hi' }).replace('"model":"m",', ''), chunk({}, 'stop').replace('"model":"m",', '')], { fallbackModel: 'alias' });
    expect(unnamed.at(-1)!.response.model).toBe('alias');
  });

  it('is a ping for a Messages client, and nothing for a Chat Completions client', () => {
    const messages = open({ to: MESSAGES });
    expect(messages.adapter.keepAlive()).toBeNull();
    messages.feed(chunk({ role: 'assistant' }));
    expect(decoder.decode(messages.adapter.keepAlive()!)).toBe('event: ping\ndata: {"type":"ping"}\n\n');

    const chat = createStreamingAdapter({ from: MESSAGES, to: CHAT, fallbackModel: 'm' })!;
    chat.adaptChunk({ requestId: 'r', data: encoder.encode('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"m"}}\n\n'), done: false });
    expect(chat.keepAlive()).toBeNull();
  });
});

describe('the functions of a Responses namespace tool, for a seller of another protocol', () => {
  const fn = (name: string, description = `Does ${name}.`): Json => ({ type: 'function', name, description, parameters: { type: 'object', properties: {} } });
  const namespace = (name: string, tools: Json[]): Json => ({ type: 'namespace', name, description: 'A group.', tools });

  function send(tools: Json[], input: unknown = 'hi', to: ServiceApiProtocol = CHAT, toolChoice?: Json) {
    const result = transformRequest({
      requestId: 'r', method: 'POST', path: '/v1/responses', headers: { 'content-type': 'application/json' },
      body: encoder.encode(JSON.stringify({ model: 'm', stream: true, input, tools, tool_choice: toolChoice })),
    }, { from: RESPONSES, to })!;
    return { ...result, body: JSON.parse(decoder.decode(result.request.body)) as Json };
  }
  const names = (body: Json): string[] => (body.tools ?? []).map((tool: Json) => tool.function?.name ?? tool.name);

  it('reach it as plain functions, and hosted tools stay out', () => {
    const tools = [fn('exec_command'), namespace('multi_agent_v1', [fn('spawn_agent'), fn('wait_agent')]), { type: 'web_search' }, fn('get_goal')];
    expect(names(send(tools).body)).toEqual(['exec_command', 'spawn_agent', 'wait_agent', 'get_goal']);
    expect(names(send(tools, 'hi', MESSAGES).body)).toEqual(['exec_command', 'spawn_agent', 'wait_agent', 'get_goal']);
    expect(send([{ type: 'web_search' }]).body.tools).toBeUndefined();
  });

  it('get their namespace in front when another tool has the name, within 64 characters, each name once', () => {
    const long = 'n'.repeat(70);
    const { body, namespacedTools } = send([namespace('mcp__a', [fn('search')]), namespace('mcp__b', [fn('search')]), namespace(long, [fn('search'), fn('search')]), fn('search')]);
    const sent = names(body);
    expect(sent.slice(0, 2)).toEqual(['mcp__a__search', 'mcp__b__search']);
    expect(sent[2]).toBe(`${'n'.repeat(56)}__search`);
    expect(sent.slice(3)).toEqual(['search']);
    expect(namespacedTools!.get('mcp__b__search')).toEqual({ namespace: 'mcp__b', name: 'search' });
    expect(namespacedTools!.has('search')).toBe(false);
  });

  it('all reach it when their names collide twice', () => {
    const own = 'f'.repeat(64);
    const { body, namespacedTools } = send([
      fn('search'), fn('docs__search'), fn(own), namespace('docs', [fn('search'), fn('search'), fn(own)]),
    ]);
    expect(names(body)).toEqual(['search', 'docs__search', own, 'docs__search_2', `${'f'.repeat(62)}_2`]);
    expect([...namespacedTools!.values()]).toEqual([{ namespace: 'docs', name: 'search' }, { namespace: 'docs', name: own }]);
  });

  it.each([
    ['a 64-character name in two namespaces', [namespace('mcp__a', [fn('f'.repeat(64))]), namespace('mcp__b', [fn('f'.repeat(64))])]],
    ['two namespaces that differ only in the part cut off', [fn('search'), ...['prod_', 'staging_'].map((start) => namespace(start + 'x'.repeat(55), [fn('search')]))]],
    ['a plain function named like the prefixed one', [fn('search'), fn('mcp__search'), namespace('mcp', [fn('search')])]],
  ])('each keep a name of their own: %s', (_case, tools) => {
    const { body, namespacedTools } = send(tools);
    const sent = names(body);
    expect(sent).toHaveLength(tools.flatMap((tool) => tool.tools ?? [tool]).length);
    expect(new Set(sent).size).toBe(sent.length);
    for (const name of sent) expect(name.length).toBeLessThanOrEqual(64);
    expect([...namespacedTools!.values()]).toEqual(tools.flatMap((tool) => (tool.tools ?? []).map((inner: Json) => ({ namespace: tool.name, name: inner.name }))));
  });

  it('stay out when the namespace has no name', () => {
    expect(names(send([fn('open'), namespace('', [fn('search')])]).body)).toEqual(['open']);
  });

  it('can be forced by name and namespace', () => {
    const tools = [fn('search'), namespace('docs', [fn('search'), fn('open')])];
    const forced = (choice: Json, to: ServiceApiProtocol) => send(tools, 'hi', to, { type: 'function', ...choice }).body.tool_choice;
    for (const [choice, name] of [
      [{ namespace: 'docs', name: 'search' }, 'docs__search'], [{ namespace: 'docs', name: 'open' }, 'open'], [{ name: 'search' }, 'search'],
    ] as Array<[Json, string]>) {
      expect(forced(choice, CHAT)).toEqual({ type: 'function', function: { name } });
      expect(forced(choice, MESSAGES)).toEqual({ type: 'tool', name });
    }
  });

  it('have earlier calls sent under the name the tool has now', () => {
    const call = (extra: Json): Json => ({ type: 'function_call', call_id: 'call_1', arguments: '{}', ...extra });
    const sentName = (tools: Json[], item: Json): string =>
      send(tools, [item, { type: 'function_call_output', call_id: 'call_1', output: 'ok' }]).body.messages[0].tool_calls[0].function.name;
    const b = call({ name: 'search', namespace: 'mcp__b' });
    expect(sentName([fn('search'), namespace('mcp__b', [fn('search')])], b)).toBe('mcp__b__search');
    expect(sentName([fn('open')], b)).toBe('search');
  });

  it.each([
    ['its namespace is gone, a plain function has its name', { name: 'search', namespace: 'docs' }, [fn('search')], 'docs__search'],
    ['its namespace is gone, another one has its name', { name: 'search', namespace: 'docs' }, [namespace('mcp', [fn('search')])], 'docs__search'],
    ['its namespace is gone, plain functions have both names', { name: 'search', namespace: 'docs' }, [fn('search'), fn('docs__search')], 'docs__search_2'],
    ['the plain function is gone, a namespace has its name', { name: 'search' }, [namespace('docs', [fn('search')])], 'search_2'],
  ])('never share a name with an earlier call to a tool that is gone: %s', (_case, called, tools, name) => {
    const history = [{ type: 'function_call', call_id: 'call_1', arguments: '{}', ...called }, { type: 'function_call_output', call_id: 'call_1', output: 'ok' }];
    const active = names(send(tools).body);
    expect(active).not.toContain(name);

    const chat = send(tools, history).body;
    expect(chat.messages[0].tool_calls[0]).toMatchObject({ id: 'call_1', function: { name } });
    expect(chat.messages[1]).toMatchObject({ role: 'tool', tool_call_id: 'call_1', content: 'ok' });
    expect(names(chat)).toEqual(active);

    const messages = send(tools, history, MESSAGES).body;
    const blocks = messages.messages.flatMap((message: Json) => message.content);
    expect(blocks.find((block: Json) => block.type === 'tool_use')).toMatchObject({ id: 'call_1', name });
    expect(blocks.find((block: Json) => block.type === 'tool_result')).toMatchObject({ tool_use_id: 'call_1' });
    expect(names(messages)).toEqual(active);
  });

  it('come back with their own name and namespace, streamed and buffered', () => {
    const { namespacedTools } = send([fn('search'), namespace('mcp__b', [fn('search')])]);
    const expected = { type: 'function_call', call_id: 'call_1', name: 'search', namespace: 'mcp__b' };

    const out = stream(RESPONSES, [chunk(toolStart('mcp__b__search', '{}')), chunk({}, 'tool_calls')], { namespacedTools });
    const items = out.filter((event) => event.type.startsWith('response.output_item.')).map((event) => event.item);
    expect(items).toHaveLength(2);
    for (const item of [...items, ...out.at(-1)!.response.output]) expect(item).toMatchObject(expected);
    expect(out.find((event) => event.type === 'response.function_call_arguments.done')!.name).toBe('search');

    const message = { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'mcp__b__search', arguments: '{}' } }] };
    expect(JSON.parse(buffered(RESPONSES, message, { namespacedTools })).output[0]).toMatchObject(expected);
    const asStream = events(buffered(RESPONSES, message, { namespacedTools, streamRequested: true }));
    expect(asStream.find((event) => event.type === 'response.output_item.done')!.item).toMatchObject(expected);
  });

  it('leave a call to a plain function without a namespace', () => {
    const { namespacedTools } = send([fn('search'), namespace('mcp__b', [fn('search')])]);
    const out = stream(RESPONSES, [chunk(toolStart('search', '{}')), chunk({}, 'tool_calls')], { namespacedTools });
    expect(out.at(-1)!.response.output[0]).toMatchObject({ name: 'search' });
    expect(out.at(-1)!.response.output[0]).not.toHaveProperty('namespace');
  });
});
