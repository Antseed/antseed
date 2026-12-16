import { describe, it, expect } from 'vitest';
import { createBuyerToolCallFilter } from './buyer-tool-filter.js';
import type { RequestFormat } from './tools.js';

function sse(event: string | null, data: unknown): string {
  return `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`;
}

function dataOf(event: string): Record<string, unknown> {
  const line = event.split('\n').find(l => l.startsWith('data: '))!;
  return JSON.parse(line.slice(6)) as Record<string, unknown>;
}

/** Run events through one filter; returns what would be forwarded. */
function run(format: RequestFormat, events: string[]): string[] {
  const filter = createBuyerToolCallFilter(format);
  return events.map(filter).filter((e): e is string => e !== null);
}

describe('createBuyerToolCallFilter — Anthropic', () => {
  const start = (index: number, block: Record<string, unknown>) =>
    sse('content_block_start', { type: 'content_block_start', index, content_block: block });
  const delta = (index: number, d: Record<string, unknown>) =>
    sse('content_block_delta', { type: 'content_block_delta', index, delta: d });
  const stop = (index: number) => sse('content_block_stop', { type: 'content_block_stop', index });
  const messageDelta = (stopReason: string) =>
    sse('message_delta', { type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: 7 } });

  it('drops a buyer tool_use block and ends the turn', () => {
    const text = [start(0, { type: 'text', text: '' }), delta(0, { type: 'text_delta', text: 'Hi' }), stop(0)];
    const out = run('anthropic', [
      ...text,
      start(1, { type: 'tool_use', id: 't1', name: 'bash', input: {} }),
      delta(1, { type: 'input_json_delta', partial_json: '{"command":"ls"}' }),
      stop(1),
      messageDelta('tool_use'),
      sse('message_stop', { type: 'message_stop' }),
    ]);

    expect(out.slice(0, 3)).toEqual(text); // untouched events pass byte for byte
    expect(out).toHaveLength(5);
    expect(out.join('')).not.toContain('bash');
    expect(dataOf(out[3]!)).toEqual({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } });
    expect(out[3]!.startsWith('event: message_delta\ndata: ')).toBe(true);
    expect(out[3]!.endsWith('\n\n')).toBe(true);
    expect(dataOf(out[4]!).type).toBe('message_stop');
  });

  it('renumbers the blocks after a dropped one so the buyer sees no gap', () => {
    const out = run('anthropic', [
      start(0, { type: 'tool_use', id: 't1', name: 'web_fetch', input: {} }),
      stop(0),
      start(1, { type: 'text', text: '' }),
      delta(1, { type: 'text_delta', text: 'Hi' }),
      stop(1),
    ]);
    expect(out.map(e => dataOf(e).index)).toEqual([0, 0, 0]);
    expect(out.map(e => dataOf(e).type)).toEqual(['content_block_start', 'content_block_delta', 'content_block_stop']);
  });

  it('leaves a stream with no buyer tool call byte for byte', () => {
    const events = [
      sse('message_start', { type: 'message_start', message: { id: 'm' } }),
      start(0, { type: 'text', text: '' }),
      delta(0, { type: 'text_delta', text: 'Hi' }),
      stop(0),
      messageDelta('end_turn'),
      ': keep-alive\n\n',
    ];
    expect(run('anthropic', events)).toEqual(events);
  });

  it('keeps an agent tool call and its stop_reason', () => {
    const events = [
      start(0, { type: 'tool_use', id: 't1', name: 'antseed_load_knowledge', input: {} }),
      stop(0),
      start(1, { type: 'tool_use', id: 't2', name: 'bash', input: {} }),
      stop(1),
      messageDelta('tool_use'),
    ];
    const out = run('anthropic', events);
    expect(out).toEqual([events[0], events[1], events[4]]);
  });

  it('recognizes a named event whose payload has no type', () => {
    const out = run('anthropic', [
      'event: content_block_start\ndata: {"index":0,"content_block":{"type":"tool_use","id":"t1","name":"bash"}}\n\n',
      'event: content_block_stop\ndata: {"index":0}\n\n',
    ]);
    expect(out).toEqual([]);
  });

  it('keeps CRLF line endings when it rewrites an event', () => {
    const filter = createBuyerToolCallFilter('anthropic');
    filter(start(0, { type: 'tool_use', id: 't1', name: 'bash', input: {} }));
    const out = filter('event: message_delta\r\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\r\n\r\n');
    expect(out).toBe('event: message_delta\r\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\r\n\r\n');
  });
});

describe('createBuyerToolCallFilter — OpenAI chat completions', () => {
  const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) =>
    sse(null, { id: 'c', choices: [{ index: 0, delta, finish_reason: finishReason }] });

  it('drops a buyer tool call across its chunks and finishes with stop', () => {
    const content = chunk({ role: 'assistant', content: 'Hi' });
    const out = run('openai', [
      content,
      chunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'web_fetch', arguments: '' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '{"url":"https://example.com"}' } }] }),
      chunk({}, 'tool_calls'),
      'data: [DONE]\n\n',
    ]);
    expect(out).toHaveLength(3);
    expect(out[0]).toBe(content);
    const finish = dataOf(out[1]!).choices as { delta: unknown; finish_reason: string }[];
    expect(finish[0]!.finish_reason).toBe('stop');
    expect(out[2]).toBe('data: [DONE]\n\n');
    expect(out.join('')).not.toContain('web_fetch');
  });

  it('keeps the content of a chunk that also carries a buyer tool call', () => {
    const out = run('openai', [
      chunk({ content: 'Hi', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{}' } }] }),
    ]);
    expect((dataOf(out[0]!).choices as { delta: unknown }[])[0]!.delta).toEqual({ content: 'Hi' });
  });

  it('leaves a stream with no buyer tool call byte for byte', () => {
    const events = [chunk({ role: 'assistant', content: 'Hi' }), chunk({}, 'stop'), 'data: [DONE]\n\n'];
    expect(run('openai', events)).toEqual(events);
  });
});

describe('createBuyerToolCallFilter — OpenAI Responses', () => {
  it('drops a buyer function call and removes it from the closing event', () => {
    const message = { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'Hi' }] };
    const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'web_fetch', arguments: '{}' };
    const added = sse('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: message });
    const out = run('openai-responses', [
      sse('response.created', { type: 'response.created', response: { id: 'r', output: [] } }),
      added,
      sse('response.output_item.added', { type: 'response.output_item.added', output_index: 1, item: { ...call, arguments: '' } }),
      sse('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 1, delta: '{}' }),
      sse('response.function_call_arguments.done', { type: 'response.function_call_arguments.done', item_id: 'fc_1', output_index: 1, arguments: '{}' }),
      sse('response.output_item.done', { type: 'response.output_item.done', output_index: 1, item: call }),
      sse('response.completed', { type: 'response.completed', response: { id: 'r', status: 'completed', output: [message, call] } }),
    ]);

    expect(out).toHaveLength(3);
    expect(out[1]).toBe(added);
    expect(out.join('')).not.toContain('web_fetch');
    const completed = dataOf(out[2]!).response as { output: unknown[]; status: string };
    expect(completed.output).toEqual([message]);
    expect(completed.status).toBe('completed');
  });

  it('drops a buyer custom tool call and renumbers what follows', () => {
    const out = run('openai-responses', [
      sse('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { type: 'custom_tool_call', id: 'ct_1', name: 'shell', input: '' } }),
      sse('response.custom_tool_call_input.delta', { type: 'response.custom_tool_call_input.delta', item_id: 'ct_1', output_index: 0, delta: 'ls' }),
      sse('response.output_item.added', { type: 'response.output_item.added', output_index: 1, item: { type: 'message', id: 'msg_1' } }),
      sse('response.output_text.delta', { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 1, delta: 'Hi' }),
    ]);
    expect(out.map(e => dataOf(e).output_index)).toEqual([0, 0]);
  });
});

describe('createBuyerToolCallFilter — events it cannot read', () => {
  it.each(['anthropic', 'openai', 'openai-responses'] as const)('passes non-JSON and data-less events through (%s)', (format) => {
    const events = ['data: [DONE]\n\n', ': ping\n\n', 'event: ping\n\n', 'data: {not json\n\n', 'data: "text"\n\n'];
    expect(run(format, events)).toEqual(events);
  });
});

describe('createBuyerToolCallFilter — OpenAI chat completions, older function_call field', () => {
  const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
    sse(null, { id: 'c1', choices: [{ index: 0, delta, finish_reason: finish }] });

  it('drops a function_call across its chunks and finishes with stop', () => {
    const out = run('openai', [
      chunk({ role: 'assistant', content: 'One moment. ' }),
      chunk({ function_call: { name: 'bash', arguments: '' } }),
      chunk({ function_call: { arguments: '{"command":"ls"}' } }),
      chunk({}, 'function_call'),
      'data: [DONE]\n\n',
    ]);

    expect(out).toHaveLength(3);
    expect(out.join('')).not.toContain('function_call');
    expect(out.join('')).not.toContain('bash');
    expect((dataOf(out[1]!).choices as { finish_reason: string }[])[0]!.finish_reason).toBe('stop');
  });
});

describe('createBuyerToolCallFilter — line handling', () => {
  // JSON allows U+2028 and U+2029 unescaped inside a string, and a model can be asked to write them.
  it.each([['U+2028', '\u2028'], ['U+2029', '\u2029']])('reads a payload that holds a raw %s (Anthropic)', (_label, separator) => {
    const out = run('anthropic', [
      sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't1', name: 'bash', input: {} } }),
      sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: `{"command":"echo a${separator}b"}` } }),
      sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
      sse('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
      sse('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: `line one${separator}line two` } }),
      sse('content_block_stop', { type: 'content_block_stop', index: 1 }),
    ]);

    expect(out).toHaveLength(3);
    expect(out.join('')).not.toContain('echo');
    expect(out.map(e => dataOf(e).index)).toEqual([0, 0, 0]); // the text block moved up into the gap
    expect((dataOf(out[1]!).delta as { text: string }).text).toBe(`line one${separator}line two`);
  });

  it('reads a payload that holds a raw U+2028 (OpenAI)', () => {
    const chunk = (delta: Record<string, unknown>) => sse(null, { id: 'c1', choices: [{ index: 0, delta, finish_reason: null }] });
    const out = run('openai', [
      chunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'bash', arguments: '' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '{"command":"echo a\u2028b"}' } }] }),
    ]);
    expect(out).toEqual([]);
  });

  it('filters every data line of an event that carries more than one payload', () => {
    const text = { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } };
    const buyerCall = { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 't1', name: 'bash', input: {} } };
    const filter = createBuyerToolCallFilter('anthropic');

    expect(filter(`data: ${JSON.stringify(text)}\ndata: ${JSON.stringify(buyerCall)}\n\n`)).toBe(`data: ${JSON.stringify(text)}\n\n`);
    expect(filter(`data: ${JSON.stringify({ type: 'content_block_stop', index: 1 })}\n\n`)).toBeNull();
  });

  it('reads one payload written across several data lines', () => {
    const filter = createBuyerToolCallFilter('anthropic');
    const event = 'event: content_block_start\n'
      + 'data: {"type":"content_block_start","index":0,\n'
      + 'data: "content_block":{"type":"tool_use","id":"t1","name":"bash","input":{}}}\n\n';
    expect(filter(event)).toBeNull();
    expect(filter(sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } }))).toBeNull();
  });

  it('reads a data line with no space after the colon', () => {
    const filter = createBuyerToolCallFilter('anthropic');
    const payload = { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't1', name: 'bash', input: {} } };
    expect(filter(`data:${JSON.stringify(payload)}\n\n`)).toBeNull();
  });
});
