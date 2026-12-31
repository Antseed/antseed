import { describe, expect, it } from 'vitest';
import { toolChoiceRejection, transformRequest } from '../src/request-transform.js';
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
    it(`is removed when the seller sent reasoning and text follows it, the same buffered and streamed, however the deltas cut it: ${tag}`, () => {
      const answer = 'Now let me rerun the tests.';
      const text = tag + answer;
      const call = { tool_calls: [{ index: 0, ...run }] };
      for (const reasoned of [true, false]) {
        // Without reasoning nothing says that the tag was leaked: it is the model's own text.
        const said = reasoned ? answer : text;
        for (const called of [true, false]) {
          const types = called ? ['message', 'function_call'] : ['message'];
          const message = { role: 'assistant', content: text, ...(reasoned ? { reasoning_content: 'Hm.' } : {}), ...(called ? { tool_calls: [run] } : {}) };
          const whole = JSON.parse(buffered(RESPONSES, message));
          expect([whole.output_text, itemTypes(whole)]).toEqual([said, types]);
          expect(JSON.parse(buffered(MESSAGES, message)).content[0]).toEqual({ type: 'text', text: said });

          for (let cut = 0; cut <= text.length; cut++) {
            const [first, last] = [{ content: text.slice(0, cut) }, { content: text.slice(cut) }];
            // The call comes in a delta of its own, or in the one with the last of the text.
            for (const deltas of called ? [[first, last, call], [first, { ...last, ...call }]] : [[first, last]]) {
              const frames = [...(reasoned ? [thoughts] : []), ...deltas.map((delta) => chunk(delta)), chunk({}, called ? 'tool_calls' : 'stop')];
              const out = stream(RESPONSES, frames);
              expect([streamedText(out), itemTypes(out.at(-1)!.response)]).toEqual([said, types]);
              expect(streamedText(stream(MESSAGES, frames))).toBe(said);
            }
          }
        }
      }
    });

    it(`alone beside a tool call leaves no message after reasoning, and stays without it: ${tag}`, () => {
      const call = chunk({ tool_calls: [{ index: 0, ...run }] });
      for (const frames of [[chunk({ content: tag }), call], [chunk({ content: tag }), chunk({ content: '\n' }), call], [call, chunk({ content: tag })]]) {
        expect(itemTypes(stream(RESPONSES, [thoughts, ...frames, chunk({}, 'tool_calls')]).at(-1)!.response)).toEqual(['function_call']);
        expect(streamedText(stream(MESSAGES, [...frames, chunk({}, 'tool_calls')])).trimEnd()).toBe(tag);
      }
      const message = { role: 'assistant', content: tag, tool_calls: [run] };
      expect(itemTypes(JSON.parse(buffered(RESPONSES, { ...message, reasoning_content: 'Hm.' })))).toEqual(['function_call']);
      expect(JSON.parse(buffered(RESPONSES, message)).output_text).toBe(tag);
    });

    it(`is judged by the text after a tool call too, wherever the call cuts the answer: ${tag}`, () => {
      const call = chunk({ tool_calls: [{ index: 0, ...run }] });
      for (const [rest, reasoned, said] of [
        [' closes a block.', false, `${tag} closes a block.`], ['Done.', false, `${tag}Done.`],
        [' closes a block.', true, `${tag} closes a block.`], ['Done.', true, 'Done.'],
      ] as const) {
        const text = tag + rest;
        const message = { role: 'assistant', content: text, tool_calls: [run], ...(reasoned ? { reasoning_content: 'Hm.' } : {}) };
        expect(JSON.parse(buffered(RESPONSES, message)).output_text).toBe(said);
        for (let cut = 0; cut <= text.length; cut++) {
          const frames = [...(reasoned ? [thoughts] : []), chunk({ content: text.slice(0, cut) }), call, chunk({ content: text.slice(cut) }), chunk({}, 'tool_calls')];
          expect(stream(RESPONSES, frames).at(-1)!.response.output_text).toBe(said);
          expect(streamedText(stream(MESSAGES, frames))).toBe(said);
        }
      }
    });

    it(`stays in a refusal, and goes before one: ${tag}`, () => {
      for (const [content, refusal, said] of [['', `${tag}: I cannot.`, `${tag}: I cannot.`], [tag, 'I cannot.', 'I cannot.'], ['<', 'I cannot.', '<I cannot.']] as const) {
        const message = { role: 'assistant', reasoning_content: 'Hm.', content, refusal };
        expect(JSON.parse(buffered(RESPONSES, message)).output_text).toBe(said);
        expect(JSON.parse(buffered(MESSAGES, message)).content).toEqual([{ type: 'text', text: said }]);
        for (const frames of [[chunk({ content, refusal })], [chunk({ content }), ...[...refusal].map((part) => chunk({ refusal: part }))]]) {
          expect(streamedText(stream(RESPONSES, [thoughts, ...frames, chunk({}, 'stop')]))).toBe(said);
          expect(streamedText(stream(MESSAGES, [thoughts, ...frames, chunk({}, 'stop')]))).toBe(said);
        }
      }
    });
  }

  it.each(['</think>', '</mm:think>', '</think>\n', '</think> \n\n'])('is the answer when nothing follows it, whatever the seller reasoned: %j', (text) => {
    for (const reasoned of [true, false]) {
      for (const deltas of [[text], [...text]]) {
        const frames = [...(reasoned ? [thoughts] : []), ...deltas.map((content) => chunk({ content })), chunk({}, 'stop')];
        expect(stream(RESPONSES, frames).at(-1)).toMatchObject({ type: 'response.completed', response: { output_text: text } });
        expect(streamedText(stream(MESSAGES, frames))).toBe(text);
      }
      const message = { role: 'assistant', content: text, ...(reasoned ? { reasoning_content: 'Hm.' } : {}) };
      expect(JSON.parse(buffered(RESPONSES, message)).output_text).toBe(text);
      expect(JSON.parse(buffered(MESSAGES, message)).content).toEqual([{ type: 'text', text }]);
    }
  });

  it.each([
    '</think> closes a reasoning block.', '</mm:think>\tcloses one too.', '</think>: closes the reasoning block.', '</mm:think>: closes the reasoning block.',
    '</think>, like </mm:think>, closes one.', '</think>) ends it.', '</think>。', '</think>— the closing tag.',
  ])(
    'stays when a sentence goes on after it, even after reasoning: %j', (text) => {
      for (const deltas of [[text], [...text]]) {
        const frames = [thoughts, ...deltas.map((content) => chunk({ content })), chunk({}, 'stop')];
        expect(streamedText(stream(RESPONSES, frames))).toBe(text);
        expect(streamedText(stream(MESSAGES, frames))).toBe(text);
      }
      const message = { role: 'assistant', content: text, reasoning_content: 'Hm.' };
      expect(JSON.parse(buffered(RESPONSES, message)).output_text).toBe(text);
      expect(JSON.parse(buffered(MESSAGES, message)).content).toEqual([{ type: 'text', text }]);
    });

  it.each([
    ['a line break', { reasoning_content: 'Hm.' }, '</think>\n\nDone.', '\n\nDone.'],
    ['a space and a line break', { reasoning: 'Hm.' }, '</think> \nDone.', ' \nDone.'],
    ['Markdown', { reasoning_content: 'Hm.' }, '</think>**Done.**', '**Done.**'],
    ['a list', { reasoning_content: 'Hm.' }, '</think>- Done.', '- Done.'],
    ['text, after encrypted reasoning', { reasoning_content: 'opaque', reasoning_encrypted: true }, '</think>Done.', 'Done.'],
  ])('is removed before %s', (_case, reasoning, text, said) => {
    for (const deltas of [[text], [...text]]) {
      const frames = [chunk({ role: 'assistant', ...reasoning }), ...deltas.map((content) => chunk({ content })), chunk({}, 'stop')];
      expect(streamedText(stream(RESPONSES, frames))).toBe(said);
    }
    expect(JSON.parse(buffered(RESPONSES, { role: 'assistant', content: text, ...reasoning })).output_text).toBe(said);
  });

  it.each(['<', '</thi', '</thinking>Hi', 'Use </think> to close.', '<think>a</think>b', '```\n</think>\n```'])(
    'any other text stays: %j', (text) => {
      expect(streamedText(stream(RESPONSES, [thoughts, ...[...text].map((content) => chunk({ content })), chunk({}, 'stop')]))).toBe(text);
      expect(JSON.parse(buffered(RESPONSES, { role: 'assistant', reasoning_content: 'Hm.', content: text })).output_text).toBe(text);
    });

  it.each(['<', '</thi', '</think> closes.'])('text held as a possible tag after reasoning is kept whole, behind the tool call that came before the rest: %j', (text) => {
    const [held, rest] = [text.slice(0, 8), text.slice(8)];
    const out = stream(RESPONSES, [thoughts, chunk({ content: held }), chunk(toolStart('run', '{}')), chunk({ content: rest }), chunk({}, 'tool_calls')]);
    expect(itemTypes(out.at(-1)!.response)).toEqual(['function_call', 'message']);
    expect([streamedText(out), out.at(-1)!.response.output_text]).toEqual([text, text]);
  });

  it('keeps the tool call incomplete at the limit when a leaked closing tag after it is removed', () => {
    const call = chunk({ tool_calls: [{ index: 0, ...run }] });
    for (const frames of [
      [call, chunk({ content: '</think>' })],
      [chunk({ content: '</think>' }), call, chunk({ content: '\n' })],
    ]) {
      const out = stream(RESPONSES, [thoughts, ...frames, chunk({}, 'length')]);
      expect(out.at(-1)!.response).toMatchObject({
        status: 'incomplete',
        output: [expect.objectContaining({ type: 'function_call', name: 'run', status: 'incomplete' })],
      });
    }
  });
});

describe('an answer cut at the output limit after a chat seller sent the name of a call again', () => {
  const echo = (name: string): string => chunk({ tool_calls: [{ index: 0, function: { name } }] });
  const statuses = (names: string[], ...frames: string[]): string[][] =>
    stream(RESPONSES, [...frames, chunk({}, 'length')], { toolNames: new Set(names) }).at(-1)!.response.output.map((item: Json) => [item.name ?? item.type, item.status]);

  it('was cut in its text, whether the call was shown at once or waits for the rest of its name', () => {
    for (const names of [['read'], ['read', 'read_file']]) {
      expect(statuses(names, chunk(toolStart('read', '{}')), chunk({ content: 'Checking' }), echo('read')))
        .toEqual([['read', 'completed'], ['message', 'incomplete']]);
    }
  });

  it('was cut in the call when more of it came after the text', () => {
    expect(statuses(['read', 'read_file'], chunk(toolStart('read', '{}')), chunk({ content: 'Checking' }), echo('_file')))
      .toEqual([['read_file', 'incomplete'], ['message', 'completed']]);
    expect(statuses(['read'], chunk(toolStart('read', '{')), chunk({ content: 'Checking' }), chunk({ tool_calls: [{ index: 0, function: { name: 'read', arguments: '}' } }] })))
      .toEqual([['read', 'incomplete'], ['message', 'completed']]);
  });
});

describe('text a chat seller sends between the parts of a call', () => {
  const args = '{"file":"a"}';
  const part = (index: number, fields: Json, id?: string): Json => ({ tool_calls: [{ index, ...(id ? { id, type: 'function' } : {}), function: fields }] });
  /** Reads the blocks as a Messages client does: one open at a time, and nothing for one that has stopped. */
  const blocks = (out: Json[]): Json[] => {
    const read: Json[] = [];
    let current: number | null = null;
    for (const event of out) {
      if (event.type === 'content_block_start') {
        expect([current, event.index]).toEqual([null, read.length]);
        current = event.index;
        read.push(event.content_block.type === 'text' ? { text: '' } : { name: event.content_block.name, input: '' });
      } else if (event.type === 'content_block_delta') {
        expect(event.index).toBe(current);
        if (event.delta.type === 'text_delta') read[event.index]!.text += event.delta.text;
        else read[event.index]!.input += event.delta.partial_json;
      } else if (event.type === 'content_block_stop') {
        expect(event.index).toBe(current);
        current = null;
      }
    }
    expect(current).toBeNull();
    expect(out.at(-1)!.type).toBe('message_stop');
    return read;
  };

  it('comes after the call for a Messages client, whose block is stopped only when its arguments are whole', () => {
    const toolNames = new Set(['read', 'read_file']);
    const frames = [part(0, { name: 'read' }, 'a'), { content: 'Check' }, part(0, { name: '_file', arguments: '{"file":' }), { content: 'ing' }, part(0, { arguments: '"a"}' })];
    const file = { name: 'read_file', input: args };
    const end = chunk({}, 'tool_calls');
    expect(blocks(stream(MESSAGES, [...frames.map((delta) => chunk(delta)), end], { toolNames }))).toEqual([file, { text: 'Checking' }]);
    // The text is not held longer than the call needs.
    const { feed } = open({ to: MESSAGES, toolNames });
    expect(streamedText(frames.flatMap((delta) => feed(chunk(delta))))).toBe('Checking');
    // With a second call behind the text, everything keeps the seller's order.
    const second = [part(1, { name: 'read_file', arguments: '{"file":' }, 'b'), { content: 'Last' }, part(0, { arguments: '"a"}' }), part(1, { arguments: '"a"}' })];
    expect(blocks(stream(MESSAGES, [...[...frames.slice(0, 4), ...second].map((delta) => chunk(delta)), end], { toolNames }))).toEqual([file, { text: 'Checking' }, file, { text: 'Last' }]);
  });

  it('is not lost when the arguments never become whole, and a call that got more after its end is not reopened', () => {
    const cut = [part(0, { name: 'run', arguments: '{"file":' }, 'a'), { content: 'Checking' }].map((delta) => chunk(delta));
    expect(blocks(stream(MESSAGES, [...cut, chunk({}, 'length')]))).toEqual([{ name: 'run', input: '{"file":' }, { text: 'Checking' }]);
    const late = [part(0, { name: 'run', arguments: args }, 'a'), { content: 'Checking' }, part(0, { arguments: '\n' })].map((delta) => chunk(delta));
    expect(blocks(stream(MESSAGES, [...late, chunk({}, 'tool_calls')]))).toEqual([{ name: 'run', input: args }, { text: 'Checking' }]);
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

  it('never share a name between earlier calls to different tools that are all gone', () => {
    const earlier = [
      { namespace: 'docs', name: 'search' }, { namespace: 'mail', name: 'search' }, { name: 'search' }, { name: 'mail__search' },
      // Called again: the name it was given the first time.
      { namespace: 'mail', name: 'search' }, { namespace: 'docs', name: 'search' },
    ];
    const history = earlier.flatMap((called, index) => [
      { type: 'function_call', call_id: `call_${index}`, arguments: '{}', ...called },
      { type: 'function_call_output', call_id: `call_${index}`, output: 'ok' },
    ]);
    const expected = ['search', 'mail__search', 'search_2', 'mail__search_2', 'mail__search', 'search'];
    const chat = send([fn('open')], history).body;
    expect(chat.messages.flatMap((message: Json) => message.tool_calls ?? []).map((call: Json) => call.function.name)).toEqual(expected);
    const messages = send([fn('open')], history, MESSAGES).body;
    const blocks = messages.messages.flatMap((message: Json) => message.content);
    expect(blocks.filter((block: Json) => block.type === 'tool_use').map((block: Json) => block.name)).toEqual(expected);
    expect(names(chat)).toEqual(['open']);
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

  describe('called by a seller that streams the name late or in parts', () => {
    // Sent as `tool`, `docs` and `docs__search`: the placeholder and the first part of a name are tools of their own.
    const tools = [fn('search'), namespace('other', [fn('tool')]), namespace('plain', [fn('docs')]), namespace('docs', [fn('search')])];
    const part = (name?: string, args?: string, index = 0): Json => ({ index, function: { ...(name !== undefined ? { name } : {}), ...(args !== undefined ? { arguments: args } : {}) } });
    const first = (index = 0): Json => ({ index, id: `call_${index}`, type: 'function' });
    const calls = (deltas: Json[][], to: ServiceApiProtocol = RESPONSES, declared = tools, forced?: Json): Json[] => {
      const { namespacedTools, toolNames, forcedToolName, unnamedToolName } = send(declared, 'hi', CHAT, forced && { type: 'function', ...forced });
      return stream(to, [...deltas.map((toolCalls) => chunk({ tool_calls: toolCalls })), chunk({}, 'tool_calls')], { namespacedTools, toolNames, forcedToolName, unnamedToolName });
    };
    const added = (out: Json[]): Json[] => out.filter((event) => event.type === 'response.output_item.added').map((event) => event.item);

    it.each<[string, Json[][], string]>([
      ['the name comes after the id', [[first()], [part('docs__search', '{}')]], '{}'],
      ['the name comes after arguments', [[{ ...first(), function: { arguments: '{"q":' } }], [part('docs')], [part('__search')], [part(undefined, '1}')]], '{"q":1}'],
      ['the name comes in two parts', [[{ ...first(), ...part('docs', '') }], [part('__search', '')], [part(undefined, '{}')]], '{}'],
      ['the second part brings the arguments', [[{ ...first(), ...part('docs') }], [part('__search', '{}')]], '{}'],
      ['the parts bring no arguments', [[{ ...first(), ...part('docs') }], [part('__search')]], ''],
      ['the name is sent again', [[{ ...first(), ...part('docs__search', '') }], [part('docs__search', '{"q":')], [part('docs__search', '1}')]], '{"q":1}'],
      ['arguments begin with the first part', [[{ ...first(), ...part('docs', '{') }], [part('__search', '}')]], '{}'],
      ['all arguments come with the first part', [[{ ...first(), ...part('docs', '{}') }], [part('__search')]], '{}'],
      ['each delta sends the name so far', [[{ ...first(), ...part('docs') }], [part('docs__search')], [part('docs__search', '{}')]], '{}'],
    ])('get the call the seller made: %s', (_case, deltas, args) => {
      const expected = { type: 'function_call', call_id: 'call_0', name: 'search', namespace: 'docs' };
      const out = calls(deltas);
      expect(added(out)).toEqual([expect.objectContaining(expected)]);
      expect(out.at(-1)!.response.output).toEqual([expect.objectContaining({ ...expected, arguments: args })]);
      const blocks = calls(deltas, MESSAGES).filter((event) => event.type === 'content_block_start').map((event) => event.content_block);
      expect(blocks).toEqual([expect.objectContaining({ type: 'tool_use', name: 'docs__search' })]);
    });

    // Each second part could also be the name so far, sent again: then it names the other function.
    const twoReadings: Array<[string, string, Json[], Json, Json]> = [
      ['re', 'register', [namespace('devices', [fn('reregister')]), namespace('users', [fn('register')])], { namespace: 'devices', name: 'reregister' }, { namespace: 'users', name: 'register' }],
      ['go', 'go', [namespace('one', [fn('gogo')]), namespace('two', [fn('go')])], { namespace: 'one', name: 'gogo' }, { namespace: 'two', name: 'go' }],
      ['s', 'sh_exec', [fn('sh_exec'), fn('ssh_exec')], { name: 'ssh_exec' }, { name: 'sh_exec' }],
    ];

    it.each(twoReadings)('get the forced one when the parts can be read as two of them: %s + %s', (one, two, declared, ...choices) => {
      for (const forced of choices) {
        for (const deltas of [[[{ ...first(), ...part(one, '') }], [part(two, '')], [part(undefined, '{}')]], [[{ ...first(), ...part(one, '{') }], [part(two, '}')]]]) {
          const out = calls(deltas, RESPONSES, declared, forced);
          for (const items of [added(out), out.at(-1)!.response.output]) expect(items).toEqual([expect.objectContaining({ type: 'function_call', ...forced })]);
        }
      }
    });

    it.each(twoReadings)('get no call at all when nothing says which of two the parts name: %s + %s', (one, two, declared) => {
      const deltas = [[{ ...first(), ...part(one, '') }], [part(two, '{}')]];
      const out = calls(deltas, RESPONSES, declared);
      expect(added(out)).toEqual([]);
      expect(out.at(-1)).toMatchObject({ type: 'response.failed', response: { error: { code: 'server_error' }, output: [] } });
      const messages = calls(deltas, MESSAGES, declared);
      expect(messages.some((event) => event.type === 'content_block_start')).toBe(false);
      expect(messages.at(-1)!.type).toBe('error');
    });

    it('get no finished call when more of the name comes after a name no longer one was declared for', () => {
      const out = calls([[{ ...first(), ...part('docs__search', '{') }], [part('_all', '}')]]);
      expect(out.some((event) => event.type === 'response.output_item.done')).toBe(false);
      expect(out.at(-1)!.type).toBe('response.failed');
    });

    it('get the call whose name begins another one, once no more can come', () => {
      const out = calls([[{ ...first(), ...part('docs', '{"q":') }], [part(undefined, '1}')]]);
      expect(out.at(-1)!.response.output).toEqual([expect.objectContaining({ namespace: 'plain', name: 'docs', arguments: '{"q":1}' })]);
      // A name nothing longer begins with starts with its first arguments, as they stream.
      const { namespacedTools, toolNames } = send(tools);
      const { feed } = open({ to: RESPONSES, namespacedTools, toolNames });
      expect(added(feed(chunk({ tool_calls: [{ ...first(), ...part('search', '{') }] })))).toHaveLength(1);
    });

    /** The streamed answer to a request with `declared` tools; each frame is a chat delta, or the parts of its calls. */
    const answer = (frames: Array<Json | Json[]>, { to = RESPONSES, declared = tools, forced, earlier = [], finish = 'tool_calls' }: {
      to?: ServiceApiProtocol; declared?: Json[]; forced?: Json; earlier?: string[]; finish?: string;
    } = {}): Json[] => {
      const history = earlier.flatMap((name, index) => [
        { type: 'function_call', call_id: `old_${index}`, name, arguments: '{}' }, { type: 'function_call_output', call_id: `old_${index}`, output: 'ok' },
      ]);
      const { namespacedTools, toolNames, forcedToolName } = send(declared, [...history, { role: 'user', content: 'hi' }], CHAT, forced && { type: 'function', ...forced });
      return stream(to, [...frames.map((frame) => chunk(Array.isArray(frame) ? { tool_calls: frame } : frame)), chunk({}, finish)], { namespacedTools, toolNames, forcedToolName });
    };
    const named = (items: Json[]): Array<string | undefined>[] => items.map((item) => [item.namespace, item.name]);
    const read = [fn('read'), fn('read_file'), fn('write')];

    it.each<[string, string, string, Json[], string]>([
      ['go', 'go', 'go', [namespace('one', [fn('gogo')])], 'gogo'],
      ['s', 'sh_exec', 'sh_exec', [namespace('remote', [fn('ssh_exec')])], 'ssh_exec'],
      ['go', 'go', 'go', [fn('gogo')], 'gogo'],
    ])('never get a call to a function that is gone, which the seller still saw: %s + %s for %s', (one, two, gone, declared, active) => {
      const deltas = [[{ ...first(), ...part(one, '{') }], [part(two, '}')]];
      // The gone one was forced: the call is to it, and the client refuses it as it does a whole answer's.
      for (const earlier of [[], [gone]]) {
        const out = answer(deltas, { declared, earlier, forced: { name: gone } });
        for (const items of [added(out), out.at(-1)!.response.output]) expect(named(items)).toEqual([[undefined, gone]]);
      }
      // Only an earlier call names it: nothing says which of the two is meant.
      const unforced = answer(deltas, { declared, earlier: [gone] });
      expect([added(unforced), unforced.at(-1)!.type]).toEqual([[], 'response.failed']);
      const messages = answer(deltas, { declared, earlier: [gone], to: MESSAGES });
      expect([messages.some((event) => event.type === 'content_block_start'), messages.at(-1)!.type]).toEqual([false, 'error']);
      // The active one, forced or the only one the seller saw.
      for (const options of [{ earlier: [gone], forced: { ...(declared[0]!.type === 'namespace' ? { namespace: declared[0]!.name } : {}), name: active } }, {}]) {
        expect(answer(deltas, { declared, ...options }).at(-1)!.response.output).toEqual([expect.objectContaining({ name: active })]);
      }
    });

    it.each(['gogo', 'testtest'])('get a call whose name so far is sent again and again, wherever its arguments begin: %s', (name) => {
      const half = name.slice(0, name.length / 2);
      const parts = [half, half, ...[...name.slice(half.length)].map((_, index) => name.slice(0, half.length + index + 1))];
      for (let begin = 0; begin < parts.length; begin++) {
        const deltas = parts.map((so_far, index) => [{ ...(index === 0 ? first() : {}), ...part(so_far, index === begin ? '{' : '') }]);
        for (const forced of [undefined, { name }]) {
          const out = answer([...deltas, [part(undefined, '}')]], { declared: [fn(name)], forced });
          expect([out.at(-1)!.type, named(added(out)), out.at(-1)!.response.output?.[0]?.arguments]).toEqual(['response.completed', [[undefined, name]], '{}']);
        }
      }
    });

    it('get no finished call when the name turns out to be another than the one sent', () => {
      for (const [declared, parts] of [
        [[fn('gogo')], [part('go', '{'), part('go', '}'), part('gog', '')]],
        [[fn('read')], [part('read', ''), part(undefined, '{'), part('_file', '}')]],
      ] as Array<[Json[], Json[]]>) {
        const out = answer(parts.map((delta, index) => [{ ...(index === 0 ? first() : {}), ...delta }]), { declared });
        expect(added(out)).toHaveLength(1);
        expect(out.some((event) => event.type === 'response.output_item.done')).toBe(false);
        expect(out.at(-1)!.type).toBe('response.failed');
      }
    });

    it('get no call when the name changes from one tool to another while the call waits', () => {
      const declared = [fn('Read'), fn('ReadMcpResourceTool'), fn('Write')];
      const deltas = (...parts: Json[]): Json[][] => parts.map((delta, index) => [{ ...(index === 0 ? first() : {}), ...delta }]);
      for (const forced of [undefined, { name: 'Read' }, { name: 'Write' }]) {
        for (const parts of [
          [part('Read', ''), part(undefined, '{}'), part('Write', '')],
          [part('Read', '{}'), part('Wri', ''), part('te', '')],
          [part('Read', ''), part('Read', '{}'), part('Wri', ''), part('Write', '')],
        ]) {
          const out = answer(deltas(...parts), { declared, forced });
          expect([added(out), out.at(-1)!.type]).toEqual([[], 'response.failed']);
          const messages = answer(deltas(...parts), { declared, forced, to: MESSAGES });
          expect([messages.some((event) => event.type === 'content_block_start'), messages.at(-1)!.type]).toEqual([false, 'error']);
        }
      }
      // The rest of the longer name, and a name no tool has, are still read as they come.
      for (const [rest, name] of [['McpResourceTool', 'ReadMcpResourceTool'], ['Directory', 'ReadDirectory']]) {
        const out = answer(deltas(part('Read', ''), part(undefined, '{}'), part(rest, '')), { declared });
        expect(named(out.at(-1)!.response.output)).toEqual([[undefined, name]]);
      }
    });

    it('get the longer call when arguments without a name come between the parts of its name', () => {
      const deltas = [[{ ...first(), ...part('read', '') }], [part(undefined, '{"path":')], [part('_file', '"a"')], [part(undefined, '}')]];
      for (const forced of [undefined, { name: 'read' }, { name: 'read_file' }]) {
        const out = answer(deltas, { declared: read, forced });
        expect([out.at(-1)!.type, named(added(out))]).toEqual(['response.completed', [[undefined, 'read_file']]]);
        expect(out.at(-1)!.response.output).toEqual([expect.objectContaining({ name: 'read_file', arguments: '{"path":"a"}', status: 'completed' })]);

        const messages = answer(deltas, { declared: read, forced, to: MESSAGES });
        expect(messages.at(-1)!.type).toBe('message_stop');
        expect(messages.filter((event) => event.type === 'content_block_start').map((event) => event.content_block.name)).toEqual(['read_file']);
        expect(messages.map((event) => event.delta?.partial_json ?? '').join('')).toBe('{"path":"a"}');
      }
      // Without more of the name it is the shorter one, whole.
      const short = answer([[{ ...first(), ...part('read', '') }], [part(undefined, '{"path":')], [part(undefined, '"a"}')]], { declared: read });
      expect(short.at(-1)!.response.output).toEqual([expect.objectContaining({ name: 'read', arguments: '{"path":"a"}' })]);
    });

    it('stay before the text that comes after them, and an answer cut at the limit was cut in what the seller wrote last', () => {
      const statuses = (out: Json[]): string[][] => out.at(-1)!.response.output.map((item: Json) => [item.name ?? item.type, item.status]);
      for (const declared of [read, [fn('read'), fn('write')]]) {
        const text = [[{ ...first(), ...part('read', '{}') }], { content: 'The answer' }, { content: ' is' }];
        const out = answer(text, { declared, finish: 'length' });
        expect(statuses(out)).toEqual([['read', 'completed'], ['message', 'incomplete']]);
        expect(out.at(-1)!.response.output_text).toBe('The answer is');
        const blocks = answer(text, { declared, finish: 'length', to: MESSAGES }).filter((event) => event.type === 'content_block_start');
        expect(blocks.map((event) => event.content_block.type)).toEqual(['tool_use', 'text']);

        const parallel = [[{ ...first(0), ...part('read', '{', 0) }], [{ ...first(1), ...part('write', '{}', 1) }], [part(undefined, '}', 0)]];
        expect(statuses(answer(parallel, { declared, finish: 'length' }))).toEqual([['read', 'incomplete'], ['write', 'completed']]);
      }
      // Text between two calls stays between them, reasoning after a call stays out.
      const between = answer([[{ ...first(0), ...part('read', '{}', 0) }], { content: 'Then' }, { reasoning_content: 'Hm.' }, [{ ...first(1), ...part('write', '{}', 1) }]], { declared: read });
      expect(statuses(between).map(([name]) => name)).toEqual(['read', 'message', 'write']);
    });

    it('get a split call behind one that is still held', () => {
      const out = calls([[{ ...first(0), ...part('search', '', 0) }], [{ ...first(1), ...part('docs', '{', 1) }], [part('__search', '}', 1)]]);
      expect(out.at(-1)!.response.output.map((item: Json) => [item.call_id, item.namespace, item.name, item.arguments]))
        .toEqual([['call_0', undefined, 'search', ''], ['call_1', 'docs', 'search', '{}']]);
    });

    it('keep parallel calls apart and in order while their names are coming', () => {
      const out = calls([[{ ...first(0), ...part('docs', '', 0) }], [{ ...first(1), ...part('sea', '', 1) }], [part('rch', '{"b":1}', 1)], [part('__search', '', 0)], [part(undefined, '{"a":1}', 0)]]);
      expect(out.at(-1)!.response.output.map((item: Json) => [item.call_id, item.namespace, item.name, item.arguments]))
        .toEqual([['call_0', 'docs', 'search', '{"a":1}'], ['call_1', undefined, 'search', '{"b":1}']]);
    });

    it('get a longer split or cumulative tool name even when its prefix was forced', () => {
      const active = answer([[{ ...first(), ...part('read', '{') }], [part('_file', '}')]], { declared: read, forced: { name: 'read' } });
      expect(active.at(-1)!.type).toBe('response.completed');
      expect(active.at(-1)!.response.output).toEqual([expect.objectContaining({ name: 'read_file', arguments: '{}' })]);

      const stale = answer([[{ ...first(), ...part('go', '{') }], [part('gog', '')], [part('gogo', '}')]], {
        declared: [namespace('one', [fn('gogo')])], forced: { name: 'go' },
      });
      expect(stale.at(-1)!.type).toBe('response.completed');
      expect(stale.at(-1)!.response.output).toEqual([expect.objectContaining({ namespace: 'one', name: 'gogo', arguments: '{}' })]);

      const messages = answer([[{ ...first(), ...part('read', '{') }], [part('_file', '}')]], {
        declared: read, forced: { name: 'read' }, to: MESSAGES,
      });
      expect(messages.at(-1)!.type).toBe('message_stop');
      expect(messages.find((event) => event.type === 'content_block_start')!.content_block).toMatchObject({ type: 'tool_use', name: 'read_file' });

      const argumentsFirst = answer([[{ ...first(), ...part('', '{') }], [part('read', '')], [part('_file', '}')]], { declared: read, forced: { name: 'read' } });
      expect(argumentsFirst.at(-1)!.response.output).toEqual([expect.objectContaining({ name: 'read_file', arguments: '{}' })]);
    });

    it('never get a call the seller did not name, also the one called tool', () => {
      const declared = [fn('tool'), fn('tool_2'), namespace('other', [fn('tool')])];
      const unnamed = [[first()], [part(undefined, '{}')]];
      const out = calls(unnamed, RESPONSES, declared);
      const items = [...added(out), ...out.at(-1)!.response.output];
      expect(items.map((item) => [item.namespace, item.name])).toEqual(Array(2).fill([undefined, 'tool_3']));
      const block = (deltas: Json[][]): Json => calls(deltas, MESSAGES, declared).find((event) => event.type === 'content_block_start')!.content_block;
      expect(block(unnamed)).toMatchObject({ type: 'tool_use', name: 'tool_3' });
      // Named so, they get it.
      const named = (name: string) => [[{ ...first(), ...part(name, '{}') }]];
      for (const [name, expected] of [['tool', [undefined, 'tool']], ['other__tool', ['other', 'tool']]] as const) {
        const called = calls(named(name), RESPONSES, declared);
        expect([...added(called), ...called.at(-1)!.response.output].map((item) => [item.namespace, item.name])).toEqual([expected, expected]);
      }
      expect(block(named('tool'))).toMatchObject({ name: 'tool' });

      const { toolNames, namespacedTools, unnamedToolName } = send(declared);
      const message = { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { arguments: '{}' } }] };
      expect(JSON.parse(buffered(MESSAGES, message, { toolNames, unnamedToolName })).content).toEqual([expect.objectContaining({ type: 'tool_use', name: 'tool_3' })]);
      expect(JSON.parse(buffered(RESPONSES, message, { toolNames, namespacedTools, unnamedToolName })).output[0]).toMatchObject({ name: '' });
    });
  });

  it('are never picked for a call a Messages seller did not name, only for one it named tool', () => {
    const { namespacedTools, toolNames, unnamedToolName } = send([namespace('example', [fn('tool')]), fn('tool'), fn('run')], 'hi', MESSAGES);
    const sse = (event: Json): string => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    const answer = (name?: string, started = true): Json[] => {
      const out = stream(RESPONSES, [
        { type: 'message_start', message: { id: 'msg_1', model: 'm', usage: { input_tokens: 1, output_tokens: 1 } } },
        ...(started ? [{ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'use_1', input: {}, ...(name === undefined ? {} : { name }) } }] : []),
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 2 } },
        { type: 'message_stop' },
      ].map(sse), { from: MESSAGES, namespacedTools, toolNames, unnamedToolName });
      return [...out.filter((event) => /output_item\.(added|done)$/.test(event.type)).map((event) => event.item), ...out.at(-1)!.response.output];
    };
    for (const items of [answer(), answer(''), answer(undefined, false)]) {
      expect(items.length).toBeGreaterThan(1);
      for (const item of items) expect([item.namespace, item.name]).toEqual([undefined, 'tool_2']);
    }
    expect(answer('tool').map((item) => [item.namespace, item.name])).toEqual(Array(3).fill([undefined, 'tool']));
    expect(answer('example__tool').map((item) => [item.namespace, item.name])).toEqual(Array(3).fill(['example', 'tool']));
    expect(answer('run').map((item) => [item.namespace, item.name])).toEqual(Array(3).fill([undefined, 'run']));
  });

  // One call, as a Chat Completions and as a Messages seller streams it and sends it whole.
  const sellerCall = (from: ServiceApiProtocol, name?: string): { frames: string[]; whole: Json } => (from === CHAT
    ? {
      frames: [chunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { ...(name === undefined ? {} : { name }), arguments: '{}' } }] }), chunk({}, 'tool_calls')],
      whole: { id: 'c', model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name, arguments: '{}' } }] }, finish_reason: 'tool_calls' }] },
    }
    : {
      frames: [
        { type: 'message_start', message: { id: 'msg_1', model: 'm', usage: { input_tokens: 1, output_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'use_1', name, input: {} } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 2 } },
        { type: 'message_stop' },
      ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`),
      whole: { id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: 'use_1', name, input: {} }], stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 } },
    });
  /** The calls a Responses client is told of when a seller that got `sent` calls `name`: streamed, streamed from a whole answer, and whole. */
  const answersTo = (sent: ReturnType<typeof send>, from: ServiceApiProtocol, name?: string) => {
    const { frames, whole } = sellerCall(from, name);
    const { body: _body, request: _request, ...options } = sent;
    const streamed = stream(RESPONSES, frames, { from, ...options });
    const transform = (streamRequested: boolean) => transformResponse(
      { requestId: 'r', statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(whole)) },
      { from, to: RESPONSES, fallbackModel: 'm', ...options, streamRequested },
    )!;
    const buffered = transform(false);
    const calls = (items: Json[]) => items.filter((item) => item.type === 'function_call').map((item) => [item.namespace, item.name]);
    return {
      streamed: [streamed.at(-1)!.type, calls(streamed.filter((event) => /output_item\.(added|done)$/.test(event.type)).map((event) => event.item)), calls(streamed.at(-1)!.response.output)],
      whole: [buffered.statusCode, calls(JSON.parse(decoder.decode(buffered.body)).output ?? [])],
      wholeStreamed: transform(true).statusCode,
    };
  };

  it('are never picked for an unnamed call when the request has them but the seller was not told of them', () => {
    // Tools of another kind, plain and in a namespace, stay out.
    const tools = [{ type: 'custom', name: 'tool' }, fn('read'), namespace('files', [{ type: 'custom', name: 'tool_2' }])];
    for (const from of [CHAT, MESSAGES]) {
      const sent = send(tools, 'hi', from);
      expect(names(sent.body)).toEqual(['read']);
      expect(answersTo(sent, from).streamed).toEqual(['response.completed', Array(2).fill([undefined, 'tool_3']), [[undefined, 'tool_3']]]);
      expect(answersTo(sent, from).whole).toEqual([200, [[undefined, '']]]);
    }
  });

  it('are called only when `allowed_tools` allows them, whatever name the seller gives', () => {
    const tools = [fn('search'), fn('read'), namespace('files', [fn('write'), fn('open')])];
    const input = [
      { type: 'function_call', call_id: 'old', namespace: 'docs', name: 'search', arguments: '{}' },
      { type: 'function_call_output', call_id: 'old', output: 'ok' },
      { type: 'function_call', call_id: 'older', name: 'search', arguments: '{}' },
      { type: 'function_call_output', call_id: 'older', output: 'ok' },
      { role: 'user', content: 'hi' },
    ];
    for (const from of [CHAT, MESSAGES]) {
      for (const mode of ['auto', 'required']) {
        const sent = send(tools, input, from, { type: 'allowed_tools', mode, tools: [{ type: 'function', name: 'read' }, { type: 'function', namespace: 'files', name: 'write' }] });
        expect(names(sent.body)).toEqual(['read', 'write']);
        // The earlier call to a function that is gone does not take the name of the one left out, which keeps it.
        expect([...sent.toolNames!]).toEqual(['read', 'write', 'docs__search', 'search']);
        for (const name of ['search', 'docs__search', 'open', 'made_up', '', undefined]) {
          expect(answersTo(sent, from, name), `${from} ${name}`).toEqual({ streamed: ['response.failed', [], []], whole: [424, []], wholeStreamed: 424 });
        }
        for (const [name, called] of [['read', [undefined, 'read']], ['write', ['files', 'write']]] as const) {
          expect(answersTo(sent, from, name)).toEqual({ streamed: ['response.completed', [called, called], [called]], whole: [200, [called]], wholeStreamed: 200 });
        }
      }
    }
    // No tool the seller could be sent is allowed.
    const none = send([fn('read'), { type: 'web_search' }], 'hi', CHAT, { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'web_search' }] });
    expect(answersTo(none, CHAT, 'read').streamed[0]).toBe('response.failed');

    // An allowed call before it is not finished either.
    const { body: _body, request: _request, ...options } = send(tools, input, CHAT, { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'function', name: 'read' }] });
    const both = stream(RESPONSES, [chunk({ tool_calls: ['read', 'search'].map((name, index) => ({ index, id: `call_${index}`, type: 'function', function: { name, arguments: '{}' } })) }), chunk({}, 'tool_calls')], options);
    expect(both.filter((event) => /output_item/.test(event.type)).map((event) => [event.type, event.item.name])).toEqual([['response.output_item.added', 'read']]);
    expect(both.at(-1)!.type).toBe('response.failed');
  });

  it('are called only when `allowed_tools` allows them, also when a call comes under the index of an allowed one', () => {
    const { body: _body, request: _request, ...options } = send([fn('read'), fn('write')], 'hi', MESSAGES, { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'function', name: 'read' }] });
    const sse = (event: Json): string => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    const block = (index: number | undefined, id: string, name: string | undefined, stopped = true): Json[] => [
      { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name, input: {} } },
      { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: '{}' } },
      ...(stopped ? [{ type: 'content_block_stop', index }] : []),
    ];
    const answer = (...blocks: Json[][]) => [
      { type: 'message_start', message: { id: 'msg_1', model: 'm', usage: { input_tokens: 1, output_tokens: 1 } } },
      ...blocks.flat(),
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ].map(sse);
    const told = (out: Json[]) => [out.at(-1)!.type, out.filter((event) => /output_item/.test(event.type)).map((event) => [event.type.split('.').at(-1), event.item.name])];
    const failed = ['response.failed', [['added', 'read']]];
    for (const second of [1, 0, undefined]) {
      for (const name of ['write', undefined, 'made_up']) {
        for (const stopped of [true, false]) {
          const frames = answer(block(0, 'a', 'read', stopped), block(second, 'b', name));
          for (const parts of [frames, [frames.join('')]]) expect(told(stream(RESPONSES, parts, { from: MESSAGES, ...options })), `${second} ${name} ${stopped}`).toEqual(failed);
        }
      }
    }
    // Arguments for a call that has ended belong to none.
    expect(told(stream(RESPONSES, answer(block(0, 'a', 'read'), block(0, 'a', 'read').slice(1)), { from: MESSAGES, ...options }))).toEqual(failed);
    expect(told(stream(RESPONSES, answer(block(0, 'a', 'read'), block(1, 'b', 'read')), { from: MESSAGES, ...options })))
      .toEqual(['response.completed', [['added', 'read'], ['added', 'read'], ['done', 'read'], ['done', 'read']]]);

    // The same for a seller that speaks Responses: under an index used before, without one, and only in the finished answer.
    const item = (id: string, name: string): Json => ({ type: 'function_call', id: `fc_${id}`, call_id: id, name, arguments: '{}' });
    const added = (id: string, name: string, output_index?: number): Json => ({ type: 'response.output_item.added', output_index, item: { ...item(id, name), arguments: '' } });
    const completed = (...output: Json[]): Json => ({ type: 'response.completed', response: { id: 'resp_1', model: 'm', status: 'completed', output } });
    const both = completed(item('a', 'read'), item('b', 'write'));
    for (const events of [[added('a', 'read', 0), added('b', 'write', 0), both], [added('a', 'read'), added('b', 'write'), both], [added('a', 'read', 0), added('b', 'write', 1), both], [added('a', 'read', 0), both], [both]]) {
      const out = stream(MESSAGES, events.map(sse), { from: RESPONSES, allowedToolNames: options.allowedToolNames });
      expect([out.at(-1)!.type, out.filter((event) => event.type === 'content_block_start').map((event) => event.content_block.name)]).toEqual(['error', ['read']]);
    }
    expect(stream(MESSAGES, [added('a', 'read', 0), completed(item('a', 'read'))].map(sse), { from: RESPONSES, allowedToolNames: options.allowedToolNames }).at(-1)!.type).toBe('message_stop');
  });

  it('come back with their namespace when they are gone and the seller calls one from the history again', () => {
    const call = (called: Json): Json[] => [{ type: 'function_call', call_id: 'old', arguments: '{}', ...called }, { type: 'function_call_output', call_id: 'old', output: 'ok' }];
    for (const from of [CHAT, MESSAGES]) {
      for (const [tools, called, sentAs] of [
        [[fn('search')], { namespace: 'docs', name: 'search' }, 'docs__search'],
        [[fn('read')], { namespace: 'docs', name: 'search' }, 'search'],
        [[namespace('docs', [fn('search')])], { name: 'search' }, 'search_2'],
      ] as Array<[Json[], Json, string]>) {
        const expected = [called.namespace, called.name];
        expect(answersTo(send(tools, call(called), from), from, sentAs)).toEqual({ streamed: ['response.completed', [expected, expected], [expected]], whole: [200, [expected]], wholeStreamed: 200 });
      }
      // A plain name the request forces is not the gone function's.
      const forced = send([fn('read')], call({ namespace: 'docs', name: 'search' }), from, { type: 'function', name: 'search' });
      expect(answersTo(forced, from, 'search').whole).toEqual([200, [[undefined, 'search']]]);
    }
  });

  it('are never picked for a call that a Responses seller did not name', () => {
    const { toolNames, unnamedToolName } = transformRequest({
      requestId: 'r', method: 'POST', path: '/v1/messages', headers: {},
      body: encoder.encode(JSON.stringify({ model: 'm', max_tokens: 9, messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 'tool', input_schema: { type: 'object' } }] })),
    }, { from: MESSAGES, to: RESPONSES })!;
    const item = { type: 'function_call', id: 'fc_1', call_id: 'call_1', arguments: '{}' };
    const frames = [
      { type: 'response.output_item.added', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_1', model: 'm', status: 'completed', output: [item] } },
    ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    expect(stream(MESSAGES, frames, { from: RESPONSES, toolNames, unnamedToolName }).find((event) => event.type === 'content_block_start')!.content_block.name).toBe('tool_2');
    expect(stream(CHAT, frames, { from: RESPONSES, toolNames, unnamedToolName }).find((event) => event.choices[0].delta.tool_calls)!.choices[0].delta.tool_calls[0].function.name).toBe('tool_2');
  });

  it('are never picked in place of a forced function the request does not have: the client gets the 400 of its own API', () => {
    const tools = [namespace('mail', [fn('search')])];
    for (const to of [CHAT, MESSAGES]) {
      for (const choice of [{ namespace: 'docs', name: 'search' }, { namespace: 'docs', name: 'open' }, { name: 'search' }]) {
        const { rejection } = send(tools, 'hi', to, { type: 'function', ...choice });
        expect([rejection?.statusCode, rejection?.headers['content-type']]).toEqual([400, 'application/json']);
        const asked = choice.namespace ? `${choice.namespace}.${choice.name}` : choice.name;
        expect(JSON.parse(decoder.decode(rejection!.body))).toEqual({ error: {
          message: `Tool choice '${asked}' not found in 'tools' parameter.`, type: 'invalid_request_error', param: 'tool_choice', code: null,
        } });
      }
      // No choice, one that is there and a plain name no function is sent under are for the seller to answer.
      for (const choice of [undefined, 'auto', { type: 'function', namespace: 'mail', name: 'search' }, { type: 'function', name: 'gone' }]) {
        expect(send(tools, 'hi', to, choice as Json).rejection).toBeUndefined();
      }
    }
  });

  it('stay out when `allowed_tools` leaves them out, by the name the client gave them, and its mode is kept', () => {
    const allow = (mode: string, ...allowed: Json[]): Json => ({ type: 'allowed_tools', mode, tools: allowed });
    const read = { type: 'function', name: 'read' };
    const tools = [fn('read'), namespace('files', [fn('write'), fn('search')]), namespace('mail', [fn('search')]), { type: 'web_search' }];
    for (const [to, modes] of [[CHAT, { auto: 'auto', required: 'required' }], [MESSAGES, { auto: { type: 'auto' }, required: { type: 'any' } }]] as const) {
      const offered = (choice: Json) => {
        const { body, rejection, namespacedTools } = send(tools, 'hi', to, choice);
        return { rejection, choice: body.tool_choice, tools: names(body).map((name) => [namespacedTools?.get(name)?.namespace, name]) };
      };
      for (const mode of ['auto', 'required'] as const) {
        expect(offered(allow(mode, read, { type: 'web_search' }))).toEqual({ choice: modes[mode], tools: [[undefined, 'read']] });
        // The names are given out after that: nothing else that is offered is called `search`.
        expect(offered(allow(mode, { type: 'function', namespace: 'mail', name: 'search' }))).toEqual({ choice: modes[mode], tools: [['mail', 'search']] });
        expect(offered(allow(mode, { type: 'namespace', name: 'files' })).tools).toEqual([['files', 'write'], ['files', 'search']]);
        expect(offered(allow(mode, { type: 'namespace', name: 'files', tools: [{ type: 'function', name: 'write' }] })).tools).toEqual([['files', 'write']]);
        for (const [missing, asked] of [[{ namespace: 'docs', name: 'search' }, 'docs.search'], [{ name: 'write' }, 'write'], [{ name: 'gone' }, 'gone']] as const) {
          const { rejection } = offered(allow(mode, read, { type: 'function', ...missing }));
          expect([rejection?.statusCode, JSON.parse(decoder.decode(rejection!.body)).error.message]).toEqual([400, `Tool choice '${asked}' not found in 'tools' parameter.`]);
        }
      }
      // Only tools that such a seller can't run: it may answer without one, but it can't be made to call one.
      expect(offered(allow('auto', { type: 'web_search' }))).toEqual({ choice: undefined, tools: [] });
      expect(offered(allow('required', { type: 'web_search' })).rejection?.statusCode).toBe(400);
    }
  });

  it('are told apart from a function that a tool search loaded', () => {
    const loaded = (...found: Json[]): Json[] => [
      { type: 'message', role: 'user', content: 'Find it.' },
      { type: 'tool_search_call', call_id: 'find', execution: 'client', status: 'completed', arguments: { query: 'search' } },
      { type: 'tool_search_output', call_id: 'find', execution: 'client', status: 'completed', tools: found },
    ];
    const tools = [namespace('mail', [fn('search')]), { type: 'tool_search', execution: 'client' }];
    for (const to of [CHAT, MESSAGES]) {
      const plain = send(tools, loaded(fn('search')), to, { type: 'function', name: 'search' });
      expect([names(plain.body), plain.forcedToolName, plain.rejection]).toEqual([['mail__search', 'search'], 'search', undefined]);
      const mail = send(tools, loaded(fn('search')), to, { type: 'function', namespace: 'mail', name: 'search' });
      expect([mail.forcedToolName, mail.namespacedTools!.get('mail__search')]).toEqual(['mail__search', { namespace: 'mail', name: 'search' }]);
      // One that the request also defines itself is sent once.
      const again = send([...tools, fn('run')], [...loaded(namespace('mail', [fn('search'), fn('open')]), fn('run'))], to);
      expect(names(again.body)).toEqual(['search', 'run', 'open']);
      expect(again.namespacedTools!.get('open')).toEqual({ namespace: 'mail', name: 'open' });
    }
  });

  const mixedTools = [namespace('mail', [fn('search')]), fn('run'), { type: 'web_search' }];
  const early = (toolChoice: unknown, fields: Json = {}, path = '/v1/responses') =>
    toolChoiceRejection({ requestId: 'r', method: 'POST', path, headers: {}, body: encoder.encode(JSON.stringify({ model: 'm', input: 'hi', tools: mixedTools, tool_choice: toolChoice, ...fields })) });

  it('are never offered in place of a hosted tool the client forced, which only a seller of its own protocol can call', () => {
    for (const choice of [{ type: 'web_search' }, { type: 'mcp', server_label: 'docs' }, { type: 'custom', name: 'run' }]) {
      for (const to of [CHAT, MESSAGES]) {
        const { rejection } = send(mixedTools, 'hi', to, choice);
        expect(rejection?.statusCode).toBe(400);
        expect(JSON.parse(decoder.decode(rejection!.body))).toEqual({ error: {
          message: `Tool choice '${choice.type}' can't be used with this seller's API.`, type: 'invalid_request_error', param: 'tool_choice', code: null,
        } });
        expect(early(choice)).toEqual({ response: rejection, translatedOnly: true });
      }
      const own = send(mixedTools, 'hi', RESPONSES, choice);
      expect([own.rejection, own.body.tools, own.body.tool_choice]).toEqual([undefined, mixedTools, choice]);
    }
  });

  it('are not offered under a malformed tool choice: the client gets a 400, whatever its fields hold', () => {
    const odd = { toString: null, valueOf: null };
    const allow = (...allowed: unknown[]): Json => ({ type: 'allowed_tools', mode: 'auto', tools: allowed });
    for (const choice of [
      'bogus', '', 123, 0, true, false, {}, [], { type: odd }, { type: '' }, { type: ' ' }, { type: 'function' }, { type: 'function', name: '' }, { type: 'function', name: odd }, { type: 'function', name: 'search', namespace: odd },
      { type: 'function', name: 'search', namespace: 1 }, { type: 'allowed_tools', mode: 'auto', tools: odd }, { ...allow({ type: 'function', name: 'run' }), mode: odd }, { ...allow({ type: 'function', name: 'run' }), mode: null },
      allow(null), allow('run'), allow({ type: odd }), allow({ type: '' }), allow({ type: 'function', name: 'run' }, { type: '' }),
      ...[false, 0, '', null].map((members) => allow({ type: 'namespace', name: 'mail', tools: members })), allow({ type: 'function', name: odd }), allow({ type: 'function', name: 'search', namespace: odd }),
      allow({ type: 'namespace', name: odd }), allow({ type: 'namespace', name: 'mail', tools: odd }), allow({ type: 'namespace', name: 'mail', tools: [{ type: 'function', name: odd }] }),
    ]) {
      const { rejection } = send(mixedTools, 'hi', CHAT, choice as Json);
      expect(rejection?.statusCode, JSON.stringify(choice)).toBe(400);
      expect(JSON.parse(decoder.decode(rejection!.body))).toEqual({ error: {
        message: "Invalid value for 'tool_choice'.", type: 'invalid_request_error', param: 'tool_choice', code: null,
      } });
      expect(early(choice)).toEqual({ response: rejection, translatedOnly: false });
    }
    // Left out is not malformed.
    for (const choice of [undefined, null, { type: 'allowed_tools', tools: [{ type: 'namespace', name: 'mail' }] }]) expect(early(choice)).toBeNull();
  });

  it('can be checked for a tool choice no seller can follow before one is known, with the answer a translation gives', () => {
    const tools = mixedTools;
    const search = { type: 'function', name: 'search' };
    const allowed = { type: 'allowed_tools', mode: 'required', tools: [search] };
    for (const choice of [{ ...search, namespace: 'docs' }, search, allowed]) {
      const { rejection } = send(tools, 'hi', CHAT, choice);
      expect(rejection).toBeDefined();
      expect(early(choice)).toEqual({ response: rejection, translatedOnly: false });
      expect(early(choice, {}, '/v1/chat/completions')).toBeNull();
      // The function may be in what the request only points to: a seller that speaks Responses can tell.
      for (const context of [{ previous_response_id: 'resp_1' }, { conversation: 'conv_1' }, { prompt: { id: 'pmpt_1' } }]) {
        expect(early(choice, context)).toEqual({ response: rejection, translatedOnly: true });
      }
    }
    // So may a plain one that nothing in the request is called, with or without tools beside it.
    const stored = { type: 'function', name: 'lookup' };
    expect(early(stored)).toBeNull();
    for (const fields of [{ prompt: { id: 'pmpt_1' } }, { previous_response_id: 'resp_1' }, { conversation: 'conv_1' }]) {
      for (const given of [fields, { ...fields, tools: undefined }]) expect(early(stored, given)).toMatchObject({ response: { statusCode: 400 }, translatedOnly: true });
      expect(early({ type: 'function', name: 'run' }, fields)).toBeNull();
    }
    const hosted = { ...allowed, tools: [{ type: 'web_search' }] };
    expect(early(hosted)).toEqual({ response: send(tools, 'hi', CHAT, hosted).rejection, translatedOnly: true });
    const loaded = { input: [{ type: 'tool_search_output', call_id: 'find', tools: [fn('search')] }] };
    for (const [choice, fields] of [[undefined], ['required'], [{ ...search, namespace: 'mail' }], [{ type: 'function', name: 'run' }], [{ type: 'function', name: 'gone' }], [search, loaded], [allowed, loaded]] as Array<[unknown, Json?]>) {
      expect(early(choice, fields)).toBeNull();
    }
    expect(toolChoiceRejection({ requestId: 'r', method: 'POST', path: '/v1/responses', headers: {}, body: encoder.encode('not json') })).toBeNull();
  });

  it('leave a call to a plain function without a namespace', () => {
    const { namespacedTools } = send([fn('search'), namespace('mcp__b', [fn('search')])]);
    const out = stream(RESPONSES, [chunk(toolStart('search', '{}')), chunk({}, 'tool_calls')], { namespacedTools });
    expect(out.at(-1)!.response.output[0]).toMatchObject({ name: 'search' });
    expect(out.at(-1)!.response.output[0]).not.toHaveProperty('namespace');
  });
});
