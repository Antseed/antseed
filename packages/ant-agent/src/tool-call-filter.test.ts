import { describe, it, expect } from 'vitest';
import { type DroppedCalls, createToolCallFilter } from './tool-call-filter.js';
import { DROPPED_TOOL_CALL_NOTICE, UNFINISHED_ANSWER_NOTICE, type RequestFormat } from './tools.js';

function sse(event: string | null, data: unknown): string {
  return `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`;
}

function dataOf(event: string): Record<string, unknown> {
  const line = event.split('\n').find(l => l.startsWith('data: '))!;
  return JSON.parse(line.slice(6)) as Record<string, unknown>;
}

/** Run events through one filter; returns what would be forwarded. */
function run(format: RequestFormat, events: string[], drop: DroppedCalls = 'buyer'): string[] {
  const filter = createToolCallFilter(format, drop);
  return events.flatMap(filter);
}

describe('createToolCallFilter — Anthropic', () => {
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
    const filter = createToolCallFilter('anthropic', 'buyer');
    filter(start(0, { type: 'tool_use', id: 't1', name: 'bash', input: {} }));
    const out = filter('event: message_delta\r\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\r\n\r\n');
    expect(out.at(-1)).toBe('event: message_delta\r\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\r\n\r\n');
  });
});

describe('createToolCallFilter — OpenAI chat completions', () => {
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

describe('createToolCallFilter — OpenAI Responses', () => {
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

describe('createToolCallFilter — events it cannot read', () => {
  it.each(['anthropic', 'openai', 'openai-responses'] as const)('passes non-JSON and data-less events through (%s)', (format) => {
    const events = ['data: [DONE]\n\n', ': ping\n\n', 'event: ping\n\n', 'data: {not json\n\n', 'data: "text"\n\n'];
    expect(run(format, events)).toEqual(events);
  });
});

describe('createToolCallFilter — OpenAI chat completions, older function_call field', () => {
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

describe('createToolCallFilter — line handling', () => {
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
    const filter = createToolCallFilter('anthropic', 'buyer');

    expect(filter(`data: ${JSON.stringify(text)}\ndata: ${JSON.stringify(buyerCall)}\n\n`)).toEqual([`data: ${JSON.stringify(text)}\n\n`]);
    expect(filter(`data: ${JSON.stringify({ type: 'content_block_stop', index: 1 })}\n\n`)).toEqual([]);
  });

  it('reads one payload written across several data lines', () => {
    const filter = createToolCallFilter('anthropic', 'buyer');
    const event = 'event: content_block_start\n'
      + 'data: {"type":"content_block_start","index":0,\n'
      + 'data: "content_block":{"type":"tool_use","id":"t1","name":"bash","input":{}}}\n\n';
    expect(filter(event)).toEqual([]);
    expect(filter(sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } }))).toEqual([]);
  });

  it('reads a data line with no space after the colon', () => {
    const filter = createToolCallFilter('anthropic', 'buyer');
    const payload = { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't1', name: 'bash', input: {} } };
    expect(filter(`data:${JSON.stringify(payload)}\n\n`)).toEqual([]);
  });
});

describe('createToolCallFilter — nothing left to read', () => {
  it('Anthropic: sends the notice as a text block before the turn ends', () => {
    const out = run('anthropic', [
      sse('message_start', { type: 'message_start', message: { id: 'm' } }),
      sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
      sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
      sse('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 't1', name: 'bash', input: {} } }),
      sse('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{}' } }),
      sse('content_block_stop', { type: 'content_block_stop', index: 1 }),
      sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 7 } }),
      sse('message_stop', { type: 'message_stop' }),
    ]);

    expect(out.map(e => dataOf(e)).slice(3)).toEqual([
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: DROPPED_TOOL_CALL_NOTICE } },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } },
      { type: 'message_stop' },
    ]);
    expect(out[3]!.startsWith('event: content_block_start\n')).toBe(true);
  });

  it('OpenAI: sends the notice as content before the finishing chunk', () => {
    const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
      sse(null, { id: 'c1', model: 'gpt', choices: [{ index: 0, delta, finish_reason: finish }] });
    const out = run('openai', [
      chunk({ role: 'assistant', content: '' }),
      chunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{}' } }] }),
      chunk({}, 'tool_calls'),
    ]);

    expect(out.map(e => (dataOf(e).choices as unknown[])[0])).toEqual([
      { index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null },
      { index: 0, delta: { content: DROPPED_TOOL_CALL_NOTICE }, finish_reason: null },
      { index: 0, delta: {}, finish_reason: 'stop' },
    ]);
    expect(dataOf(out[1]!)).toMatchObject({ id: 'c1', model: 'gpt' });
  });

  it('Responses: sends the notice as a message item and lists it in the closing event', () => {
    const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'bash', arguments: '{}' };
    const out = run('openai-responses', [
      sse('response.created', { type: 'response.created', response: { id: 'r', output: [] } }),
      sse('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { ...call, arguments: '' } }),
      sse('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: call }),
      sse('response.completed', { type: 'response.completed', response: { id: 'r', status: 'completed', output: [call], usage: { output_tokens: 7 } } }),
    ]);

    const data = out.map(e => dataOf(e));
    expect(data.map(d => d.type)).toEqual([
      'response.created', 'response.output_item.added', 'response.content_part.added', 'response.output_text.delta',
      'response.output_text.done', 'response.content_part.done', 'response.output_item.done', 'response.completed',
    ]);
    expect(data.slice(1, 7).every(d => d.output_index === 0)).toBe(true);
    expect(data[3]!.delta).toBe(DROPPED_TOOL_CALL_NOTICE);
    const closing = data[7]!.response as { output: { type: string; content: { text: string }[] }[]; usage: unknown };
    expect(closing.output.map(o => o.type)).toEqual(['message']);
    expect(closing.output[0]!.content[0]!.text).toBe(DROPPED_TOOL_CALL_NOTICE);
    expect(closing.usage).toEqual({ output_tokens: 7 });
  });

  it('adds no notice when the model wrote text', () => {
    const text = run('anthropic', [
      sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Sure.' } }),
      sse('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 't1', name: 'bash', input: {} } }),
      sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' } }),
    ]);
    expect(text.join('')).not.toContain(DROPPED_TOOL_CALL_NOTICE);

  });
});

describe('createToolCallFilter — Responses items a client acts on', () => {
  it.each(['local_shell_call', 'shell_call', 'apply_patch_call', 'computer_call', 'mcp_approval_request'])('drops a %s item, also from the closing event', (type) => {
    const message = { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'On it.' }] };
    const item = { type, id: 'item_1', call_id: 'call_1', action: { type: 'exec', command: ['ls'] } };
    const out = run('openai-responses', [
      sse('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: message }),
      sse('response.output_item.added', { type: 'response.output_item.added', output_index: 1, item }),
      sse('response.output_item.done', { type: 'response.output_item.done', output_index: 1, item }),
      sse('response.completed', { type: 'response.completed', response: { id: 'r', output: [message, item] } }),
    ]);

    expect(out).toHaveLength(2);
    expect(out.join('')).not.toContain('item_1');
    expect((dataOf(out[1]!).response as { output: unknown[] }).output).toEqual([message]);
  });
});

describe('createToolCallFilter — which calls are removed', () => {
  const anthropicCalls = [
    sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't0', name: 'antseed_load_knowledge', input: {} } }),
    sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
    sse('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 't1', name: 'bash', input: {} } }),
    sse('content_block_stop', { type: 'content_block_stop', index: 1 }),
    sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' } }),
  ];
  const chatChunk = (delta: Record<string, unknown>, finish: string | null = null) =>
    sse(null, { id: 'c1', choices: [{ index: 0, delta, finish_reason: finish }] });
  const chatCalls = [
    chatChunk({ role: 'assistant', content: 'Text. ' }),
    chatChunk({ tool_calls: [{ index: 0, id: 'a', type: 'function', function: { name: 'antseed_load_knowledge', arguments: '{}' } }] }),
    chatChunk({ tool_calls: [{ index: 1, id: 'b', type: 'function', function: { name: 'bash', arguments: '{}' } }] }),
    chatChunk({}, 'tool_calls'),
  ];
  const responsesItems = [
    { type: 'message', id: 'msg_1', content: [{ type: 'output_text', text: 'Text.' }] },
    { type: 'function_call', id: 'fc_a', call_id: 'a', name: 'antseed_load_knowledge', arguments: '{}' },
    { type: 'function_call', id: 'fc_b', call_id: 'b', name: 'bash', arguments: '{}' },
  ];
  const responsesCalls = [
    ...responsesItems.map((item, i) => sse('response.output_item.added', { type: 'response.output_item.added', output_index: i, item })),
    sse('response.completed', { type: 'response.completed', response: { id: 'r', output: responsesItems } }),
  ];

  it.each([
    ['buyer', ['antseed_load_knowledge'], 'tool_use'],
    ['internal', ['bash'], 'tool_use'],
    ['all', [], 'end_turn'],
  ] as const)('%s (Anthropic)', (drop, keptNames, stopReason) => {
    const data = run('anthropic', anthropicCalls, drop).map(e => dataOf(e));
    // With every call gone and no text, the notice block is what remains.
    const starts = data.filter(d => d.type === 'content_block_start' && (d.content_block as { type: string }).type === 'tool_use');
    expect(JSON.stringify(data)).not.toContain(DROPPED_TOOL_CALL_NOTICE);
    expect(JSON.stringify(data).includes(UNFINISHED_ANSWER_NOTICE)).toBe(drop === 'all');
    expect(starts.map(d => (d.content_block as { name: string }).name)).toEqual(keptNames);
    expect(starts.map(d => d.index)).toEqual(keptNames.map((_name, i) => i));
    expect((data.at(-1)!.delta as { stop_reason: string }).stop_reason).toBe(stopReason);
  });

  it.each([
    ['buyer', ['antseed_load_knowledge'], 'tool_calls'],
    ['internal', ['bash'], 'tool_calls'],
    ['all', [], 'stop'],
  ] as const)('%s (Chat Completions)', (drop, keptNames, finishReason) => {
    const choices = run('openai', chatCalls, drop).map(e => (dataOf(e).choices as { delta: { tool_calls?: { function: { name: string } }[] }; finish_reason: string | null }[])[0]!);
    expect(choices.flatMap(c => c.delta.tool_calls ?? []).map(tc => tc.function.name)).toEqual(keptNames);
    expect(choices.at(-1)!.finish_reason).toBe(finishReason);
  });

  it.each([
    ['buyer', ['message', 'antseed_load_knowledge']],
    ['internal', ['message', 'bash']],
    ['all', ['message']],
  ] as const)('%s (Responses)', (drop, kept) => {
    const data = run('openai-responses', responsesCalls, drop).map(e => dataOf(e));
    const label = (item: { type: string; name?: string }) => item.name ?? item.type;
    expect(data.slice(0, -1).map(d => label(d.item as { type: string; name?: string }))).toEqual(kept);
    expect(data.slice(0, -1).map(d => d.output_index)).toEqual(kept.map((_k, i) => i));
    expect((data.at(-1)!.response as { output: { type: string; name?: string }[] }).output.map(label)).toEqual(kept);
  });
});

describe('createToolCallFilter — Chat Completions custom tool calls', () => {
  const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
    sse(null, { id: 'c1', choices: [{ index: 0, delta, finish_reason: finish }] });
  const choiceOf = (event: string) => (dataOf(event).choices as { delta: Record<string, unknown>; finish_reason: string | null }[])[0]!;

  it('drops a custom call with its input deltas and ends the turn', () => {
    const out = run('openai', [
      chunk({ role: 'assistant', content: 'On it. ' }),
      chunk({ tool_calls: [{ index: 0, id: 'call_c', type: 'custom', custom: { name: 'shell', input: '' } }] }),
      chunk({ tool_calls: [{ index: 0, custom: { input: 'ls -la' } }] }),
      chunk({}, 'tool_calls'),
    ]);

    expect(out.join('')).not.toContain('custom');
    expect(out.join('')).not.toContain('ls -la');
    expect(out.map(choiceOf)).toEqual([
      { delta: { role: 'assistant', content: 'On it. ' }, finish_reason: null, index: 0 },
      { delta: {}, finish_reason: 'stop', index: 0 },
    ]);
  });

  it('sends the notice when the custom call was the whole answer', () => {
    const out = run('openai', [
      chunk({ tool_calls: [{ index: 0, id: 'call_c', type: 'custom', custom: { name: 'shell', input: 'ls' } }] }),
      chunk({}, 'tool_calls'),
    ]);
    expect(out.map(choiceOf).map(c => c.delta.content ?? c.finish_reason)).toEqual([DROPPED_TOOL_CALL_NOTICE, 'stop']);
  });

  it('keeps an agent call next to a dropped custom call, and a custom call when only agent calls are removed', () => {
    const calls = [
      chunk({ tool_calls: [{ index: 0, id: 'a', type: 'function', function: { name: 'antseed_load_knowledge', arguments: '{}' } }] }),
      chunk({ tool_calls: [{ index: 1, id: 'b', type: 'custom', custom: { name: 'shell', input: 'ls' } }] }),
      chunk({}, 'tool_calls'),
    ];
    const names = (drop: DroppedCalls) => run('openai', calls, drop)
      .flatMap(e => (choiceOf(e).delta.tool_calls ?? []) as { function?: { name: string }; custom?: { name: string } }[])
      .map(call => call.function?.name ?? call.custom?.name);
    expect(names('buyer')).toEqual(['antseed_load_knowledge']);
    expect(names('internal')).toEqual(['shell']);
    expect(names('all')).toEqual([]);
  });
});

describe('createToolCallFilter — Responses notice events', () => {
  const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'bash', arguments: '{}' };
  const numbered = (events: Record<string, unknown>[]) => events.map((event, i) => sse(event.type as string, { type: event.type, sequence_number: i, ...event }));

  it('numbers the notice events in the order the buyer receives them', () => {
    const data = run('openai-responses', numbered([
      { type: 'response.created', response: { id: 'r', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { ...call, arguments: '' } },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 0, delta: '{}' },
      { type: 'response.output_item.done', output_index: 0, item: call },
      { type: 'response.completed', response: { id: 'r', status: 'completed', output: [call] } },
    ])).map(e => dataOf(e));

    expect(data.map(d => [d.type, d.sequence_number])).toEqual([
      ['response.created', 0],
      ['response.output_item.added', 1],
      ['response.content_part.added', 2],
      ['response.output_text.delta', 3],
      ['response.output_text.done', 4],
      ['response.content_part.done', 5],
      ['response.output_item.done', 6],
      ['response.completed', 7],
    ]);
  });

  it('gives each notice event the fields of its type', () => {
    const data = run('openai-responses', numbered([
      { type: 'response.created', response: { id: 'r', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: call },
      { type: 'response.completed', response: { id: 'r', status: 'completed', output: [call] } },
    ])).map(e => dataOf(e));
    const part = { type: 'output_text', text: DROPPED_TOOL_CALL_NOTICE, annotations: [] };
    const item = { type: 'message', id: 'msg_antseed_notice', role: 'assistant', status: 'completed', content: [part] };
    const at = { item_id: 'msg_antseed_notice', output_index: 0, content_index: 0 };

    expect(data.slice(1, 7)).toEqual([
      { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
      { type: 'response.content_part.added', sequence_number: 2, ...at, part: { ...part, text: '' } },
      { type: 'response.output_text.delta', sequence_number: 3, ...at, delta: DROPPED_TOOL_CALL_NOTICE, logprobs: [] },
      { type: 'response.output_text.done', sequence_number: 4, ...at, text: DROPPED_TOOL_CALL_NOTICE, logprobs: [] },
      { type: 'response.content_part.done', sequence_number: 5, ...at, part },
      { type: 'response.output_item.done', sequence_number: 6, output_index: 0, item },
    ]);
    expect(data[7]).toEqual({ type: 'response.completed', sequence_number: 7, response: { id: 'r', status: 'completed', output: [item] } });
  });

  it('keeps the numbers consecutive after a dropped call when the model wrote text', () => {
    const message = { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'Hi' }] };
    const events = numbered([
      { type: 'response.created', response: { id: 'r', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: call },
      { type: 'response.output_item.done', output_index: 0, item: call },
      { type: 'response.output_item.added', output_index: 1, item: message },
      { type: 'response.output_item.done', output_index: 1, item: message },
      { type: 'response.completed', response: { id: 'r', status: 'completed', output: [call, message] } },
    ]);
    const out = run('openai-responses', events);

    expect(out[0]).toBe(events[0]);
    expect(out.map(e => dataOf(e)).map(d => [d.type, d.sequence_number, d.output_index])).toEqual([
      ['response.created', 0, undefined],
      ['response.output_item.added', 1, 0],
      ['response.output_item.done', 2, 0],
      ['response.completed', 3, undefined],
    ]);
  });

  it('adds no sequence numbers for an upstream that sends none', () => {
    const out = run('openai-responses', [
      sse('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: call }),
      sse('response.completed', { type: 'response.completed', response: { id: 'r', status: 'completed', output: [call] } }),
    ]);
    expect(out).toHaveLength(7);
    expect(out.join('')).not.toContain('sequence_number');
  });

  it('sends the notice for a call that appears only in the closing event', () => {
    const data = run('openai-responses', [
      sse('response.created', { type: 'response.created', response: { id: 'r', output: [] } }),
      sse('response.completed', { type: 'response.completed', response: { id: 'r', status: 'completed', output: [call] } }),
    ]).map(e => dataOf(e));

    expect(data).toHaveLength(8);
    expect(data[3]).toMatchObject({ type: 'response.output_text.delta', delta: DROPPED_TOOL_CALL_NOTICE });
    const output = (data[7]!.response as { output: { type: string }[] }).output;
    expect(output.map(item => item.type)).toEqual(['message']);
    expect(JSON.stringify(data)).not.toContain('bash');
  });

  it('adds no notice to a response that ends incomplete, and still removes the call', () => {
    const data = run('openai-responses', [
      sse('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: call }),
      sse('response.incomplete', { type: 'response.incomplete', response: { id: 'r', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [call] } }),
    ]).map(e => dataOf(e));

    expect(data).toEqual([
      { type: 'response.incomplete', response: { id: 'r', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] } },
    ]);
  });
});

describe('createToolCallFilter — an agent call the loop will not run was the whole answer', () => {
  it('Anthropic: sends the unfinished-answer notice', () => {
    const data = run('anthropic', [
      sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't1', name: 'antseed_load_knowledge', input: {} } }),
      sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
      sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' } }),
    ], 'internal').map(e => dataOf(e));

    expect(data).toEqual([
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: UNFINISHED_ANSWER_NOTICE } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
    ]);
  });

  it('Chat Completions: sends the unfinished-answer notice', () => {
    const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
      sse(null, { id: 'c1', choices: [{ index: 0, delta, finish_reason: finish }] });
    const choices = run('openai', [
      chunk({ tool_calls: [{ index: 0, id: 'a', type: 'function', function: { name: 'antseed_load_knowledge', arguments: '{}' } }] }),
      chunk({}, 'tool_calls'),
    ], 'internal').map(e => (dataOf(e).choices as { delta: { content?: string }; finish_reason: string | null }[])[0]!);

    expect(choices.map(c => c.delta.content ?? c.finish_reason)).toEqual([UNFINISHED_ANSWER_NOTICE, 'stop']);
  });

  it('Responses: sends the unfinished-answer notice', () => {
    const call = { type: 'function_call', id: 'fc_a', call_id: 'a', name: 'antseed_load_knowledge', arguments: '{}' };
    const data = run('openai-responses', [
      sse('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: call }),
      sse('response.completed', { type: 'response.completed', response: { id: 'r', status: 'completed', output: [call] } }),
    ], 'internal').map(e => dataOf(e));

    expect(data[2]).toMatchObject({ type: 'response.output_text.delta', delta: UNFINISHED_ANSWER_NOTICE });
    expect(JSON.stringify(data)).not.toContain('antseed_load_knowledge');
  });

  it('adds no notice when a call to the buyer\'s own tool is kept', () => {
    const calls = [
      { type: 'function_call', id: 'fc_a', call_id: 'a', name: 'antseed_load_knowledge', arguments: '{}' },
      { type: 'function_call', id: 'fc_b', call_id: 'b', name: 'bash', arguments: '{}' },
    ];
    const out = run('openai-responses', [
      ...calls.map((item, i) => sse('response.output_item.added', { type: 'response.output_item.added', output_index: i, item })),
      sse('response.completed', { type: 'response.completed', response: { id: 'r', status: 'completed', output: calls } }),
    ], 'internal');

    expect(out).toHaveLength(2);
    expect(out.join('')).not.toContain(UNFINISHED_ANSWER_NOTICE);

    // The same when both calls appear only in the closing event.
    const closingOnly = run('openai-responses', [
      sse('response.completed', { type: 'response.completed', response: { id: 'r', status: 'completed', output: calls } }),
    ], 'internal');
    expect(closingOnly.map(e => dataOf(e))).toEqual([
      { type: 'response.completed', response: { id: 'r', status: 'completed', output: [calls[1]] } },
    ]);
  });
});
