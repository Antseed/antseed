import { describe, expect, it } from 'vitest';
import { createStreamingAdapter } from '../src/stream-transform.js';
import type { ServiceApiProtocol } from '../src/types.js';
import { parseSseBuffer } from '../src/utils.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

type Json = Record<string, any>;

const CHAT = 'openai-chat-completions' satisfies ServiceApiProtocol;
const MESSAGES = 'anthropic-messages' satisfies ServiceApiProtocol;
const RESPONSES = 'openai-responses' satisfies ServiceApiProtocol;

/** The upstream's frames, one read each and an empty final read, translated as the buyer does: the client's events. */
function translate(from: ServiceApiProtocol, to: ServiceApiProtocol, frames: string[], includeReasoning = true): Array<{ event: string | null; data: Json }> {
  const adapter = createStreamingAdapter({ from, to, fallbackModel: 'example-model', includeReasoning })!;
  let sse = '';
  for (const f of frames) for (const out of adapter.adaptChunk({ requestId: 'r', data: encoder.encode(f), done: false })) sse += decoder.decode(out.data);
  for (const out of adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true })) sse += decoder.decode(out.data);
  return parseSseBuffer(sse).events
    .filter((e) => e.data !== '[DONE]')
    .map((e) => ({ event: e.event, data: JSON.parse(e.data) as Json }));
}

const typed = (type: string, body: Json): string => `event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`;
const chatChunk = (delta: Json, finishReason: string | null = null): string =>
  `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', model: 'm', choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;

/** What a Chat Completions client assembles from its stream. */
function chatAnswer(events: Array<{ data: Json }>): { content: string; reasoning: string; toolCalls: Array<{ id?: string; name?: string; arguments: string }>; finishReason: string | null } {
  let content = '';
  let reasoning = '';
  let finishReason: string | null = null;
  const toolCalls: Array<{ id?: string; name?: string; arguments: string }> = [];
  for (const { data } of events) {
    const choice = data.choices?.[0];
    if (!choice) continue;
    if (typeof choice.delta?.content === 'string') content += choice.delta.content;
    if (typeof choice.delta?.reasoning_content === 'string') reasoning += choice.delta.reasoning_content;
    for (const call of choice.delta?.tool_calls ?? []) {
      const slot = (toolCalls[call.index] ??= { arguments: '' });
      if (call.id) slot.id = call.id;
      if (call.function?.name) slot.name = call.function.name;
      slot.arguments += call.function?.arguments ?? '';
    }
    if (choice.finish_reason) finishReason = choice.finish_reason;
  }
  return { content, reasoning, toolCalls, finishReason };
}

/**
 * What a Messages client assembles from its stream, checking the order the Messages API keeps: every delta of a
 * block comes between that block's `content_block_start` and its `content_block_stop`.
 */
function messagesAnswer(events: Array<{ event: string | null; data: Json }>): { blocks: Json[]; stopReason: string | null } {
  const blocks: Json[] = [];
  const open = new Set<number>();
  let stopReason: string | null = null;
  for (const { data } of events) {
    if (data.type === 'content_block_start') {
      expect(blocks[data.index], `block ${data.index} starts once`).toBeUndefined();
      blocks[data.index] = { ...data.content_block, partial_json: '' };
      open.add(data.index);
    }
    if (data.type === 'content_block_delta') {
      expect(open.has(data.index), `a delta for block ${data.index} after its stop: ${JSON.stringify(data.delta)}`).toBe(true);
      const block = blocks[data.index];
      if (data.delta.type === 'text_delta') block.text += data.delta.text;
      if (data.delta.type === 'input_json_delta') block.partial_json += data.delta.partial_json;
    }
    if (data.type === 'content_block_stop') {
      expect(open.has(data.index)).toBe(true);
      open.delete(data.index);
    }
    if (data.type === 'message_delta') stopReason = data.delta.stop_reason;
  }
  expect([...open]).toEqual([]);
  return { blocks, stopReason };
}

describe('a Messages seller\'s content that arrives in content_block_start', () => {
  const start = typed('message_start', { message: { id: 'msg_1', model: 'm', usage: { input_tokens: 10, output_tokens: 0 } } });
  const end = (stopReason: string): string[] => [
    typed('message_delta', { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 5 } }),
    typed('message_stop', {}),
  ];

  it('keeps text and thinking a block starts with, ahead of their deltas', () => {
    const events = translate(MESSAGES, CHAT, [
      start,
      typed('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: 'Weigh ', signature: '' } }),
      typed('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: 'it.' } }),
      typed('content_block_stop', { index: 0 }),
      typed('content_block_start', { index: 1, content_block: { type: 'text', text: 'Hello' } }),
      typed('content_block_delta', { index: 1, delta: { type: 'text_delta', text: ' world' } }),
      typed('content_block_stop', { index: 1 }),
      ...end('end_turn'),
    ]);
    const answer = chatAnswer(events);
    expect(answer.reasoning).toBe('Weigh it.');
    expect(answer.content).toBe('Hello world');
  });

  it('keeps a tool input that arrives whole in content_block_start, once, when no input_json_delta follows', () => {
    for (const deltas of [[], ['']]) {
      const events = translate(MESSAGES, CHAT, [
        start,
        typed('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Paris' } } }),
        ...deltas.map((partial) => typed('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: partial } })),
        typed('content_block_stop', { index: 0 }),
        ...end('tool_use'),
      ]);
      expect(chatAnswer(events).toolCalls).toEqual([{ id: 'toolu_1', name: 'get_weather', arguments: '{"city":"Paris"}' }]);
    }
  });

  it('a Messages seller\'s tool call with no input reaches Chat and Responses clients as {}', () => {
    // The documented shape of a call with no parameters: the start's `input: {}`, then one empty fragment.
    const frames = [
      start,
      typed('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_time', input: {} } }),
      typed('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '' } }),
      typed('content_block_stop', { index: 0 }),
      ...end('tool_use'),
    ];
    expect(chatAnswer(translate(MESSAGES, CHAT, frames)).toolCalls).toEqual([{ id: 'toolu_1', name: 'get_time', arguments: '{}' }]);

    const events = translate(MESSAGES, RESPONSES, frames);
    const argumentsDone = events.find((e) => e.data.type === 'response.function_call_arguments.done')!.data;
    expect(argumentsDone.arguments).toBe('{}');
    const itemDone = events.find((e) => e.data.type === 'response.output_item.done' && e.data.item.type === 'function_call')!.data;
    expect(itemDone.item.arguments).toBe('{}');
    const completed = events.find((e) => e.data.type === 'response.completed')!.data.response;
    expect(completed.output.map((item: Json) => [item.type, item.arguments])).toEqual([['function_call', '{}']]);
  });

  it('takes the streamed input over the start input when input_json_delta follows, never both', () => {
    const events = translate(MESSAGES, CHAT, [
      start,
      typed('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Paris' } } }),
      typed('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{"city":' } }),
      typed('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: ' "Rome"}' } }),
      typed('content_block_stop', { index: 0 }),
      ...end('tool_use'),
    ]);
    expect(chatAnswer(events).toolCalls).toEqual([{ id: 'toolu_1', name: 'get_weather', arguments: '{"city": "Rome"}' }]);
  });

  it('gives a Responses client the start input as the call\'s arguments', () => {
    const events = translate(MESSAGES, RESPONSES, [
      start,
      typed('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Paris' } } }),
      typed('content_block_stop', { index: 0 }),
      ...end('tool_use'),
    ]);
    const completed = events.find((e) => e.data.type === 'response.completed')!.data.response;
    expect(completed.output.map((item: Json) => [item.type, item.arguments])).toEqual([['function_call', '{"city":"Paris"}']]);
  });

  it('ignores the input of a server tool the seller ran itself', () => {
    const events = translate(MESSAGES, CHAT, [
      start,
      typed('content_block_start', { index: 0, content_block: { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: {} } }),
      typed('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{"query": "weather"}' } }),
      typed('content_block_stop', { index: 0 }),
      typed('content_block_start', { index: 1, content_block: { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [] } }),
      typed('content_block_stop', { index: 1 }),
      typed('content_block_start', { index: 2, content_block: { type: 'text', text: '' } }),
      typed('content_block_delta', { index: 2, delta: { type: 'text_delta', text: 'Sunny.' } }),
      typed('content_block_stop', { index: 2 }),
      ...end('end_turn'),
    ]);
    const answer = chatAnswer(events);
    expect(answer.toolCalls).toEqual([]);
    expect(answer.content).toBe('Sunny.');
    expect(answer.finishReason).toBe('stop');
  });
});

describe('a Messages client\'s tool blocks from a seller that interleaves parallel calls', () => {
  const call = (index: number, id: string, name: string): string =>
    chatChunk({ tool_calls: [{ index, id, type: 'function', function: { name, arguments: '' } }] });
  const args = (index: number, fragment: string): string => chatChunk({ tool_calls: [{ index, function: { arguments: fragment } }] });

  it('sends no argument fragment after a call\'s block stopped: whitespace after a whole object is dropped', () => {
    const events = translate(CHAT, MESSAGES, [
      chatChunk({ role: 'assistant', content: '' }),
      call(0, 'call_a', 'first'),
      args(0, '{"a":1}'),
      call(1, 'call_b', 'second'),
      args(0, ' \n'),
      args(1, '{"b":2}'),
      chatChunk({}, 'tool_calls'),
    ]);
    const { blocks, stopReason } = messagesAnswer(events);
    expect(blocks.map((block) => [block.name, JSON.parse(block.partial_json)])).toEqual([['first', { a: 1 }], ['second', { b: 2 }]]);
    expect(stopReason).toBe('tool_use');
  });

  it('holds a later call while the open one\'s arguments are only a scalar, not a whole object', () => {
    const events = translate(CHAT, MESSAGES, [
      chatChunk({ role: 'assistant', content: '' }),
      call(0, 'call_a', 'first'),
      args(0, '1'),
      call(1, 'call_b', 'second'),
      args(1, '{"b":2}'),
      args(0, '2'),
      chatChunk({}, 'tool_calls'),
    ]);
    const { blocks } = messagesAnswer(events);
    // A scalar is no tool input, so none of it reaches the client: the first call's input is an empty object.
    expect(blocks.map((block) => [block.name, block.partial_json ?? ''])).toEqual([['first', ''], ['second', '{"b":2}']]);
  });
});

describe('a Responses seller\'s content that arrives only in its closing events', () => {
  const created = typed('response.created', { response: { id: 'resp_1', object: 'response', model: 'm', status: 'in_progress', output: [] } });
  const messageAdded = typed('response.output_item.added', { output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'in_progress', content: [] } });
  const textDelta = (delta: string): string => typed('response.output_text.delta', { output_index: 0, item_id: 'msg_1', content_index: 0, delta });
  const textDone = (text: string): string => typed('response.output_text.done', { output_index: 0, item_id: 'msg_1', content_index: 0, text });
  const message = (text: string): Json => ({ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] });
  const messageDone = (text: string): string => typed('response.output_item.done', { output_index: 0, item: message(text) });
  const fnCall = (args: string, status = 'completed'): Json => ({ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'get_weather', arguments: args, status });
  const completed = (output: Json[]): string => typed('response.completed', {
    response: { id: 'resp_1', object: 'response', model: 'm', status: 'completed', output, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
  });

  it('takes text only the done events carry', () => {
    const events = translate(RESPONSES, CHAT, [created, messageAdded, textDone('Hello'), messageDone('Hello'), completed([message('Hello')])]);
    expect(chatAnswer(events).content).toBe('Hello');
  });

  it('adds only the rest of the text the deltas did not send, never what they did', () => {
    const events = translate(RESPONSES, CHAT, [created, messageAdded, textDelta('Hel'), textDone('Hello'), messageDone('Hello'), completed([message('Hello')])]);
    expect(chatAnswer(events).content).toBe('Hello');
    const whole = translate(RESPONSES, CHAT, [created, messageAdded, textDelta('Hel'), textDelta('lo'), textDone('Hello'), messageDone('Hello'), completed([message('Hello')])]);
    expect(chatAnswer(whole).content).toBe('Hello');
  });

  it('takes text only the item or the final response carries', () => {
    expect(chatAnswer(translate(RESPONSES, CHAT, [created, messageAdded, messageDone('Hello'), completed([message('Hello')])])).content).toBe('Hello');
    expect(chatAnswer(translate(RESPONSES, CHAT, [created, completed([message('Hello')])])).content).toBe('Hello');
  });

  it('takes arguments only function_call_arguments.done carries', () => {
    const events = translate(RESPONSES, CHAT, [
      created,
      typed('response.output_item.added', { output_index: 0, item: fnCall('', 'in_progress') }),
      typed('response.function_call_arguments.done', { output_index: 0, item_id: 'fc_1', name: 'get_weather', arguments: '{"city":"Paris"}' }),
      typed('response.output_item.done', { output_index: 0, item: fnCall('{"city":"Paris"}') }),
      completed([fnCall('{"city":"Paris"}')]),
    ]);
    const answer = chatAnswer(events);
    expect(answer.toolCalls).toEqual([{ id: 'call_1', name: 'get_weather', arguments: '{"city":"Paris"}' }]);
    expect(answer.finishReason).toBe('tool_calls');
  });

  it('adds only the rest of the arguments the deltas did not send', () => {
    const events = translate(RESPONSES, CHAT, [
      created,
      typed('response.output_item.added', { output_index: 0, item: fnCall('', 'in_progress') }),
      typed('response.function_call_arguments.delta', { output_index: 0, item_id: 'fc_1', delta: '{"city":' }),
      typed('response.function_call_arguments.done', { output_index: 0, item_id: 'fc_1', name: 'get_weather', arguments: '{"city":"Paris"}' }),
      typed('response.output_item.done', { output_index: 0, item: fnCall('{"city":"Paris"}') }),
      completed([fnCall('{"city":"Paris"}')]),
    ]);
    expect(chatAnswer(events).toolCalls).toEqual([{ id: 'call_1', name: 'get_weather', arguments: '{"city":"Paris"}' }]);
  });

  it('starts a call only the item or the final response carries', () => {
    const fromItem = translate(RESPONSES, CHAT, [created, typed('response.output_item.done', { output_index: 0, item: fnCall('{"city":"Paris"}') }), completed([fnCall('{"city":"Paris"}')])]);
    expect(chatAnswer(fromItem).toolCalls).toEqual([{ id: 'call_1', name: 'get_weather', arguments: '{"city":"Paris"}' }]);
    const fromResponse = translate(RESPONSES, CHAT, [created, completed([fnCall('{"city":"Paris"}')])]);
    expect(chatAnswer(fromResponse).toolCalls).toEqual([{ id: 'call_1', name: 'get_weather', arguments: '{"city":"Paris"}' }]);
  });

  it('finds a streamed call in the final response by its call_id, even at another output index', () => {
    // The stream put a reasoning item first; the final response leaves it out, so the call moves to index 0.
    const events = translate(RESPONSES, CHAT, [
      created,
      typed('response.output_item.added', { output_index: 0, item: { type: 'reasoning', id: 'rs_1', summary: [] } }),
      typed('response.output_item.done', { output_index: 0, item: { type: 'reasoning', id: 'rs_1', summary: [] } }),
      typed('response.output_item.added', { output_index: 1, item: fnCall('', 'in_progress') }),
      typed('response.function_call_arguments.delta', { output_index: 1, item_id: 'fc_1', delta: '{"city":"Paris"}' }),
      typed('response.output_item.done', { output_index: 1, item: fnCall('{"city":"Paris"}') }),
      completed([fnCall('{"city":"Paris"}')]),
    ]);
    expect(chatAnswer(events).toolCalls).toEqual([{ id: 'call_1', name: 'get_weather', arguments: '{"city":"Paris"}' }]);
  });

  it('starts a call only the final response carries as its own call, though it takes a streamed call\'s output index', () => {
    // The stream put a reasoning item first; the final response leaves it out, so call_2 sits where call_1 streamed.
    const reasoning = { type: 'reasoning', id: 'rs_1', summary: [] };
    const first = (args: string, status = 'completed'): Json => ({ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'first', arguments: args, status });
    const second = { type: 'function_call', id: 'fc_2', call_id: 'call_2', name: 'second', arguments: '{"b":2}', status: 'completed' };
    for (const firstArgs of ['{"a":1}', '']) {
      const events = translate(RESPONSES, CHAT, [
        created,
        typed('response.output_item.added', { output_index: 0, item: reasoning }),
        typed('response.output_item.done', { output_index: 0, item: reasoning }),
        typed('response.output_item.added', { output_index: 1, item: first('', 'in_progress') }),
        typed('response.output_item.done', { output_index: 1, item: first(firstArgs) }),
        completed([first(firstArgs), second]),
      ]);
      expect(chatAnswer(events).toolCalls, `first call's arguments ${JSON.stringify(firstArgs)}`)
        .toEqual([{ id: 'call_1', name: 'first', arguments: firstArgs }, { id: 'call_2', name: 'second', arguments: '{"b":2}' }]);
    }
  });

  it('ignores argument deltas of a call no event started, and starts the call whole from its item', () => {
    const frames = [
      created,
      typed('response.function_call_arguments.delta', { output_index: 0, item_id: 'fc_1', delta: '{"city":' }),
      typed('response.function_call_arguments.delta', { output_index: 0, item_id: 'fc_1', delta: '"Paris"}' }),
      typed('response.output_item.done', { output_index: 0, item: fnCall('{"city":"Paris"}') }),
      completed([fnCall('{"city":"Paris"}')]),
    ];
    expect(chatAnswer(translate(RESPONSES, CHAT, frames)).toolCalls).toEqual([{ id: 'call_1', name: 'get_weather', arguments: '{"city":"Paris"}' }]);
    const { blocks, stopReason } = messagesAnswer(translate(RESPONSES, MESSAGES, frames));
    expect(blocks.map((block) => [block.type, block.name, JSON.parse(block.partial_json)])).toEqual([['tool_use', 'get_weather', { city: 'Paris' }]]);
    expect(stopReason).toBe('tool_use');
  });

  it('ignores a stray argument delta on an answer with no call', () => {
    const answer = chatAnswer(translate(RESPONSES, CHAT, [
      created,
      messageAdded,
      textDelta('Hello'),
      typed('response.function_call_arguments.delta', { output_index: 3, item_id: 'fc_9', delta: '{"x":1}' }),
      textDone('Hello'),
      messageDone('Hello'),
      completed([message('Hello')]),
    ]));
    expect(answer.content).toBe('Hello');
    expect(answer.toolCalls).toEqual([]);
    expect(answer.finishReason).toBe('stop');
  });

  describe('sends text once when the closing events name other indexes than the deltas', () => {
    const delta = (body: Json, text: string): string => typed('response.output_text.delta', { content_index: 0, ...body, delta: text });
    const reasoning = { type: 'reasoning', id: 'rs_1', summary: [] };
    const cases: Array<[string, string[]]> = [
      ['deltas at output_index 1, then output_item.done with no output_index', [
        created,
        delta({ output_index: 1 }, 'Hel'),
        delta({ output_index: 1 }, 'lo'),
        typed('response.output_item.done', { item: message('Hello') }),
        completed([message('Hello')]),
      ]],
      ['a reasoning item at 0, deltas with no output_index and no message added, then output_item.done at 1', [
        created,
        typed('response.output_item.added', { output_index: 0, item: reasoning }),
        typed('response.output_item.done', { output_index: 0, item: reasoning }),
        delta({}, 'Hel'),
        delta({}, 'lo'),
        typed('response.output_item.done', { output_index: 1, item: message('Hello') }),
        completed([reasoning, message('Hello')]),
      ]],
      ['deltas that name only their item_id, then output_text.done at output_index 2 with that item_id', [
        created,
        delta({ item_id: 'msg_1' }, 'Hel'),
        delta({ item_id: 'msg_1' }, 'lo'),
        typed('response.output_text.done', { output_index: 2, item_id: 'msg_1', content_index: 0, text: 'Hello' }),
        completed([message('Hello')]),
      ]],
    ];
    for (const [name, frames] of cases) {
      it(name, () => {
        expect(chatAnswer(translate(RESPONSES, CHAT, frames)).content).toBe('Hello');
        const { blocks } = messagesAnswer(translate(RESPONSES, MESSAGES, frames));
        expect(blocks.map((block) => block.text).join('')).toBe('Hello');
      });
    }

    it('keeps two messages apart: each one\'s text once, in order', () => {
      const second = { type: 'message', id: 'msg_2', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'B', annotations: [] }] };
      const frames = [
        created,
        messageAdded,
        textDelta('A'),
        textDone('A'),
        messageDone('A'),
        typed('response.output_item.added', { output_index: 1, item: { ...second, status: 'in_progress', content: [] } }),
        typed('response.output_text.delta', { output_index: 1, item_id: 'msg_2', content_index: 0, delta: 'B' }),
        typed('response.output_text.done', { output_index: 1, item_id: 'msg_2', content_index: 0, text: 'B' }),
        typed('response.output_item.done', { output_index: 1, item: second }),
        completed([message('A'), second]),
      ];
      expect(chatAnswer(translate(RESPONSES, CHAT, frames)).content).toBe('AB');
      // A second message only its closing events carry is still sent.
      const closingOnly = [created, messageAdded, textDelta('A'), textDone('A'), messageDone('A'), typed('response.output_item.done', { output_index: 1, item: second }), completed([message('A'), second])];
      expect(chatAnswer(translate(RESPONSES, CHAT, closingOnly)).content).toBe('AB');
    });
  });

  it('gives a Messages client the closing text and call as whole blocks', () => {
    const events = translate(RESPONSES, MESSAGES, [created, messageAdded, textDone('Let me check.'), messageDone('Let me check.'), completed([message('Let me check.'), fnCall('{"city":"Paris"}')])]);
    const { blocks, stopReason } = messagesAnswer(events);
    expect(blocks.map((block) => block.type === 'text' ? ['text', block.text] : [block.type, block.name, block.partial_json]))
      .toEqual([['text', 'Let me check.'], ['tool_use', 'get_weather', '{"city":"Paris"}']]);
    expect(stopReason).toBe('tool_use');
  });
});
