import { describe, expect, it } from 'vitest';
import { transformRequest } from '../src/request-transform.js';
import { createStreamingAdapter } from '../src/stream-transform.js';
import type { ServiceApiProtocol } from '../src/types.js';
import { json, responsesSse, translate } from './buffered-support.js';
import { sseEvents, translateChatStream, type TranslatedEvent } from './chat-stream-support.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function chatAnswer(toolCalls: Array<{ id?: string; name: string; arguments: string }>): Record<string, unknown> {
  return {
    id: 'chatcmpl-1',
    object: 'chat.completion',
    model: 'example-model',
    choices: [{
      index: 0,
      finish_reason: 'tool_calls',
      message: {
        role: 'assistant',
        content: null,
        tool_calls: toolCalls.map((call) => ({
          ...(call.id !== undefined ? { id: call.id } : {}),
          type: 'function',
          function: { name: call.name, arguments: call.arguments },
        })),
      },
    }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
}

function messagesAnswer(toolUses: Array<{ id?: string; name: string }>): Record<string, unknown> {
  return {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'example-model',
    content: toolUses.map((use) => ({ type: 'tool_use', ...(use.id !== undefined ? { id: use.id } : {}), name: use.name, input: {} })),
    stop_reason: 'tool_use',
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}

function responsesAnswer(calls: Array<{ call_id: string; name: string }>): Record<string, unknown> {
  return {
    id: 'resp_1',
    object: 'response',
    model: 'example-model',
    status: 'completed',
    output: calls.map((call, index) => ({
      type: 'function_call', id: `fc_item_${index}`, call_id: call.call_id, name: call.name, arguments: '{}', status: 'completed',
    })),
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  };
}

function expectDistinct(values: unknown[]): void {
  expect(new Set(values).size).toBe(values.length);
}

function translateStream(from: ServiceApiProtocol, to: ServiceApiProtocol, sse: string): TranslatedEvent[] {
  const adapter = createStreamingAdapter({ from, to, fallbackModel: 'example-model' })!;
  let out = '';
  for (const piece of adapter.adaptChunk({ requestId: 'r', data: encoder.encode(sse), done: false })) out += decoder.decode(piece.data);
  for (const piece of adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true })) out += decoder.decode(piece.data);
  return sseEvents(out);
}

function messagesSse(toolUses: Array<{ id: string; name: string }>): string {
  const events: Array<[string, Record<string, unknown>]> = [
    ['message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'example-model', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } }],
  ];
  toolUses.forEach((use, index) => {
    events.push(['content_block_start', { index, content_block: { type: 'tool_use', id: use.id, name: use.name, input: {} } }]);
    events.push(['content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: '{}' } }]);
    events.push(['content_block_stop', { index }]);
  });
  events.push(['message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 1 } }]);
  events.push(['message_stop', {}]);
  return events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`).join('');
}

/** A Responses client's items and calls of one streamed answer: the added, the done and the final response's. */
function responsesStreamIds(events: TranslatedEvent[]): {
  added: Array<{ id: string; call_id: string }>;
  done: Array<{ id: string; call_id: string }>;
  argumentsDone: Array<{ item_id: string; call_id: string }>;
  final: Array<{ id: string; call_id: string }>;
} {
  const calls = (items: Array<Record<string, any>>) => items.filter((item) => item.type === 'function_call').map((item) => ({ id: item.id, call_id: item.call_id }));
  const end = events.find((e) => e.data.type === 'response.completed')!;
  return {
    added: calls(events.filter((e) => e.data.type === 'response.output_item.added').map((e) => e.data.item)),
    done: calls(events.filter((e) => e.data.type === 'response.output_item.done').map((e) => e.data.item)),
    argumentsDone: events.filter((e) => e.data.type === 'response.function_call_arguments.done').map((e) => ({ item_id: e.data.item_id, call_id: e.data.call_id })),
    final: calls(end.data.response.output),
  };
}

describe('tool call ids in one translated answer', () => {
  it('give two Responses items distinct ids when the calls differ only by the fc_ prefix, in a whole answer', () => {
    const body = json(translate('openai-chat-completions', 'openai-responses', 200, chatAnswer([
      { id: 'abc', name: 'a', arguments: '{}' },
      { id: 'fc_abc', name: 'b', arguments: '{}' },
    ])));
    const calls = body.output.filter((item: Record<string, any>) => item.type === 'function_call');
    expectDistinct(calls.map((item: Record<string, any>) => item.id));
    // The seller's call ids are distinct already: they stay as they are.
    expect(calls.map((item: Record<string, any>) => item.call_id)).toEqual(['abc', 'fc_abc']);
    expect(calls[0].id).toBe('fc_abc');
  });

  it('give two Responses items distinct ids when the calls differ only by the fc_ prefix, in a stream', () => {
    const events = translateStream('anthropic-messages', 'openai-responses', messagesSse([
      { id: 'abc', name: 'a' },
      { id: 'fc_abc', name: 'b' },
    ]));
    const ids = responsesStreamIds(events);
    expect(ids.added.map((call) => call.call_id)).toEqual(['abc', 'fc_abc']);
    expectDistinct(ids.added.map((call) => call.id));
    // Each done event names the item its added event opened.
    expect(ids.done).toEqual(ids.added);
    expect(ids.argumentsDone.map((e) => ({ id: e.item_id, call_id: e.call_id }))).toEqual(ids.added);
    expect(ids.final).toEqual(ids.added);
    const deltas = events.filter((e) => e.data.type === 'response.function_call_arguments.delta').map((e) => e.data.item_id);
    expect(deltas).toEqual(ids.added.map((call) => call.id));
  });

  it('never make up a call id a seller gave another call of the same answer', () => {
    const body = json(translate('openai-chat-completions', 'openai-responses', 200, chatAnswer([
      { name: 'a', arguments: '{}' },
      { id: 'call_1', name: 'b', arguments: '{}' },
    ])));
    const calls = body.output.filter((item: Record<string, any>) => item.type === 'function_call');
    expectDistinct(calls.map((item: Record<string, any>) => item.call_id));
    expectDistinct(calls.map((item: Record<string, any>) => item.id));
    // The seller's own id stays; only the made-up one moves out of its way.
    expect(calls[1].call_id).toBe('call_1');
  });

  it('never make up a call id a seller gave another call of the same stream', () => {
    const events = translateChatStream('openai-responses', [
      `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'example-model', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, type: 'function', function: { name: 'a', arguments: '{}' } }] }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'example-model', choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: 'call_1', type: 'function', function: { name: 'b', arguments: '{}' } }] }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'example-model', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
    ]);
    const ids = responsesStreamIds(events);
    expect(ids.added).toHaveLength(2);
    expectDistinct(ids.added.map((call) => call.call_id));
    expectDistinct(ids.added.map((call) => call.id));
    expect(ids.done).toEqual(ids.added);
    expect(ids.final).toEqual(ids.added);
  });

  it('keep ids that do not collide unchanged', () => {
    const body = json(translate('openai-chat-completions', 'openai-responses', 200, chatAnswer([
      { id: 'call_a', name: 'a', arguments: '{}' },
      { id: 'call_b', name: 'b', arguments: '{}' },
    ])));
    const calls = body.output.filter((item: Record<string, any>) => item.type === 'function_call');
    expect(calls.map((item: Record<string, any>) => [item.id, item.call_id])).toEqual([['fc_call_a', 'call_a'], ['fc_call_b', 'call_b']]);
    const messages = json(translate('openai-chat-completions', 'anthropic-messages', 200, chatAnswer([
      { id: 'call_a', name: 'a', arguments: '{}' },
      { id: 'call_b', name: 'b', arguments: '{}' },
    ])));
    expect(messages.content.map((block: Record<string, any>) => block.id)).toEqual(['call_a', 'call_b']);
  });

  it('give a Chat client distinct tool call ids for Responses calls that differ only by the fc_ prefix', () => {
    const body = json(translate('openai-responses', 'openai-chat-completions', 200, responsesAnswer([
      { call_id: 'abc', name: 'a' },
      { call_id: 'fc_abc', name: 'b' },
    ])));
    const ids = body.choices[0].message.tool_calls.map((call: Record<string, any>) => call.id);
    expect(ids).toHaveLength(2);
    expectDistinct(ids);
    expect(ids[0]).toBe('abc');
  });

  it('give a Chat client distinct tool call ids for streamed Responses calls that differ only by the fc_ prefix', () => {
    const sse = responsesSse([
      ['response.created', { response: { id: 'resp_1', object: 'response', model: 'example-model', status: 'in_progress', output: [] } }],
      ['response.output_item.added', { output_index: 0, item: { type: 'function_call', id: 'fc_item_0', call_id: 'abc', name: 'a', arguments: '', status: 'in_progress' } }],
      ['response.function_call_arguments.delta', { output_index: 0, item_id: 'fc_item_0', delta: '{"x":1}' }],
      ['response.output_item.done', { output_index: 0, item: { type: 'function_call', id: 'fc_item_0', call_id: 'abc', name: 'a', arguments: '{"x":1}', status: 'completed' } }],
      ['response.output_item.added', { output_index: 1, item: { type: 'function_call', id: 'fc_item_1', call_id: 'fc_abc', name: 'b', arguments: '', status: 'in_progress' } }],
      ['response.output_item.done', { output_index: 1, item: { type: 'function_call', id: 'fc_item_1', call_id: 'fc_abc', name: 'b', arguments: '{"y":2}', status: 'completed' } }],
      ['response.completed', { response: { id: 'resp_1', object: 'response', model: 'example-model', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }],
    ]);
    const events = translateStream('openai-responses', 'openai-chat-completions', sse);
    const starts = events.flatMap((e) => e.data.choices?.[0]?.delta?.tool_calls ?? []).filter((call: Record<string, any>) => call.id);
    expect(starts.map((call: Record<string, any>) => call.index)).toEqual([0, 1]);
    expectDistinct(starts.map((call: Record<string, any>) => call.id));
    // Each call's arguments reach the call they belong to.
    const argumentsOf = (index: number) => events.flatMap((e) => e.data.choices?.[0]?.delta?.tool_calls ?? [])
      .filter((call: Record<string, any>) => call.index === index).map((call: Record<string, any>) => call.function?.arguments ?? '').join('');
    expect(argumentsOf(0)).toBe('{"x":1}');
    expect(argumentsOf(1)).toBe('{"y":2}');
  });

  it('give a Messages client distinct tool_use ids for Responses calls that differ only by the fc_ prefix', () => {
    const body = json(translate('openai-responses', 'anthropic-messages', 200, responsesAnswer([
      { call_id: 'abc', name: 'a' },
      { call_id: 'fc_abc', name: 'b' },
    ])));
    const ids = body.content.filter((block: Record<string, any>) => block.type === 'tool_use').map((block: Record<string, any>) => block.id);
    expect(ids).toHaveLength(2);
    expectDistinct(ids);
  });

  it('give a Messages client distinct, non-empty tool_use ids for Responses calls with no call_id', () => {
    const body = json(translate('openai-responses', 'anthropic-messages', 200, {
      id: 'resp_1', object: 'response', model: 'example-model', status: 'completed',
      output: [
        { type: 'function_call', name: 'a', arguments: '{}', status: 'completed' },
        { type: 'function_call', name: 'b', arguments: '{}', status: 'completed' },
      ],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    }));
    const ids = body.content.filter((block: Record<string, any>) => block.type === 'tool_use').map((block: Record<string, any>) => block.id);
    expect(ids).toHaveLength(2);
    expectDistinct(ids);
    for (const id of ids) expect(id.length).toBeGreaterThan(0);
  });

  it('give a Chat client distinct tool call ids for streamed Messages tool uses that repeat one id', () => {
    const sse = messagesSse([{ id: 'call_2', name: 'a' }, { id: 'call_2', name: 'b' }]);
    const events = translateStream('anthropic-messages', 'openai-chat-completions', sse);
    const starts = events.flatMap((e) => e.data.choices?.[0]?.delta?.tool_calls ?? []).filter((call: Record<string, any>) => call.id);
    expect(starts).toHaveLength(2);
    expectDistinct(starts.map((call: Record<string, any>) => call.id));
    expect(starts[0].id).toBe('call_2');
  });

  it('give a Messages client distinct tool_use ids in a stream', () => {
    const sse = responsesSse([
      ['response.created', { response: { id: 'resp_1', object: 'response', model: 'example-model', status: 'in_progress', output: [] } }],
      ['response.output_item.added', { output_index: 0, item: { type: 'function_call', id: 'fc_item_0', call_id: 'abc', name: 'a', arguments: '', status: 'in_progress' } }],
      ['response.output_item.done', { output_index: 0, item: { type: 'function_call', id: 'fc_item_0', call_id: 'abc', name: 'a', arguments: '{}', status: 'completed' } }],
      ['response.output_item.added', { output_index: 1, item: { type: 'function_call', id: 'fc_item_1', call_id: 'fc_abc', name: 'b', arguments: '', status: 'in_progress' } }],
      ['response.output_item.done', { output_index: 1, item: { type: 'function_call', id: 'fc_item_1', call_id: 'fc_abc', name: 'b', arguments: '{}', status: 'completed' } }],
      ['response.completed', { response: { id: 'resp_1', object: 'response', model: 'example-model', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }],
    ]);
    const events = translateStream('openai-responses', 'anthropic-messages', sse);
    const ids = events.filter((e) => e.data.type === 'content_block_start' && e.data.content_block.type === 'tool_use').map((e) => e.data.content_block.id);
    expect(ids).toHaveLength(2);
    expectDistinct(ids);
    expect(ids[0]).toBe('abc');
  });

  it('keep two client calls that differ only by the fc_ prefix apart for a Responses seller, each with its own output', () => {
    const transformed = transformRequest({
      requestId: 'r',
      method: 'POST',
      path: '/v1/messages',
      headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
      body: encoder.encode(JSON.stringify({
        model: 'example-model',
        max_tokens: 64,
        messages: [
          { role: 'user', content: 'Look twice' },
          { role: 'assistant', content: [
            { type: 'tool_use', id: 'abc', name: 'a', input: {} },
            { type: 'tool_use', id: 'fc_abc', name: 'b', input: {} },
          ] },
          { role: 'user', content: [
            { type: 'tool_result', tool_use_id: 'abc', content: 'first' },
            { type: 'tool_result', tool_use_id: 'fc_abc', content: 'second' },
          ] },
        ],
      })),
    }, { from: 'anthropic-messages', to: 'openai-responses' });
    const sent = JSON.parse(decoder.decode(transformed!.request.body)) as Record<string, any>;
    const calls = sent.input.filter((item: Record<string, any>) => item.type === 'function_call');
    const outputs = sent.input.filter((item: Record<string, any>) => item.type === 'function_call_output');
    expect(calls).toHaveLength(2);
    expectDistinct(calls.map((item: Record<string, any>) => item.call_id));
    expectDistinct(calls.map((item: Record<string, any>) => item.id));
    // Each output answers the call it answered for the client.
    const outputOf = (name: string) => outputs.find((output: Record<string, any>) => output.call_id === calls.find((call: Record<string, any>) => call.name === name).call_id);
    expect(JSON.stringify(outputOf('a').output)).toContain('first');
    expect(JSON.stringify(outputOf('b').output)).toContain('second');
    // A call that collides with none keeps the id it always had.
    expect(calls[0].call_id).toBe('fc_abc');
  });
});

function sentBody(from: ServiceApiProtocol, to: ServiceApiProtocol, path: string, body: Record<string, unknown>): Record<string, any> {
  const transformed = transformRequest({
    requestId: 'r',
    method: 'POST',
    path,
    headers: { 'content-type': 'application/json', ...(from === 'anthropic-messages' ? { 'anthropic-version': '2023-06-01' } : {}) },
    body: encoder.encode(JSON.stringify(body)),
  }, { from, to });
  return JSON.parse(decoder.decode(transformed!.request.body)) as Record<string, any>;
}

/** A Chat history of two assistant turns, each calling with `ids[i]` and answered with `results[i]`. */
function chatHistory(ids: [string, string], results: [string, string] = ['sunny', 'rainy']): Record<string, unknown> {
  return {
    model: 'example-model',
    messages: [
      { role: 'user', content: 'Weather in Paris, then in Rome?' },
      { role: 'assistant', content: null, tool_calls: [{ id: ids[0], type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }] },
      { role: 'tool', tool_call_id: ids[0], content: results[0] },
      { role: 'assistant', content: null, tool_calls: [{ id: ids[1], type: 'function', function: { name: 'get_weather', arguments: '{"city":"Rome"}' } }] },
      { role: 'tool', tool_call_id: ids[1], content: results[1] },
    ],
  };
}

describe('a tool call id a Chat history reuses in a later turn', () => {
  const reused: [string, string] = ['functions.get_weather:0', 'functions.get_weather:0'];

  it('reaches a Responses seller as two calls with distinct ids, each output after the call it answers', () => {
    const sent = sentBody('openai-chat-completions', 'openai-responses', '/v1/chat/completions', chatHistory(reused));
    const items = sent.input.filter((item: Record<string, any>) => item.type === 'function_call' || item.type === 'function_call_output');
    expect(items.map((item: Record<string, any>) => item.type)).toEqual(['function_call', 'function_call_output', 'function_call', 'function_call_output']);
    const [first, firstOutput, second, secondOutput] = items;
    expectDistinct([first.call_id, second.call_id]);
    expectDistinct([first.id, second.id]);
    expect(firstOutput.call_id).toBe(first.call_id);
    expect(firstOutput.output).toBe('sunny');
    expect(secondOutput.call_id).toBe(second.call_id);
    expect(secondOutput.output).toBe('rainy');
  });

  it('reaches a Messages seller as two tool_use blocks with distinct ids, each result naming its own call', () => {
    const sent = sentBody('openai-chat-completions', 'anthropic-messages', '/v1/chat/completions', chatHistory(reused));
    const blocks = sent.messages.flatMap((message: Record<string, any>) => message.content)
      .filter((block: Record<string, any>) => block.type === 'tool_use' || block.type === 'tool_result');
    expect(blocks.map((block: Record<string, any>) => block.type)).toEqual(['tool_use', 'tool_result', 'tool_use', 'tool_result']);
    const [first, firstResult, second, secondResult] = blocks;
    expectDistinct([first.id, second.id]);
    expect(firstResult.tool_use_id).toBe(first.id);
    expect(JSON.stringify(firstResult.content)).toContain('sunny');
    expect(secondResult.tool_use_id).toBe(second.id);
    expect(JSON.stringify(secondResult.content)).toContain('rainy');
  });

  it('leaves a history with distinct ids as it was', () => {
    const responses = sentBody('openai-chat-completions', 'openai-responses', '/v1/chat/completions', chatHistory(['call_a', 'call_b']));
    expect(responses.input.filter((item: Record<string, any>) => item.type !== 'message').map((item: Record<string, any>) => item.call_id))
      .toEqual(['fc_call_a', 'fc_call_a', 'fc_call_b', 'fc_call_b']);
    const messages = sentBody('openai-chat-completions', 'anthropic-messages', '/v1/chat/completions', chatHistory(['call_a', 'call_b']));
    expect(messages.messages.flatMap((message: Record<string, any>) => message.content)
      .filter((block: Record<string, any>) => block.type === 'tool_use' || block.type === 'tool_result')
      .map((block: Record<string, any>) => block.id ?? block.tool_use_id)).toEqual(['call_a', 'call_a', 'call_b', 'call_b']);
  });
});

describe('a long tool call id at a Responses seller', () => {
  /** Responses create, function_call_output.call_id: "minLength: 1, maxLength: 64". */
  const MAX = 64;
  const id = (length: number, start = 'call_'): string => (start + 'x'.repeat(length)).slice(0, length);
  const base = id(61, 'k');
  const ids = [id(62), id(64, 'call-'), id(100, 'callX'), base, `fc_${base}`];

  const chatRequest = {
    model: 'example-model',
    messages: [
      { role: 'user', content: 'Go' },
      { role: 'assistant', content: null, tool_calls: ids.map((callId, index) => ({ id: callId, type: 'function', function: { name: `tool_${index}`, arguments: '{}' } })) },
      ...ids.map((callId, index) => ({ role: 'tool', tool_call_id: callId, content: `result ${index}` })),
    ],
  };
  const messagesRequest = {
    model: 'example-model',
    max_tokens: 64,
    messages: [
      { role: 'user', content: 'Go' },
      { role: 'assistant', content: ids.map((callId, index) => ({ type: 'tool_use', id: callId, name: `tool_${index}`, input: {} })) },
      { role: 'user', content: ids.map((callId, index) => ({ type: 'tool_result', tool_use_id: callId, content: `result ${index}` })) },
    ],
  };

  for (const [from, path, request] of [
    ['openai-chat-completions', '/v1/chat/completions', chatRequest],
    ['anthropic-messages', '/v1/messages', messagesRequest],
  ] as const) {
    it(`fits within 64 characters, from ${from}, each output still naming its call, the same every time`, () => {
      const sent = sentBody(from, 'openai-responses', path, request);
      const calls = sent.input.filter((item: Record<string, any>) => item.type === 'function_call');
      const outputs = sent.input.filter((item: Record<string, any>) => item.type === 'function_call_output');
      expect(calls).toHaveLength(ids.length);
      for (const item of [...calls, ...outputs]) {
        expect(item.call_id.length).toBeLessThanOrEqual(MAX);
        if (item.id !== undefined) expect(item.id.length).toBeLessThanOrEqual(MAX);
      }
      expectDistinct(calls.map((call: Record<string, any>) => call.call_id));
      expectDistinct(calls.map((call: Record<string, any>) => call.id));
      // Each output answers the call it answered for the client.
      calls.forEach((call: Record<string, any>, index: number) => {
        expect(call.name).toBe(`tool_${index}`);
        const output = outputs.find((candidate: Record<string, any>) => candidate.call_id === call.call_id);
        expect(JSON.stringify(output.output)).toContain(`result ${index}`);
      });
      // The same request is the same body again, so a seller's prompt cache still matches it.
      expect(sentBody(from, 'openai-responses', path, request)).toEqual(sent);
    });
  }
});
