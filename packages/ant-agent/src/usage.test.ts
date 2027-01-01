import { describe, it, expect } from 'vitest';
import { createStreamingAdapter, transformResponse } from '@antseed/api-adapter';
import { usageForBilling, type Provider, type SerializedHttpRequest, type SerializedHttpResponse } from '@antseed/node';
import { AntAgentProvider } from './provider.js';
import type { AntAgentDefinition } from './loader.js';

// A request that needs two tool rounds takes three upstream model calls. Buyer and seller
// bill a stream from the bytes the buyer receives and a JSON answer from the returned body.
// Every test prices those bytes with the billing function itself.

const splitUsage = (body: string) => body.replace('"usage":{', '"usage":\n: keepalive\ndata: {');

const encoder = new TextEncoder();
const decoder = new TextDecoder();

type Usage = Record<string, unknown>;
type Format = 'anthropic' | 'chat' | 'responses';

const agent: AntAgentDefinition = {
  name: 'usage-agent',
  persona: 'You answer from your knowledge modules.',
  guardrails: [],
  knowledge: [{ name: 'facts', description: 'Facts', content: 'The answer is 42.' }],
};

const PATHS: Record<Format, string> = { anthropic: '/v1/messages', chat: '/v1/chat/completions', responses: '/v1/responses' };
const ANSWER = 'The answer is 42. Größe ✓';

function makeReq(format: Format, extra: Usage = {}): SerializedHttpRequest {
  const messages = [{ role: 'user', content: 'What is the answer?' }];
  const body = { model: 'test-model', ...(format === 'responses' ? { input: messages } : { messages }), ...extra };
  return { requestId: 'req-1', method: 'POST', path: PATHS[format], headers: {}, body: encoder.encode(JSON.stringify(body)) };
}

function sse(events: [name: string | null, data: unknown][]): string {
  return events.map(([name, data]) => `${name ? `event: ${name}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`).join('');
}

/** An Anthropic stream: `start` is the usage in message_start, `delta` the one in message_delta. */
function anthropicSse(last: boolean, start: Usage, delta: Usage): string {
  const [block, blockDelta] = last
    ? [{ type: 'text', text: '' }, { type: 'text_delta', text: ANSWER }]
    : [{ type: 'tool_use', id: 'toolu_1', name: 'antseed_load_knowledge', input: {} }, { type: 'input_json_delta', partial_json: '{"name":"facts"}' }];
  return sse([
    ['message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'test-model', content: [], usage: start } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: block }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: blockDelta }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: last ? 'end_turn' : 'tool_use' }, usage: delta }],
    ['message_stop', { type: 'message_stop' }],
  ]);
}

/** A chat stream; `early` is a usage its first chunk already carries. */
function chatSse(last: boolean, usage: Usage | null, early: Usage | null = null): string {
  const chunk = (choices: unknown[], reported: Usage | null = null) => ({ id: 'chatcmpl-1', object: 'chat.completion.chunk', model: 'test-model', choices, usage: reported });
  const delta = last
    ? { content: ANSWER }
    : { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'antseed_load_knowledge', arguments: '{"name":"facts"}' } }] };
  return sse([
    [null, chunk([{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }], early)],
    [null, chunk([{ index: 0, delta, finish_reason: null }])],
    [null, chunk([{ index: 0, delta: {}, finish_reason: last ? 'stop' : 'tool_calls' }])],
    [null, chunk([], usage)],
    [null, '[DONE]'],
  ]);
}

function responsesSse(last: boolean, usage: Usage): string {
  const item = last
    ? { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: ANSWER }] }
    : { type: 'function_call', call_id: 'call_1', name: 'antseed_load_knowledge', arguments: '{"name":"facts"}' };
  const response = { id: 'resp_1', object: 'response', model: 'test-model' };
  return sse([
    ['response.created', { type: 'response.created', response: { ...response, status: 'in_progress', output: [], usage: null } }],
    ['response.output_item.added', { type: 'response.output_item.added', output_index: 0, item }],
    ['response.output_item.done', { type: 'response.output_item.done', output_index: 0, item }],
    ['response.completed', { type: 'response.completed', response: { ...response, status: 'completed', output: [item], usage } }],
  ]);
}

function anthropicJson(last: boolean, usage: Usage): string {
  return JSON.stringify({
    id: 'msg_1', type: 'message', role: 'assistant', model: 'test-model',
    content: [last ? { type: 'text', text: ANSWER } : { type: 'tool_use', id: 'toolu_1', name: 'antseed_load_knowledge', input: { name: 'facts' } }],
    stop_reason: last ? 'end_turn' : 'tool_use',
    usage,
  });
}

/** Three calls that together read 2,470 fresh and 4,000 cached input tokens and write 570. */
const CALLS = [
  { fresh: 2100, cached: 0, output: 30 },
  { fresh: 150, cached: 2000, output: 40 },
  { fresh: 220, cached: 2000, output: 500 },
];
const TOTAL_COST = 2470 * 3 + 4000 * 1 + 570 * 15;

const anthropicInput = ({ fresh, cached }: { fresh: number; cached: number }) => ({ input_tokens: fresh - 50, cache_creation_input_tokens: 50, cache_read_input_tokens: cached });
const STREAMS: Record<Format, string[]> = {
  anthropic: CALLS.map((call, i) => anthropicSse(i === 2, { ...anthropicInput(call), output_tokens: 1 }, { output_tokens: call.output })),
  chat: CALLS.map(({ fresh, cached, output }, i) => chatSse(i === 2, { prompt_tokens: fresh + cached, completion_tokens: output, prompt_tokens_details: { cached_tokens: cached } })),
  responses: CALLS.map(({ fresh, cached, output }, i) => responsesSse(i === 2, { input_tokens: fresh + cached, output_tokens: output, input_tokens_details: { cached_tokens: cached } })),
};
const JSON_ANSWERS = CALLS.map((call, i) => anthropicJson(i === 2, { ...anthropicInput(call), output_tokens: call.output }));

/** What `body` costs in micro-USDC at $3 fresh, $1 cached and $15 output per million tokens. */
function cost(body: Uint8Array, format: Format): number {
  const { usage } = usageForBilling(makeReq(format).body, { statusCode: 200, body });
  return usage.freshInputTokens * 3 + usage.cachedInputTokens * 1 + usage.outputTokens * 15;
}

/** Answers call N with `bodies[N]`: events in chunks of `chunkBytes`, or JSON without stream callbacks, as BaseProvider does. */
function scriptedProvider(bodies: string[], { chunkBytes = 1e6, failAfterStream = -1 } = {}): Provider {
  let calls = 0;
  const respond = (req: SerializedHttpRequest): SerializedHttpResponse => {
    const body = bodies[calls++]!;
    const contentType = body.startsWith('{') ? 'application/json' : 'text/event-stream';
    return { requestId: req.requestId, statusCode: 200, headers: { 'content-type': contentType }, body: encoder.encode(body) };
  };
  return {
    name: 'scripted',
    services: ['test-model'],
    pricing: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } },
    maxConcurrency: 1,
    getCapacity: () => ({ current: 0, max: 1 }),
    handleRequest: async (req) => respond(req),
    handleRequestStream: async (req, callbacks) => {
      const call = calls;
      const response = respond(req);
      if (response.headers['content-type'] === 'application/json') return response;
      callbacks.onResponseStart({ ...response, body: new Uint8Array(0) });
      for (let at = 0; at < response.body.length; at += chunkBytes) {
        callbacks.onResponseChunk({ requestId: req.requestId, data: response.body.slice(at, at + chunkBytes), done: false });
      }
      if (call === failAfterStream) throw new Error('upstream closed the connection');
      callbacks.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
      return response;
    },
  };
}

/** Runs one streamed request: the bytes the buyer receives, how often the stream ended, and the returned body. */
async function stream(provider: Provider, format: Format, maxIterations?: number, extra?: Usage) {
  const chunks: Uint8Array[] = [];
  let ends = 0;
  const returned = await new AntAgentProvider(provider, agent, { maxIterations }).handleRequestStream!(makeReq(format, extra), {
    onResponseStart: () => {},
    onResponseChunk: (chunk) => {
      expect(ends, 'a chunk after the end').toBe(0);
      chunks.push(chunk.data);
      if (chunk.done) ends += 1;
    },
  });
  const received = new Uint8Array(Buffer.concat(chunks));
  return { received, text: decoder.decode(received), ends, returned: returned.body, headers: returned.headers, statusCode: returned.statusCode };
}

const PROTOCOLS = { chat: 'openai-chat-completions', responses: 'openai-responses', anthropic: 'anthropic-messages' } as const;

/** What a client of the `to` API receives for `body`, a stream or a JSON answer. */
function translated(body: Uint8Array, from: Format, to: Format): string {
  const protocols = { from: PROTOCOLS[from], to: PROTOCOLS[to] };
  const response = { requestId: 'r', statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body };
  if (body[0] === 123) return decoder.decode(transformResponse(response, protocols)!.body);
  const adapter = createStreamingAdapter(protocols)!;
  adapter.adaptStart({ ...response, body: new Uint8Array(0) });
  return [{ data: body, done: false }, { data: new Uint8Array(0), done: true }]
    .flatMap((chunk) => adapter.adaptChunk({ requestId: 'r', ...chunk })).map(({ data }) => decoder.decode(data)).join('');
}

/** `body` costs `price`, the sum of every call, and `answer` reaches the buyer, also one that uses another API. */
function expectPaid(body: Uint8Array, format: Format, price: number, answer = ANSWER): void {
  expect(cost(body, format)).toBe(price);
  expect(decoder.decode(body)).toContain(answer);
  for (const other of ['chat', 'responses', 'anthropic'] as const) {
    if (other !== format) expect(translated(body, format, other), `as ${other}`).toContain(answer);
  }
}

/** `text` without its usage reports. */
const withoutUsage = (text: string): string => text.replace(/"usage":\{[^}]*\}/g, '"usage"');

/** `text` without the mark of reports that count only until the last one. */
const unmarked = (text: string): string => text.replaceAll(',"estimated":true', '');

/** What the buyer gets of a loop that is not totalled: of each call, what comes before its agent tool call. */
const untotalled = (bodies: string[]): string => bodies.map((body, i) => {
  const events = body.split(/(?<=\n\n)/);
  const call = events.findIndex((event) => event.includes('antseed_'));
  return events.slice(0, call < 0 ? undefined : call).filter((event) => i === 0 || !/message_start|response\.created/.test(event)).join('');
}).join('');

describe('agent loop usage of a complete answer', () => {
  it('buffered loop: the returned body costs every call', async () => {
    const response = await new AntAgentProvider(scriptedProvider(JSON_ANSWERS), agent).handleRequest(makeReq('anthropic'));
    expectPaid(response.body, 'anthropic', TOTAL_COST);
  });

  it.each(['anthropic', 'chat', 'responses'] as const)('%s stream: the forwarded bytes cost every call', async (format) => {
    const { received, text, ends, returned } = await stream(scriptedProvider(STREAMS[format]), format);
    expectPaid(received, format, TOTAL_COST);
    expect(decoder.decode(returned)).toBe(text);
    expect(text).toContain(ANSWER);
    expect(ends).toBe(1);
  });

  it.each([['LF', '\n'], ['CRLF', '\r\n']])('a stream with %s line endings, cut anywhere, costs every call and keeps its line endings', async (_name, eol) => {
    const bodies = STREAMS.anthropic.map((body) => body.replaceAll('\n', eol));
    const { received, text } = await stream(scriptedProvider(bodies, { chunkBytes: 37 }), 'anthropic');
    expectPaid(received, 'anthropic', TOTAL_COST);
    expect(text.replaceAll(eol, '')).not.toMatch(/[\r\n]/);
    expect(text).toContain(ANSWER);
  });

  it.each(['anthropic', 'responses'] as const)('an answer (%s) whose text quotes the name of a start event arrives and costs every call', async (format) => {
    const quote = 'It opens with event: message_start or event: response.created';
    for (const maxIterations of [5, 2]) {
      const { received } = await stream(scriptedProvider(STREAMS[format].map((body) => body.replaceAll(ANSWER, quote))), format, maxIterations);
      expectPaid(received, format, TOTAL_COST, quote);
    }
  });

  it('counts the call after the last allowed tool round', async () => {
    const { received } = await stream(scriptedProvider(STREAMS.anthropic), 'anthropic', 2);
    expectPaid(received, 'anthropic', TOTAL_COST);
  });

  it('JSON answers on the streaming path: the returned body costs every call', async () => {
    const { returned } = await stream(scriptedProvider(JSON_ANSWERS), 'anthropic');
    expectPaid(returned, 'anthropic', TOTAL_COST);
  });

  it('a JSON answer after a stream that did not start costs every call', async () => {
    const inner = scriptedProvider(JSON_ANSWERS);
    let calls = 0;
    const streamed = inner.handleRequestStream!;
    inner.handleRequestStream = async (req, callbacks) => {
      if (++calls === 3) throw new Error('connection refused');
      return streamed(req, callbacks);
    };
    const { text, returned } = await stream(inner, 'anthropic');
    expectPaid(returned, 'anthropic', TOTAL_COST);
    expect(text).toBe(decoder.decode(returned));
  });

  // Two chat calls of 1,000 input and 20 output tokens each.
  const CHAT = { prompt_tokens: 1000, completion_tokens: 20 };
  const CHAT_COST = 2 * (1000 * 3 + 20 * 15);
  const EARLY = { prompt_tokens: 50_000, completion_tokens: 1, estimated: true };

  it('a final report replaces the early estimate of its call', async () => {
    const { received } = await stream(scriptedProvider([chatSse(false, CHAT, EARLY), chatSse(true, CHAT, EARLY)]), 'chat');
    expectPaid(received, 'chat', CHAT_COST);
  });

  it.each([['real', CHAT, CHAT_COST], ['only estimated', { ...CHAT, estimated: true }, CHAT_COST]])('usage next to another event, without a blank line between them, counts (%s)', async (_name, usage, expected) => {
    const round = chatSse(false, usage).replace(/\n\n(data: [^\n]*"choices":\[\],)/, '\n$1');
    const { received } = await stream(scriptedProvider([round, chatSse(true, CHAT)]), 'chat');
    expect(cost(received, 'chat')).toBe(expected);
  });

  const withoutFinish = (body: string) => body.replace(/data: [^\n]*"finish_reason":"stop"[^\n]*\n\n/, '');

  it.each([
    ['an early estimate', EARLY],
    ['real reports', null],
  ])('a chat answer that ends with [DONE] alone costs every call: %s', async (_name, early) => {
    const calls = [chatSse(false, CHAT, early), withoutFinish(chatSse(true, CHAT))];
    for (const maxIterations of [5, 1]) {
      const { received, text, ends } = await stream(scriptedProvider(calls), 'chat', maxIterations);
      expectPaid(received, 'chat', CHAT_COST);
      expect(text.match(/"usage":\{"prompt_tokens":2000/g)).toHaveLength(1);
      expect(text.endsWith('data: [DONE]\n\n')).toBe(true);
      expect(ends).toBe(1);
    }
  });

  /** Runs a request, and also returns what the buyer had received when the last call had sent everything. */
  async function streamAndWatch(bodies: string[], format: Format = 'chat') {
    const chunks: Uint8Array[] = [];
    let beforeEnd = '';
    const inner = scriptedProvider(bodies);
    const streamed = inner.handleRequestStream!;
    inner.handleRequestStream = async (req, callbacks) => {
      const response = await streamed(req, callbacks);
      beforeEnd = decoder.decode(Buffer.concat(chunks));
      return response;
    };
    await new AntAgentProvider(inner, agent).handleRequestStream!(makeReq(format), { onResponseStart: () => {}, onResponseChunk: (chunk) => { chunks.push(chunk.data); } });
    return { received: new Uint8Array(Buffer.concat(chunks)), beforeEnd };
  }

  it('a usage chunk before the text does not hold the text back', async () => {
    const usageFirst = `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 0 } })}\n\n`;
    const { received, beforeEnd } = await streamAndWatch([chatSse(false, CHAT), usageFirst + chatSse(true, CHAT)]);
    expect(beforeEnd).toContain(ANSWER);
    expectPaid(received, 'chat', CHAT_COST);
  });

  it('cache hits reported under different names per call keep the cached price', async () => {
    const calls = [
      chatSse(false, { ...CHAT, prompt_tokens_details: { cached_tokens: 800 } }),
      chatSse(true, { ...CHAT, prompt_cache_hit_tokens: 700, prompt_cache_miss_tokens: 300 }),
    ];
    const { received } = await stream(scriptedProvider(calls), 'chat');
    expectPaid(received, 'chat', 500 * 3 + 1500 * 1 + 40 * 15);
  });

  it('counts reported as numeric strings are added up', async () => {
    const { received } = await stream(scriptedProvider([chatSse(false, { prompt_tokens: '1000', completion_tokens: '20' }), chatSse(true, CHAT)]), 'chat');
    expectPaid(received, 'chat', CHAT_COST);
  });

  // `splitUsage` spreads the event over two data lines with a comment between them.
  const RESPONSES = { input_tokens: 1000, output_tokens: 20 };
  it.each<[name: string, format: Format, bodies: string[]]>([
    ['of a tool round', 'chat', [splitUsage(chatSse(false, CHAT)), chatSse(true, CHAT)]],
    ['of a chat answer', 'chat', [chatSse(false, CHAT), splitUsage(chatSse(true, CHAT))]],
    ['of a responses answer', 'responses', [responsesSse(false, RESPONSES), splitUsage(responsesSse(true, RESPONSES))]],
    ['after a one-line one', 'chat', [chatSse(false, CHAT), splitUsage(chatSse(true, CHAT)).replace('"finish_reason":"stop"}],"usage":null', `"finish_reason":"stop"}],"usage":${JSON.stringify({ ...CHAT, completion_tokens: 10 })}`)]],
  ])('a usage event %s spread over two data lines is counted, and the last report is a valid event', async (_name, format, bodies) => {
    for (const eol of ['\n', '\r\n']) {
      const { received, text } = await stream(scriptedProvider(bodies.map((body) => body.replaceAll('\n', eol))), format);
      expectPaid(received, format, CHAT_COST);
      expect(text.replaceAll(eol, '')).not.toMatch(/[\r\n]/);
      const events = text.split(eol + eol).map((event) => event.split(eol).filter((line) => line.startsWith('data: ')).map((line) => line.slice(6)).join('\n'));
      const reports = events.filter((data) => data.startsWith('{')).map((data) => JSON.parse(data)).map((data) => (data.response ?? data).usage).filter(Boolean);
      expect(reports.at(-1)).toMatchObject(format === 'chat' ? { prompt_tokens: 2000, completion_tokens: 40 } : { input_tokens: 2000, output_tokens: 40 });
      if (bodies[1]!.includes(': keepalive')) expect(text).toContain(`${eol}: keepalive${eol}${eol}`);
    }
  });

  it.each(['stream', 'JSON'])('a Messages %s answer reports the cache writes of every call, at the same price', async (kind) => {
    const { received, returned } = await stream(scriptedProvider(kind === 'stream' ? STREAMS.anthropic : JSON_ANSWERS), 'anthropic');
    const answer = kind === 'stream' ? received : returned;
    // Each call writes 50 of its fresh input tokens to the cache.
    expect(decoder.decode(answer)).toContain('"input_tokens":2320,"cache_creation_input_tokens":150,"cache_read_input_tokens":4000,"output_tokens":570');
    expectPaid(answer, 'anthropic', TOTAL_COST);
  });

  it('a chat choice that goes on after another one finished is not held back', async () => {
    const chunk = (index: number, content: string, finish: string | null, usage: Usage | null = null): [null, unknown] => [null, { choices: [{ index, delta: { content }, finish_reason: finish }], usage }];
    const answer = sse([chunk(0, 'one', null), chunk(0, '', 'stop', CHAT), chunk(1, 'the other choice', null), chunk(1, '', 'stop'), [null, { choices: [], usage: CHAT }], [null, '[DONE]']]);
    const { received, beforeEnd } = await streamAndWatch([chatSse(false, CHAT), answer]);
    expect(beforeEnd).toContain('the other choice');
    expectPaid(received, 'chat', CHAT_COST, 'one');
  });

  it('keeps what else the upstream reports, but no token count that covers the last call only', async () => {
    const answer = chatSse(true, {
      ...CHAT, input_tokens: 1000, citation_tokens: 3, estimated: false, service_tier: 'default', completion_tokens_details: { reasoning_tokens: 5, tier: 'high', estimated: true },
      prompt_tokens_details: { audio_tokens: 7, cached_tokens: 600, cache_write_tokens: 300, cache_tier: 'low' }, prompt_cache_hit_tokens: 600,
    });
    const { text } = await stream(scriptedProvider([chatSse(false, CHAT), answer]), 'chat');
    expect(JSON.parse(text.split('\n\n').at(-3)!.slice(6)).usage).toEqual({
      service_tier: 'default', completion_tokens_details: { tier: 'high', estimated: true },
      prompt_tokens: 2000, completion_tokens: 40, total_tokens: 2040, prompt_tokens_details: { cached_tokens: 600, cache_tier: 'low' },
    });
  });

  it.each([['with', 5], ['without', 4]])('chat usage that comes before the finish chunk is totalled (%s [DONE])', async (_name, count) => {
    const [role, content, finish, usage, done] = chatSse(true, CHAT).split(/(?<=\n\n)/);
    const answer = [role, content, usage, finish, done].slice(0, count).join('');
    const { received, ends } = await stream(scriptedProvider([chatSse(false, CHAT), answer]), 'chat');
    expectPaid(received, 'chat', CHAT_COST);
    expect(ends).toBe(1);
  });

  it('a last usage report that shares its event with [DONE] gets the total, and [DONE] stays', async () => {
    for (const [from, to] of [['}\n\ndata: [DONE]', '}\ndata: [DONE]'], [/(data: [^\n]*)\n\ndata: \[DONE\]/, 'data: [DONE]\n$1']] as const) {
      const { received, text, ends } = await stream(scriptedProvider([chatSse(false, CHAT), chatSse(true, CHAT).replace(from, to)]), 'chat');
      expectPaid(received, 'chat', CHAT_COST);
      expect(text.split('\n\n').at(-2)!.split('\n').filter((line) => line === 'data: [DONE]')).toHaveLength(1);
      expect(ends).toBe(1);
    }
  });

  // The model calls one of the buyer's tools and one of the agent's in its last turn. The loop ends there, and hides
  // the stream from the agent's tool call on.
  const USAGE = { input_tokens: 1000, output_tokens: 20 };
  const MIXED = ['buyer_tool', 'antseed_load_knowledge'].map((name, index) => ({ index, id: `call_${index}`, call_id: `call_${index}`, name, arguments: '{"name":"secret"}' }));
  const mixedChat = (together: boolean, usageAt: 'before' | 'finish' | 'end') => {
    const chunk = (delta: unknown, finish: string | null = null, reported: Usage | null = null): [null, unknown] => [null, { choices: [{ index: 0, delta, finish_reason: finish }], usage: reported }];
    const bare: [null, unknown] = [null, { choices: [], usage: CHAT }];
    const calls = MIXED.map(({ index, id, name, arguments: args }) => ({ index, id, type: 'function', function: { name, arguments: args } }));
    return sse([
      chunk({ role: 'assistant' }), ...(usageAt === 'before' ? [bare] : []),
      ...(together ? [chunk({ tool_calls: calls })] : calls.map((call) => chunk({ tool_calls: [call] }))),
      chunk({}, 'tool_calls', usageAt === 'finish' ? CHAT : null), ...(usageAt === 'end' ? [bare] : []), [null, '[DONE]'],
    ]);
  };
  const mixedMessages = sse([
    ['message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'test-model', content: [], usage: { input_tokens: 1000, output_tokens: 1 } } }],
    ...MIXED.flatMap(({ index, id, name, arguments: args }): [string, unknown][] => [
      ['content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name, input: {} } }],
      ['content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: args } }],
      ['content_block_stop', { type: 'content_block_stop', index }],
    ]),
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } }],
    ['message_stop', { type: 'message_stop' }],
  ]);
  const mixedItems = MIXED.map(({ call_id, name, arguments: args }) => ({ type: 'function_call', call_id, name, arguments: args }));
  const mixedResponses = sse([
    ...mixedItems.map((item, output_index): [string, unknown] => ['response.output_item.done', { type: 'response.output_item.done', output_index, item }]),
    ['response.completed', { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: mixedItems, usage: USAGE } }],
  ]);

  // An upstream can repeat the request in its events, and with it the agent's own prompt and tools.
  const ECHO = '"instructions":"SECRET persona","tools":[{"type":"function","name":"antseed_load_knowledge","description":"SECRET catalog"}],';
  const echoing = (body: string) => body.replace(/"usage":\{(?!.*"usage":\{)/s, `${ECHO}$&`);

  const echoed = (last: boolean, echo = ECHO) => responsesSse(last, USAGE).replaceAll('"object":"response",', `"object":"response",${echo}`);
  const early = sse([['response.in_progress', { type: 'response.in_progress', response: { id: 'resp_1', status: 'in_progress', output: [], usage: USAGE } }]]);
  const hiddenEnd = (output: unknown[], reported: Usage | null) => echoing(sse([['response.incomplete', { type: 'response.incomplete', response: { id: 'resp_1', status: 'incomplete', output, usage: reported } }]]));

  it.each<[name: string, format: Format, first: string, last: string, end: string]>([
    ['chat, both tools in one event, after the usage', 'chat', chatSse(false, CHAT), mixedChat(true, 'before'), 'data: [DONE]'],
    ['chat, usage in the finish chunk', 'chat', chatSse(false, CHAT), mixedChat(false, 'finish'), 'data: [DONE]'],
    ['chat, usage at the end', 'chat', chatSse(false, CHAT), mixedChat(false, 'end'), 'data: [DONE]'],
    ['messages', 'anthropic', anthropicSse(false, { input_tokens: 1000, output_tokens: 1 }, { output_tokens: 20 }), mixedMessages, 'event: message_stop'],
    ['responses', 'responses', responsesSse(false, USAGE), echoing(mixedResponses), 'event: response.completed'],
  ])('a stream (%s) that calls a buyer tool and then an agent tool reaches the buyer to its end without the second, and costs every call', async (_name, format, first, last, end) => {
    const { received, text, ends, returned } = await stream(scriptedProvider([first, last], { chunkBytes: 37 }), format);
    expectPaid(received, format, CHAT_COST, 'buyer_tool');
    expect(text).not.toMatch(/antseed_|SECRET/);
    expect(text.match(/^(event: .*|data: \[DONE\])$/gm)!.at(-1)).toBe(end);
    if (format === 'chat') expect(text.match(/"finish_reason":"\w+"/g)!.at(-1)).toBe('"finish_reason":"tool_calls"');
    expect(ends).toBe(1);
    expect(decoder.decode(returned)).toBe(text);
  });

  it.each([['LF', '\n'], ['CRLF', '\r\n']])('a Responses answer whose events repeat the agent\'s prompt and tools arrives without them and costs every call (%s)', async (_name, eol) => {
    for (const [rounds, maxIterations] of [[1, 5], [1, 1], [0, 5], [0, 0]] as const) {
      const bodies = [...Array(rounds).fill(echoed(false)), echoed(true)].map((body: string) => body.replaceAll('\n', eol));
      const { received, text, ends, returned } = await stream(scriptedProvider(bodies, { chunkBytes: 37 }), 'responses', maxIterations);
      expectPaid(received, 'responses', CHAT_COST / 2 * (rounds + 1));
      expect(text.match(/^event: response\.\w+/gm)).toEqual(['event: response.created', 'event: response.output_item', 'event: response.output_item', 'event: response.completed']);
      expect(text).not.toMatch(/antseed_|SECRET/);
      expect(text.replaceAll(eol, '')).not.toMatch(/[\r\n]/);
      expect(ends).toBe(1);
      expect(decoder.decode(returned)).toBe(text);
    }
  });

  it('a Responses answer that repeats the request shows the buyer its own instructions and tools', async () => {
    const own = { instructions: 'Be brief.', tools: [{ type: 'function', name: 'buyer_tool', parameters: {} }] };
    const echo = `"instructions":"SECRET persona Be brief.","tools":[${JSON.stringify(own.tools[0])},{"type":"function","name":"antseed_load_knowledge","description":"SECRET catalog"}],`;
    const { received, text } = await stream(scriptedProvider([echoed(false, echo), echoed(true, echo)]), 'responses', undefined, own);
    expectPaid(received, 'responses', CHAT_COST);
    const shown = text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)).response).filter(Boolean);
    expect(shown).toHaveLength(2);
    for (const response of shown) expect(response).toMatchObject(own);
    expect(text).not.toMatch(/antseed_|SECRET/);
  });

  it('a Responses event with the agent\'s tool call that is cut off stays hidden', async () => {
    const cut = echoed(false).split('\n\n')[1]!.slice(0, -5);
    const { text } = await stream(scriptedProvider([cut]), 'responses');
    expect(text).toBe('');
  });

  it.each<[format: Format, call: (name: string, id: string) => unknown, answer: (calls: unknown[]) => unknown]>([
    ['chat', (name, id) => ({ id, type: 'function', function: { name, arguments: '{}' } }), (tool_calls) => ({ choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls }, finish_reason: 'tool_calls' }], usage: CHAT })],
    ['responses', (name, id) => ({ type: 'function_call', call_id: id, name, arguments: '{}' }), (output) => ({ object: 'response', status: 'completed', output, usage: USAGE })],
    ['anthropic', (name, id) => ({ type: 'tool_use', id, name, input: {} }), (content) => ({ type: 'message', role: 'assistant', content, stop_reason: 'tool_use', usage: USAGE })],
  ])('a JSON answer (%s) that mixes a buyer tool with an agent tool costs every call; one that only calls the agent\'s tool costs its own', async (format, call, answer) => {
    const [round, mixed] = [['antseed_load_knowledge'], ['buyer_tool', 'antseed_load_knowledge']].map((names) => JSON.stringify(answer(names.map((name, i) => call(name, `call_${i}`)))));
    for (const maxIterations of [5, 1]) {
      const { body } = await new AntAgentProvider(scriptedProvider([round!, mixed!]), agent, { maxIterations }).handleRequest(makeReq(format));
      expectPaid(body, format, CHAT_COST, 'buyer_tool');
      expect(decoder.decode(body)).not.toContain('antseed_');
      expectPaid((await stream(scriptedProvider([round!, mixed!]), format, maxIterations)).returned, format, CHAT_COST, 'buyer_tool');
    }
    const withText = round!.replace('"content":null', '"content":"Let me check."').replace('"output":[', '$&{"type":"message","content":[{"type":"output_text","text":"Let me check."}]},').replace('"content":[{"type":"tool_use"', '"content":[{"type":"text","text":"Let me check."},{"type":"tool_use"');
    expect(withText).toContain('Let me check.');
    for (const last of [round!, withText, round!.replace('"{}"', '"{"')]) {
      const { body } = await new AntAgentProvider(scriptedProvider([round!, last]), agent, { maxIterations: 1 }).handleRequest(makeReq(format));
      // The buyer gets its text, if it has any: then it is an answer like others.
      for (const each of [body, (await stream(scriptedProvider([round!, last]), format, 1)).returned]) expect(cost(each, format)).toBe(last === withText ? CHAT_COST : CHAT_COST / 2);
    }
  });

  it.each(['anthropic', 'chat', 'responses'] as const)('a stream (%s) whose last call only calls the agent\'s tool costs its own call, and one with text next to it costs every call', async (format) => {
    const [first, second, answer] = STREAMS[format] as [string, string, string];
    const [start, ...tool] = (format === 'chat' ? second : second.replace(/("(?:output_)?index"):0/g, '$1:1')).split(/(?<=\n\n)/);
    const text = answer.split(/(?<=\n\n)/).slice(1, { anthropic: 4, chat: 2, responses: 3 }[format]);
    const withText = [start, ...text, ...tool].join('');
    const total = await stream(scriptedProvider([first, withText]), format, 1);
    expect(total.text).toContain(ANSWER);
    expect(cost(total.received, format)).toBe(cost(encoder.encode(first), format) + cost(encoder.encode(withText), format));
    expect(total.ends).toBe(1);
    for (const last of [second, second.replaceAll('{\\"name\\":\\"facts\\"}', '{\\"name\\":')]) {
      const { text: received, received: bytes, ends } = await stream(scriptedProvider([first, last]), format, 1);
      // The last report of a Messages stream leaves out the input. The buyer got the first call's, so the report says its own.
      const own = '"usage":{"input_tokens":100,"cache_creation_input_tokens":50,"cache_read_input_tokens":2000,"output_tokens":40}';
      const before = untotalled([first]);
      expect(withoutUsage(received).startsWith(withoutUsage(before))).toBe(true);
      const shown = unmarked(received).slice(before.length);
      expect(shown).not.toMatch(/antseed_|facts|"(tool_calls|tool_use)"/);
      expect(shown).toContain({ anthropic: '"stop_reason":"end_turn"', chat: '"finish_reason":"stop"', responses: '"output":[]' }[format]);
      if (format === 'anthropic') expect(shown).toContain(own);
      expect(cost(bytes, format)).toBe(cost(encoder.encode(last), format));
      expect(ends).toBe(1);
    }
  });

  // As a request without an agent, which pays for whatever the model wrote.
  it.each(['anthropic', 'chat', 'responses'] as const)('a complete answer (%s) without text costs every call', async (format) => {
    const empty = STREAMS[format].map((body) => body.replaceAll(ANSWER, ''));
    const cut = empty.map((body) => body.replace('"end_turn"', '"max_tokens"').replace('"finish_reason":"stop"', '"finish_reason":"length"').replace(/response\.completed(.*)response\.completed(.*)"completed"/s, 'response.incomplete$1response.incomplete$2"incomplete"'));
    for (const bodies of [empty, [...empty.slice(0, 2), cut[2]!]]) {
      for (const maxIterations of [5, 2]) expect(cost((await stream(scriptedProvider(bodies), format, maxIterations)).received, format)).toBe(TOTAL_COST);
    }
  });

  it('a chat stream that ends in a refusal arrives and costs every call', async () => {
    const refusal = 'I will not help with that.';
    const { received } = await stream(scriptedProvider([chatSse(false, CHAT), chatSse(true, CHAT).replace(`"content":"${ANSWER}"`, `"refusal":"${refusal}"`)]), 'chat');
    expectPaid(received, 'chat', CHAT_COST, refusal);
  });

  it('a Messages answer that reports its usage only at its start costs every call', async () => {
    const calls = [false, true].map((last) => anthropicSse(last, USAGE, {}).replace(',"usage":{}', ''));
    const { received, text } = await stream(scriptedProvider(calls), 'anthropic');
    expectPaid(received, 'anthropic', CHAT_COST);
    expect(text.match(/message_delta"/g)).toHaveLength(1);
  });

  it.each([
    ['null', '"delta":{"stop_reason":null}'], ['missing', '"delta":{}'],
  ])('a Messages answer whose last usage report comes with a stop reason that is %s costs every call', async (_name, delta) => {
    for (const maxIterations of [5, 1]) {
      const calls = [false, true].map((last) => anthropicSse(last, { ...USAGE, output_tokens: 1 }, { output_tokens: 20 }));
      const answer = calls[1]!.replace('"delta":{"stop_reason":"end_turn"}', delta);
      const { received, text } = await stream(scriptedProvider([calls[0]!, answer]), 'anthropic', maxIterations);
      expect(cost(received, 'anthropic')).toBe(CHAT_COST);
      expect(text).toContain(ANSWER);
      expect(text.match(/event: message_delta/g)).toHaveLength(1);
      // The stop reason can also come in an event of its own.
      const later = answer.replace('event: message_stop', 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n$&');
      expectPaid((await stream(scriptedProvider([calls[0]!, later]), 'anthropic', maxIterations)).received, 'anthropic', CHAT_COST);
    }
  });

  it('a Messages usage report in the middle of the answer does not hold the text back', async () => {
    const calls = [false, true].map((last) => anthropicSse(last, { ...USAGE, output_tokens: 1 }, { output_tokens: 20 }));
    const progress = 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":null},"usage":{"output_tokens":2}}\n\n';
    const { received, beforeEnd } = await streamAndWatch([calls[0]!, calls[1]!.replace('event: content_block_start', `${progress}$&`)], 'anthropic');
    expect(beforeEnd).toContain(ANSWER);
    expectPaid(received, 'anthropic', CHAT_COST);
  });

  it.each([['LF', '\n'], ['CRLF', '\r\n']])('usage that shares its event with [DONE] reaches a client of another API as the total (%s)', async (_name, eol) => {
    const answer = chatSse(true, CHAT);
    const withoutReason = withoutFinish(answer);
    const joined = (body: string) => body.replace('}\n\ndata: [DONE]', '}\ndata: [DONE]');
    const doneFirst = (body: string) => body.replace(/(data: [^\n]*)\n\ndata: \[DONE\]/, 'data: [DONE]\n$1');
    const inFinish = joined(answer.replace(/data: [^\n]*"choices":\[\],[^\n]*\n\n/, '').replace('"finish_reason":"stop"}],"usage":null', `"finish_reason":"stop"}],"usage":${JSON.stringify(CHAT)}`));
    for (const last of [joined(answer), doneFirst(answer), joined(withoutReason), doneFirst(withoutReason), inFinish]) {
      for (const maxIterations of [5, 1]) {
        const { received, text, ends } = await stream(scriptedProvider([chatSse(false, CHAT), last].map((body) => body.replaceAll('\n', eol))), 'chat', maxIterations);
        expectPaid(received, 'chat', CHAT_COST);
        const events = text.split(eol + eol);
        expect(events.slice(-2)).toEqual(['data: [DONE]', '']);
        expect(JSON.parse(events.at(-3)!.slice(6)).usage).toMatchObject({ prompt_tokens: 2000, completion_tokens: 40 });
        expect(text.replaceAll(eol, '')).not.toMatch(/[\r\n]/);
        expect(lastUsage(translated(received, 'chat', 'responses'))).toMatchObject({ input_tokens: 2000, output_tokens: 40 });
        expect(ends).toBe(1);
      }
    }
  });

  it('a finish chunk that shares its event with [DONE] gets the total before it', async () => {
    const usage = `data: ${JSON.stringify({ choices: [], usage: CHAT })}\n\n`;
    const last = withoutFinish(chatSse(true, null)).replace(/data: [^\n]*"choices":\[\],[^\n]*\n\n/, usage).replace('data: [DONE]', 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n$&');
    const { received, text } = await stream(scriptedProvider([chatSse(false, CHAT), last]), 'chat');
    expectPaid(received, 'chat', CHAT_COST);
    expect(text.indexOf('"prompt_tokens":2000')).toBeLessThan(text.indexOf('[DONE]'));
  });

  // The usage comes in an earlier event, and the event that ends the answer has none.
  it('a Responses answer that ends without usage gets the total in that end, and no second one', async () => {
    const message = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: ANSWER }] };
    const response = { id: 'resp_1', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [message], usage: null };
    const answer = early + sse([
      ['response.output_text.delta', { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: ANSWER }],
      ['response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: message }],
      ['response.incomplete', { type: 'response.incomplete', response }],
    ]);
    const { received, text, returned } = await stream(scriptedProvider([responsesSse(false, USAGE), answer]), 'responses');
    expectPaid(received, 'responses', CHAT_COST);
    expect(text.match(/^event: response\.(completed|incomplete)$/gm)).toEqual(['event: response.incomplete']);
    const end = JSON.parse(text.split('\n\n').at(-2)!.split('\ndata: ')[1]!);
    expect(end.response).toMatchObject({ ...response, usage: { input_tokens: 2000, output_tokens: 40, total_tokens: 2040 } });
    expect(decoder.decode(returned)).toBe(text);
    expect(translated(received, 'responses', 'anthropic')).toContain('"stop_reason":"max_tokens"');
  });

  it('a Responses end that lists no output but repeats the agent\'s prompt and tools arrives without them and costs every call', async () => {
    const { received, text, ends } = await stream(scriptedProvider([responsesSse(false, USAGE), early + hiddenEnd([], USAGE)]), 'responses');
    expect(cost(received, 'responses')).toBe(CHAT_COST);
    expect(text).toContain('event: response.incomplete');
    expect(text).not.toMatch(/antseed_|SECRET/);
    expect(ends).toBe(1);
  });

  // Some upstreams name a call only in the output of the event that ends the answer.
  const endOnly = (status: string) => sse([[`response.${status}`, { type: `response.${status}`, response: { id: 'resp_1', status, output: mixedItems.slice(1), usage: USAGE } }]]);

  it.each(['completed', 'incomplete'])('a call of the agent\'s tool that only response.%s lists adds no earlier call\'s usage at the round limit', async (status) => {
    const { received, ends } = await stream(scriptedProvider([responsesSse(false, USAGE), endOnly(status)]), 'responses', 1);
    expect(cost(received, 'responses')).toBe(CHAT_COST / 2);
    expect(ends).toBe(1);
  });

  it.each(['completed', 'incomplete'])('a call of the agent\'s tool that only response.%s lists runs, and the answer after it costs every call', async (status) => {
    const { received, text, ends } = await stream(scriptedProvider([responsesSse(false, USAGE), endOnly(status), responsesSse(true, USAGE)]), 'responses');
    expectPaid(received, 'responses', CHAT_COST / 2 * 3);
    expect(text).not.toContain('antseed_');
    expect(ends).toBe(1);
  });

  // An event may spread its JSON over several data lines, which its reader joins.
  const multiline = (text: string) => text.replace(/^data: (\{.*)$/gm, (_line, json: string) => JSON.stringify(JSON.parse(json), null, 1).split('\n').map((line) => `data: ${line}`).join('\n'));
  const callOf = (format: Format, last: boolean) => (format === 'chat' ? chatSse(last, CHAT) : format === 'responses' ? responsesSse(last, USAGE) : anthropicSse(last, { input_tokens: 1000, output_tokens: 1 }, { output_tokens: 20 }));

  it.each(['completed', 'incomplete'])('a call of the agent\'s tool that only a multi-line response.%s lists adds no earlier call\'s usage at the round limit', async (status) => {
    const { received, ends } = await stream(scriptedProvider([responsesSse(false, USAGE), multiline(endOnly(status))]), 'responses', 1);
    expect(cost(received, 'responses')).toBe(CHAT_COST / 2);
    expect(ends).toBe(1);
  });

  it.each(['chat', 'responses', 'anthropic'] as const)('events with multi-line data are read as one payload each (%s)', async (format) => {
    const call = multiline(callOf(format, false));
    const atLimit = await stream(scriptedProvider([call, call]), format, 1);
    expect(cost(atLimit.received, format), 'at the round limit').toBe(CHAT_COST / 2);
    const { received, text } = await stream(scriptedProvider([call, multiline(callOf(format, true))]), format);
    expectPaid(received, format, CHAT_COST);
    expect(text).not.toContain('antseed_');
  });

  it.each(['chat', 'responses', 'anthropic'] as const)('a loop returns the headers its stream began with (%s)', async (format) => {
    const inner = scriptedProvider([callOf(format, false), callOf(format, true)]);
    const streamed = inner.handleRequestStream!;
    let calls = 0;
    inner.handleRequestStream = async (req, callbacks) => {
      const headers = { 'content-type': calls++ === 0 ? 'text/event-stream' : 'text/event-stream; charset=utf-8' };
      return { ...await streamed(req, { ...callbacks, onResponseStart: (res) => callbacks.onResponseStart({ ...res, headers }) }), headers };
    };
    const { received, headers } = await stream(inner, format);
    expectPaid(received, format, CHAT_COST);
    expect(headers).toEqual({ 'content-type': 'text/event-stream' });
  });

  const REASONING = { chat: ['completion_tokens_details', 'reasoning_tokens'], responses: ['output_tokens_details', 'reasoning_tokens'], anthropic: ['output_tokens_details', 'thinking_tokens'] } as const;
  const reasoningCalls = (format: Format, counts: (number | undefined)[]) => counts.map((count, i) => {
    const [details, field] = REASONING[format];
    const output = { ...(format === 'chat' ? { completion_tokens: 20 } : { output_tokens: 20 }), ...(count === undefined ? {} : { [details]: { [field]: count } }) };
    const last = i === counts.length - 1;
    if (format === 'anthropic') return anthropicSse(last, { input_tokens: 1000, output_tokens: 1 }, output);
    return format === 'chat' ? chatSse(last, { ...CHAT, ...output }) : responsesSse(last, { ...USAGE, ...output });
  });
  const lastUsage = (text: string): Usage => text.split('\n').filter((line) => /^data: \{/.test(line)).map((line) => JSON.parse(line.slice(6))).map((data) => (data.response ?? data).usage).filter(Boolean).at(-1);

  it.each(['chat', 'responses', 'anthropic'] as const)('reasoning counts are added up when every call reports one, at the same price (%s)', async (format) => {
    const [details, field] = REASONING[format];
    for (const [counts, total] of [[[12, 8], 20], [[0, 8], 8], [[0, 0], 0], [[undefined, 8], undefined], [[12, undefined], undefined]] as const) {
      const { received, text } = await stream(scriptedProvider(reasoningCalls(format, [...counts])), format);
      expect((lastUsage(text)[details] as Usage | undefined)?.[field]).toBe(total);
      expectPaid(received, format, CHAT_COST);
      // A client of another API gets the same count from the translated answer.
      for (const other of ['chat', 'responses', 'anthropic'] as const) {
        if (other !== format) expect((lastUsage(translated(received, format, other))[REASONING[other][0]] as Usage | undefined)?.[REASONING[other][1]]).toBe(total);
      }
    }
  });

  it.each([['a real report', {}, 20], ['an estimate', { estimated: true }, undefined]])('reasoning that only %s itemises, before a last report with the same output', async (_name, mark, total) => {
    const report = { ...USAGE, output_tokens_details: { reasoning_tokens: 8 }, ...mark };
    const answer = sse([['response.in_progress', { type: 'response.in_progress', response: { id: 'resp_1', status: 'in_progress', output: [], usage: report } }]]) + responsesSse(true, USAGE);
    const { received, text } = await stream(scriptedProvider([reasoningCalls('responses', [12, 0])[0]!, answer]), 'responses');
    expect((lastUsage(text).output_tokens_details as Usage | undefined)?.reasoning_tokens).toBe(total);
    expectPaid(received, 'responses', CHAT_COST);
  });

  it('a JSON answer reports the reasoning of every call', async () => {
    const calls = [12, 8].map((count, i) => anthropicJson(i === 1, { ...USAGE, output_tokens_details: { thinking_tokens: count } }));
    const { body } = await new AntAgentProvider(scriptedProvider(calls), agent).handleRequest(makeReq('anthropic'));
    expect(JSON.parse(decoder.decode(body)).usage).toMatchObject({ output_tokens: 40, output_tokens_details: { thinking_tokens: 20 } });
    expectPaid(body, 'anthropic', CHAT_COST);
    const chat = transformResponse({ requestId: 'r', statusCode: 200, headers: {}, body }, { from: PROTOCOLS.anthropic, to: PROTOCOLS.chat })!;
    expect(JSON.parse(decoder.decode(chat.body)).usage).toMatchObject({ completion_tokens: 40, completion_tokens_details: { reasoning_tokens: 20 } });
  });

  // The answer comes as JSON without events after a tool round was streamed: the buyer gets it as events.
  const chatJson = (message: Usage, finish_reason: string) => ({ id: 'chatcmpl-1', object: 'chat.completion', model: 'test-model', choices: [{ index: 0, message: { role: 'assistant', content: null, ...message }, finish_reason }], usage: CHAT });
  const responsesAnswer = (output: unknown[], more: Usage = {}) => ({ id: 'resp_1', object: 'response', model: 'test-model', status: 'completed', output, usage: USAGE, ...more });
  const textItem = { id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: ANSWER, annotations: [] }] };
  const chatTools = MIXED.map(({ id, name, arguments: args }) => ({ id, type: 'function', function: { name, arguments: args } }));
  const messagesJson = (content: unknown[], stop_reason: string) => ({ id: 'msg_1', type: 'message', role: 'assistant', model: 'test-model', content, stop_reason, stop_sequence: null, usage: USAGE });
  const messagesTools = MIXED.map(({ id, name }) => ({ type: 'tool_use', id, name, input: { name: 'secret' } }));
  const FIRST: Record<Format, string> = { chat: chatSse(false, CHAT), responses: responsesSse(false, USAGE), anthropic: anthropicSse(false, { ...USAGE, output_tokens: 1 }, { output_tokens: 20 }) };

  it.each<[name: string, format: Format, answer: unknown, shown: string]>([
    ['chat text', 'chat', chatJson({ content: ANSWER }, 'stop'), ANSWER],
    ['chat tools', 'chat', chatJson({ tool_calls: chatTools }, 'tool_calls'), 'buyer_tool'],
    ['responses text', 'responses', responsesAnswer([textItem]), ANSWER],
    ['responses text cut at the limit', 'responses', responsesAnswer([textItem], { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }), ANSWER],
    ['responses tools', 'responses', responsesAnswer(mixedItems), 'buyer_tool'],
    ['messages text', 'anthropic', messagesJson([{ type: 'thinking', thinking: 'Hm.', signature: 'sig' }, { type: 'text', text: ANSWER }], 'end_turn'), ANSWER],
    ['messages tools', 'anthropic', messagesJson(messagesTools, 'tool_use'), 'buyer_tool'],
  ])('a JSON answer after a streamed tool round reaches the buyer as events that cost every call (%s)', async (_name, format, answer, shown) => {
    for (const maxIterations of [5, 1]) {
      const { received, text, ends, returned, headers } = await stream(scriptedProvider([FIRST[format], echoing(JSON.stringify(answer))]), format, maxIterations);
      expectPaid(received, format, CHAT_COST, shown);
      expect(ends).toBe(1);
      expect(text).not.toMatch(/antseed_|SECRET/);
      expect(text).toMatch(/\n\n$/);
      expect(decoder.decode(returned)).toBe(text);
      // The seller signs the returned headers, the buyer checks them against those the stream started with.
      expect(headers).toEqual({ 'content-type': 'text/event-stream' });
      for (const line of text.split('\n').filter((each) => each.startsWith('data: {'))) expect(() => JSON.parse(line.slice(6))).not.toThrow();
      if (shown === 'buyer_tool') for (const other of ['chat', 'responses', 'anthropic'] as const) if (other !== format) expect(translated(received, format, other)).toMatch(/\{\\"name\\":\\"secret\\"\}/);
    }
  });

  it.each([
    ['chat', chatJson({ tool_calls: chatTools.slice(1) }, 'tool_calls'), chatJson({ content: ANSWER, tool_calls: chatTools.slice(1) }, 'tool_calls')],
    ['responses', responsesAnswer(mixedItems.slice(1)), responsesAnswer([textItem, ...mixedItems.slice(1)])],
    ['anthropic', messagesJson(messagesTools.slice(1), 'tool_use'), messagesJson([{ type: 'text', text: ANSWER }, ...messagesTools.slice(1)], 'tool_use')],
  ] as const)('a JSON answer (%s) after a streamed round that still calls only the agent\'s tool ends the stream and costs its own call, and one with text next to it costs every call', async (format, onlyCall, withText) => {
    for (const [answer, price] of [[onlyCall, CHAT_COST / 2], [withText, CHAT_COST]] as const) {
      const { received, text, ends } = await stream(scriptedProvider([FIRST[format], JSON.stringify(answer)]), format, 1);
      expect(ends).toBe(1);
      expect(text).not.toContain('antseed_');
      expect(text.includes(ANSWER)).toBe(answer === withText);
      expect(cost(received, format)).toBe(price);
    }
  });

  it('a JSON answer becomes the events its format streams', async () => {
    const eventsOf = async (format: Format, answer: unknown) => (await stream(scriptedProvider([FIRST[format], JSON.stringify(answer)]), format)).text
      .split('\n').filter((line) => line.startsWith('data: {')).map((line) => JSON.parse(line.slice(6)) as Usage);
    // Chat: the reason comes after the content, tools are numbered as sent, and a list without tools is left out.
    const chat = await eventsOf('chat', chatJson({ content: ANSWER, tool_calls: [{ ...chatTools[0], index: 1 }] }, 'tool_calls'));
    expect(chat.flatMap((event) => event.choices).slice(-2)).toMatchObject([{ delta: { content: ANSWER, tool_calls: [{ index: 0 }] }, finish_reason: null }, { delta: {}, finish_reason: 'tool_calls' }]);
    expect(JSON.stringify(await eventsOf('chat', chatJson({ content: ANSWER, tool_calls: [] }, 'stop')))).not.toContain('"tool_calls":[]');
    // Responses: text, refusals and arguments come as deltas.
    const refusal = { type: 'message', id: 'msg_2', role: 'assistant', content: [{ type: 'refusal', refusal: 'No.' }] };
    const responses = await eventsOf('responses', responsesAnswer([textItem, refusal, mixedItems[0]]));
    expect(responses).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'response.output_text.delta', delta: ANSWER }), expect.objectContaining({ type: 'response.output_text.done', text: ANSWER }),
      expect.objectContaining({ type: 'response.refusal.delta', delta: 'No.' }), expect.objectContaining({ type: 'response.refusal.done', refusal: 'No.' }),
      expect.objectContaining({ type: 'response.output_item.added', item: expect.objectContaining({ type: 'function_call', arguments: '', status: 'in_progress' }) }),
      expect.objectContaining({ type: 'response.function_call_arguments.delta', delta: '{"name":"secret"}' }), expect.objectContaining({ type: 'response.function_call_arguments.done', arguments: '{"name":"secret"}' }),
    ]));
    // Messages: no signature is made up, and one message_delta ends the answer.
    const messages = await eventsOf('anthropic', { ...messagesJson([{ type: 'thinking', thinking: 'Hm.' }, { type: 'text', text: ANSWER }], 'end_turn'), stop_reason: undefined });
    expect(JSON.stringify(messages)).not.toContain('signature_delta');
    expect(messages.filter(({ type }) => type === 'message_delta')).toHaveLength(1);
  });

  const FAILURE = { chat: /\n\ndata: \{"error":\{[^\n]*\}\}\n\n$/, responses: /\n\nevent: response\.failed\ndata: [^\n]*"status":"failed"[^\n]*\n\n$/, anthropic: /\n\nevent: error\ndata: \{"type":"error","error":\{[^\n]*\}\}\n\n$/ };
  it.each((['chat', 'responses', 'anthropic'] as const).flatMap((format) => [
    [format, 'a JSON error', '{"error":{"message":"acme"}}', 402], [format, 'a JSON error with status 200', '{"error":{"message":"acme"}}', 200], [format, 'no answer', '', 200], [format, 'a page', '<html>acme</html>', 403],
  ] as const))('%s: %s after a streamed tool round ends the stream with an error that does not quote the upstream', async (format, _name, answer, status) => {
    for (const maxIterations of [5, 1]) {
      const inner = scriptedProvider([FIRST[format]]);
      const streamed = inner.handleRequestStream!;
      let calls = 0;
      inner.handleRequestStream = async (req, callbacks) => (calls++ === 0 ? streamed(req, callbacks)
        : { requestId: req.requestId, statusCode: status, headers: { 'content-type': 'text/html' }, body: encoder.encode(answer) });
      const { received, text, ends, returned } = await stream(inner, format, maxIterations);
      expect(ends).toBe(1);
      expect(text).toMatch(FAILURE[format]);
      expect(text).not.toContain('acme');
      expect(decoder.decode(returned)).toBe(text);
      expect(cost(received, format)).toBe(0);
    }
  });

  it('a Responses completion typed by its event name alone is totalled', async () => {
    const answer = responsesSse(true, USAGE).replace('"type":"response.completed",', '');
    const { received, text } = await stream(scriptedProvider([responsesSse(false, USAGE), answer]), 'responses');
    expectPaid(received, 'responses', CHAT_COST);
    expect(text.match(/event: response\.completed/g)).toHaveLength(1);
  });
});

// One call that did not complete, or an answer in an unusual form, leaves the bytes as the upstream sent them.
describe('agent loop usage of an irregular loop', () => {
  const ERROR = 'event: error\ndata: upstream dropped\n\n';
  const usage = { input_tokens: 1000, output_tokens: 20 };

  it.each([
    ['zeros', { input_tokens: 0, output_tokens: 0 }],
    ['null', null],
  ])('response.failed with usage as %s costs nothing', async (_name, reported) => {
    const failed = sse([['response.failed', { type: 'response.failed', response: { id: 'resp_1', status: 'failed', error: { message: 'overloaded' }, usage: reported } }]]);
    const { received, text } = await stream(scriptedProvider([responsesSse(false, usage), failed]), 'responses');
    expect(cost(received, 'responses')).toBe(0);
    expect(text).toContain(failed);
  });

  it('an error after an early estimate costs that estimate only', async () => {
    const cut = chatSse(true, null, { prompt_tokens: 1000, completion_tokens: 1, estimated: true }).split('\n\n')[0] + '\n\n' + sse([[null, { error: { message: 'overloaded' } }]]);
    const { received } = await stream(scriptedProvider([chatSse(false, { prompt_tokens: 1000, completion_tokens: 20 }), cut]), 'chat');
    expect(cost(received, 'chat')).toBe(1000 * 3 + 1 * 15);
  });

  it.each([['stream', 200, 100 * 3 + 2 * 15], ['JSON', 502, 0]])('a chat answer (%s) that finishes with "error" returns %i and adds no earlier call', async (kind, statusCode, price) => {
    const [first, last] = [{ prompt_tokens: 1000, completion_tokens: 20 }, { prompt_tokens: 100, completion_tokens: 2 }];
    const failed = kind === 'stream' ? chatSse(true, last).replace('"finish_reason":"stop"', '"finish_reason":"error"')
      : JSON.stringify({ object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: ANSWER }, finish_reason: 'error' }], usage: last });
    expect(failed).toContain('"finish_reason":"error"');
    const result = await stream(scriptedProvider([chatSse(false, first), failed]), 'chat');
    expect(result.statusCode).toBe(statusCode);
    expect(cost(result.returned, 'chat')).toBe(price);
  });

  it('an error after the closing usage report leaves that report as it was', async () => {
    const last = STREAMS.anthropic[2]!.replace(/event: message_stop[^]*/, ERROR);
    const { received, text, ends } = await stream(scriptedProvider([STREAMS.anthropic[0]!, STREAMS.anthropic[1]!, last]), 'anthropic');
    // What the last call reported itself.
    expect(cost(received, 'anthropic')).toBe(10_160);
    expect(text.endsWith(ERROR)).toBe(true);
    expect(ends).toBe(1);
  });

  it.each([
    ['before its usage report', /event: message_delta[^]*/],
    ['after its usage report', /event: message_stop[^]*/],
  ])('a stream that breaks %s, with a part of the answer sent, ends with a failure and no second answer', async (_name, cut) => {
    const bodies = [STREAMS.anthropic[0]!, STREAMS.anthropic[1]!, STREAMS.anthropic[2]!.replace(cut, ''), JSON_ANSWERS[2]!];
    const { received, text, ends, returned, statusCode } = await stream(scriptedProvider(bodies, { failAfterStream: 2 }), 'anthropic');
    expect(text.split(ANSWER)).toHaveLength(2);
    expect(text.trimEnd().split('\n\n').at(-1)).toMatch(/^event: error\ndata: \{"type":"error"/);
    expect(decoder.decode(returned)).toBe(text);
    // It costs what this call reported, also if that was its opening only.
    expect(statusCode).toBe(200);
    expect(cost(received, 'anthropic')).toBe(cost(encoder.encode(bodies[2]), 'anthropic'));
    expect(ends).toBe(1);
  });

  // A Responses tool call whose response then fails: the parsed call still runs, the failed round costs nothing.
  const toolItem = { type: 'function_call', call_id: 'call_1', name: 'antseed_load_knowledge', arguments: '{"name":"facts"}' };
  const failedResponse = { id: 'resp_1', object: 'response', status: 'failed', error: { message: 'overloaded' }, output: [toolItem], usage: { input_tokens: 8000, output_tokens: 0 } };
  const failedRound = responsesSse(false, usage).replace(/event: response\.completed[^]*/, sse([['response.failed', { type: 'response.failed', response: failedResponse }]]));
  const upstreamError = `${responsesSse(false, { input_tokens: 8000, output_tokens: 0 })}event: error\ndata: {"type":"error","error":{"message":"overloaded"}}\n\n`;

  it.each([['response.failed', failedRound], ['an error event', upstreamError]])('a tool round that ends in %s is not added to the answer after it', async (_name, round) => {
    for (const maxIterations of [5, 1]) {
      const { received } = await stream(scriptedProvider([round, responsesSse(true, usage)]), 'responses', maxIterations);
      expect(cost(received, 'responses')).toBe(1000 * 3 + 20 * 15);
    }
  });

  const responsesJson = (status: string | undefined, output: unknown[], reported: Usage | null) => JSON.stringify({ object: 'response', status, output, usage: reported, error: null });

  it.each(['cancelled', 'queued', 'in_progress', 'failed'])('a Responses JSON answer that is %s is returned as it came', async (status) => {
    const bodies = [responsesJson('completed', [toolItem], usage), responsesJson(status, [], null)];
    const buffered = await new AntAgentProvider(scriptedProvider(bodies), agent).handleRequest(makeReq('responses'));
    const { returned } = await stream(scriptedProvider(bodies), 'responses');
    for (const body of [buffered.body, returned]) expect(cost(body, 'responses')).toBe(0);
  });

  it('a Responses JSON tool round that failed is not added to the answer after it', async () => {
    const bodies = [JSON.stringify(failedResponse), responsesJson(undefined, [], usage)];
    const buffered = await new AntAgentProvider(scriptedProvider(bodies), agent).handleRequest(makeReq('responses'));
    const { returned } = await stream(scriptedProvider(bodies), 'responses');
    for (const body of [buffered.body, returned]) expect(cost(body, 'responses')).toBe(1000 * 3 + 20 * 15);
  });

  it.each([
    ['a flat error', { code: 'rate_limit_exceeded', message: 'Slow down.' }, 330],
    ['an error type without a message', { type: 'error', code: 'server_error' }, 330],
    ['an error in its response', { response: { error: { message: 'Slow down.' } } }, 330],
    ['a failed response', { type: 'response.failed', response: { status: 'failed' } }, 330],
    ['an answer with an empty error', { ...JSON.parse(responsesJson('completed', [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: ANSWER }] }], null)), error: {} }, 3630],
  ])('a Responses JSON answer that is %s costs every call only if it did not fail', async (_name, answer, expected) => {
    const bodies = [responsesJson('completed', [toolItem], usage), JSON.stringify({ ...answer, usage: { input_tokens: 100, output_tokens: 2 } })];
    const buffered = await new AntAgentProvider(scriptedProvider(bodies), agent).handleRequest(makeReq('responses'));
    const { returned } = await stream(scriptedProvider(bodies), 'responses');
    for (const body of [buffered.body, returned]) {
      expect(cost(body, 'responses')).toBe(expected);
      if (expected === 3630) expectPaid(body, 'responses', expected);
    }
  });

  // The first two calls as they are, the last one changed: it costs what it reported itself.
  const lastCall = (format: Format, change: (body: string) => string) => stream(scriptedProvider([STREAMS[format][0]!, STREAMS[format][1]!, change(STREAMS[format][2]!)]), format);

  it.each([
    ['responses', 'response.completed', /\n$/, 10_160],
    ['anthropic', 'message_delta', /\nevent: message_stop[^]*/, 10_160],
  ] as const)('a stream (%s) cut before the blank line of %s costs its last call', async (format, _event, cut, expected) => {
    const { received } = await lastCall(format, (body) => body.replace(cut, ''));
    expect(cost(received, format)).toBe(expected);
  });

  it('a Messages loop in which a tool round ends before message_stop costs the other calls', async () => {
    const bodies = STREAMS.anthropic.map((body, call) => (call === 1 ? body.slice(0, body.indexOf('event: message_stop')) : body));
    const { received } = await stream(scriptedProvider(bodies), 'anthropic');
    expectPaid(received, 'anthropic', (2100 + 220) * 3 + 2000 + (30 + 500) * 15);
  });

  it('a Messages loop in which the answer ends before message_stop costs its last call', async () => {
    const bodies = STREAMS.anthropic.map((body, call) => (call === 2 ? body.slice(0, body.indexOf('event: message_stop')) : body));
    const { received, text } = await stream(scriptedProvider(bodies), 'anthropic');
    expect(cost(received, 'anthropic')).toBe(10_160);
    expect(text).toMatch(/event: message_delta\n[^\n]*"usage":\{"input_tokens":220,[^}]*"output_tokens":500,"estimated":true\}/);
  });

  it('a Messages stream that ends without a stop reason costs its last call', async () => {
    const { received } = await lastCall('anthropic', (body) => body.replace(/"delta":\{"stop_reason":"end_turn"\}/, '"delta":{}').replace(/event: message_stop[^]*/, ''));
    expect(cost(received, 'anthropic')).toBe(10_160);
  });

  const chatUsage = { prompt_tokens: 1000, completion_tokens: 20 };

  it.each([
    ['chat', 'an error joined with [DONE]', 'data: {"error":{"message":"upstream failed"}}\ndata: [DONE]\n\n', 3300],
    ['responses', 'response.failed without JSON', 'event: response.failed\ndata: upstream failed\n\n', 10_160],
    ['anthropic', 'an error name after two spaces', 'event:  error\ndata: upstream failed\n\n', 10_160],
  ] as const)('an answer (%s) that ends in %s costs its last call', async (format, _name, failure, expected) => {
    const { received } = format === 'chat'
      ? await stream(scriptedProvider([chatSse(false, chatUsage), chatSse(true, chatUsage).replace('data: [DONE]\n\n', failure)]), 'chat')
      : await lastCall(format, (body) => body + failure);
    expect(cost(received, format)).toBe(expected);
  });

  // A round reports 2,000/100 to the buyer, breaks off after its tool call, and the loop goes on. The other calls count
  // 4,000/40.
  it.each([
    ['', { prompt_tokens: 2000, completion_tokens: 100 }],
    [' as an estimate', { prompt_tokens: 2000, completion_tokens: 100, estimated: true }],
  ])('a failed tool round that reported usage%s leaves the other calls counted', async (_name, early) => {
    const broken = chatSse(false, null, early).split('\n\n').slice(0, 2).join('\n\n') + `\n\n${ERROR}`;
    const answer = chatSse(true, { prompt_tokens: 3000, completion_tokens: 20 });
    for (const maxIterations of [5, 2]) {
      const { received, returned, text } = await stream(scriptedProvider([chatSse(false, chatUsage), broken, answer]), 'chat', maxIterations);
      for (const body of [received, returned]) expect(cost(body, 'chat')).toBe(4000 * 3 + 40 * 15);
      expect(text).toContain(ANSWER);
    }
  });

  // Each loop is one call away from regular, and the buyer gets what the loop forwarded before calls were added up:
  // every call up to its tool call, and the answer whole.
  const oneUsage = `"usage":${JSON.stringify(chatUsage)}`;
  const chatCall = chatSse(false, chatUsage);
  const chatAnswer = chatSse(true, chatUsage);
  const estimate = { ...chatUsage, prompt_tokens: 30_000, estimated: true };
  const estimatedAnswer = chatSse(true, { ...chatUsage, estimated: true });
  const chatEnd = chatAnswer.replace('data: [DONE]\n\n', '');
  const responsesCall = responsesSse(false, usage);
  const messagesCall = anthropicSse(false, { input_tokens: 1000, output_tokens: 1 }, { output_tokens: 20 });
  const messagesAnswer = anthropicSse(true, { input_tokens: 1000, output_tokens: 1 }, { output_tokens: 20 });

  it('one of two chat choices is cut off: the count that came before says zeros, and comes again at the end', async () => {
    const cut = sse([[null, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: chatUsage }], [null, { choices: [{ index: 1, delta: { content: 'cut' }, finish_reason: null }], usage: null }]]);
    for (const maxIterations of [5, 1]) {
      const { received, text } = await stream(scriptedProvider([chatCall, cut]), 'chat', maxIterations);
      expect(text.startsWith(untotalled([chatCall, cut]).replace(oneUsage, '"usage":{"prompt_tokens":0,"completion_tokens":0}'))).toBe(true);
      expect(text).toMatch(/"content":"cut"[^\n]*\n\ndata: \{"choices":\[\],"usage":\{"prompt_tokens":1000,"completion_tokens":20,[^\n]*"estimated":true\}\}\n\n$/);
      expect(cost(received, 'chat')).toBe(3300);
    }
  });

  it.each<[name: string, format: Format, bodies: string[], price: number]>([
    ['an event after the last readable usage report is not valid JSON', 'chat', [chatCall, chatAnswer.replace('"finish_reason":"stop"}],"usage":null', `"finish_reason":"stop"}],${oneUsage}`).replace('"choices":[],"usage":{', '"choices":[],"usage":\ndata: garbage{')], 3300],
    ['the answer is cut inside its usage event', 'chat', [chatCall, chatEnd.replace(/\n$/, '')], 3300],
    ['the finish reason is a number', 'chat', [chatCall, chatEnd.replace('"finish_reason":"stop"', '"finish_reason":1')], 3300],
    ['the finish reason is empty', 'chat', [chatCall, chatEnd.replace('"finish_reason":"stop"', '"finish_reason":""')], 3300],
    ['the stop reason is true', 'anthropic', [messagesCall, messagesAnswer.replace('"stop_reason":"end_turn"', '"stop_reason":true').replace(/event: message_stop[^]*/, '')], 3300],
    ['[DONE] shares its event with other data', 'chat', [chatCall, chatEnd.replace('"finish_reason":"stop"', '"finish_reason":null') + 'data: garbage\ndata: [DONE]\n\n'], 3300],
  ])('%s: the bytes and the price stay', async (_name, format, bodies, price) => {
    for (const maxIterations of [5, bodies.length - 1]) {
      const { received, text } = await stream(scriptedProvider(bodies), format, maxIterations);
      expect(unmarked(text).split('\n\n').map(format === 'anthropic' ? withoutUsage : String)).toEqual(untotalled(bodies).split('\n\n').map(format === 'anthropic' ? withoutUsage : String));
      expect(cost(received, format)).toBe(price);
    }
  });

  it('an answer whose finish shares its event with other text is complete, and costs every call', async () => {
    const answer = chatEnd.replace(/\n\n(data: [^\n]*"finish_reason":"stop")/, '\n\ndata: garbage\n$1');
    expect(answer).toContain('garbage');
    for (const maxIterations of [5, 1]) {
      const { received, text } = await stream(scriptedProvider([chatCall, answer]), 'chat', maxIterations);
      expect(cost(received, 'chat')).toBe(6600);
      expect(text).toContain('data: garbage\n');
    }
  });

  it('a chat tool round that is cut inside its usage event is not charged', async () => {
    const { received } = await stream(scriptedProvider([chatCall.replace(/\n\ndata: \[DONE\]\n\n$/, '\n'), chatAnswer]), 'chat');
    expectPaid(received, 'chat', 3300);
  });

  it('a chat tool round with an estimate of the upstream alone costs that estimate', async () => {
    const { received } = await stream(scriptedProvider([chatSse(false, estimate), chatAnswer]), 'chat');
    expectPaid(received, 'chat', 30_000 * 3 + 20 * 15 + 3300);
  });

  // What buyer and seller bill a chat answer without usage: an estimate from the buyer's request and the answer's text.
  const estimated = cost(encoder.encode(chatSse(true, null)), 'chat');

  it.each<[name: string, format: Format, bodies: string[], price: number]>([
    ['none (chat)', 'chat', [chatCall, chatSse(true, null)], 3300 + estimated],
    ['none (chat, no [DONE])', 'chat', [chatCall, chatSse(true, null).replace('data: [DONE]\n\n', '')], 3300 + estimated],
    ['zeros (chat)', 'chat', [chatCall, chatSse(true, { prompt_tokens: 0, completion_tokens: 0 })], 3300 + estimated],
    ['none (responses)', 'responses', [responsesCall, responsesSse(true, {}).replace(',"usage":{}', '')], 3300],
    ['empty usage (responses)', 'responses', [responsesCall, responsesSse(true, {})], 3300],
    ['empty usage (anthropic)', 'anthropic', [messagesCall, anthropicSse(true, {}, {})], 3300],
    ['none (anthropic)', 'anthropic', [messagesCall, anthropicSse(true, {}, {}).replaceAll(/,"usage":\{\}/g, '')], 3300],
    ['none, as the third call', 'anthropic', [messagesCall, messagesCall, anthropicSse(true, {}, {})], 6600],
    ['an estimate, after a visible estimate', 'chat', [chatSse(false, chatUsage, estimate), estimatedAnswer], 6600],
    ['an estimate, after a visible real report', 'chat', [chatSse(false, chatUsage, chatUsage), estimatedAnswer], 6600],
  ])('a complete answer whose own usage is %s costs the calls before it too', async (_name, format, bodies, price) => {
    expect(estimated).toBeGreaterThan(0);
    for (const maxIterations of [5, bodies.length - 1]) {
      const { received, returned, ends } = await stream(scriptedProvider(bodies), format, maxIterations);
      expectPaid(received, format, price);
      expect(decoder.decode(returned)).toBe(decoder.decode(received));
      expect(ends).toBe(1);
    }
  });

  it.each<[format: Format, round: unknown, answer: Usage, price: number]>([
    ['chat', { choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'antseed_load_knowledge', arguments: '{"name":"facts"}' } }] }, finish_reason: 'tool_calls' }], usage: chatUsage },
      { choices: [{ index: 0, message: { role: 'assistant', content: ANSWER }, finish_reason: 'stop' }] }, 3300 + estimated],
    ['responses', { status: 'completed', output: [toolItem], usage }, { status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: ANSWER }] }] }, 3300],
    ['anthropic', JSON.parse(anthropicJson(false, usage)), { ...JSON.parse(anthropicJson(true, {})), usage: undefined }, 3300],
  ])('a JSON answer (%s) without usage costs the call before it too', async (format, round, answer, price) => {
    const streamed = { chat: chatCall, responses: responsesCall, anthropic: messagesCall }[format];
    const bodies = [JSON.stringify(round), JSON.stringify(answer)];
    const buffered = await new AntAgentProvider(scriptedProvider(bodies), agent).handleRequest(makeReq(format));
    for (const body of [buffered.body, (await stream(scriptedProvider(bodies), format)).returned, (await stream(scriptedProvider([streamed, bodies[1]!]), format)).received]) expectPaid(body, format, price);
    // A body that is no answer costs nothing.
    const none = [JSON.stringify(round), '{"detail":"not an answer"}'];
    expect(decoder.decode((await new AntAgentProvider(scriptedProvider(none), agent).handleRequest(makeReq(format))).body)).toBe(none[1]);
    const late = await stream(scriptedProvider([streamed, none[1]!]), format);
    expect(late.text.trimEnd().split('\n\n').at(-1)).toContain('"error":');
  });

  it.each<[format: Format, bodies: string[]]>([
    ['responses', [responsesCall, responsesSse(false, {}), responsesSse(true, usage)]],
    ['anthropic', [messagesCall, anthropicSse(false, {}, {}), messagesAnswer]],
  ])('a tool round (%s) that reports no usage leaves the two calls that do counted', async (format, bodies) => {
    for (const calls of [bodies, [bodies[1]!, bodies[0]!, bodies[2]!]]) {
      for (const maxIterations of [5, 2]) {
        const { received, returned } = await stream(scriptedProvider(calls), format, maxIterations);
        expectPaid(received, format, 6600);
        expect(decoder.decode(returned)).toBe(decoder.decode(received));
      }
    }
  });

  it('a JSON tool round that reports no usage leaves the two calls that do counted', async () => {
    const bodies = [responsesJson('completed', [toolItem], usage), responsesJson('completed', [toolItem], null), responsesJson('completed', [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: ANSWER }] }], usage)];
    const buffered = await new AntAgentProvider(scriptedProvider(bodies), agent).handleRequest(makeReq('responses'));
    for (const body of [buffered.body, (await stream(scriptedProvider(bodies), 'responses')).returned]) expectPaid(body, 'responses', 6600);
  });

  // A round that breaks off after its tool call leaks nothing it reported before: the buyer takes the largest real count.
  const textChunk = (reported: Usage, content = 'Let me look.') => sse([[null, { id: 'c1', choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }], usage: reported }]]);
  const LARGE = { prompt_tokens: 9000, completion_tokens: 100 };
  const messagesText = (reported: Usage) => sse([
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Let me look.' } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: null }, usage: reported }],
  ]);
  const toolOf = (body: string) => body.split(/(?<=\n\n)/).filter((event) => /antseed_|content_block_/.test(event) && !event.includes('response.completed')).join('') + ERROR;
  it.each<[name: string, format: Format, broken: string]>([
    ['on a choice', 'chat', textChunk(LARGE) + toolOf(chatSse(false, null))],
    ['on another choice that finishes', 'chat', toolOf(chatSse(false, null)).replace(ERROR, textChunk(LARGE).replace('"index":0', '"index":1').replace('"finish_reason":null', '"finish_reason":"stop"') + ERROR)],
    ['in a chunk of its own', 'chat', textChunk(LARGE).replace(/"choices":\[.*\],"usage"/, '"choices":[],"usage"') + toolOf(chatSse(false, null))],
    ['next to a line that is not JSON', 'chat', textChunk(LARGE).replace('\n\n', '\ndata: garbage\n\n') + toolOf(chatSse(false, null))],
    ['in response.in_progress', 'responses', sse([['response.in_progress', { type: 'response.in_progress', response: { id: 'r1', status: 'in_progress', output: [], usage: { input_tokens: 9000, output_tokens: 100 } } }]]) + toolOf(responsesSse(false, {}))],
    ['in the middle of a Messages answer', 'anthropic', messagesText({ output_tokens: 100 }) + toolOf(anthropicSse(false, {}, {}))],
  ])('usage that a failed tool round reported %s (%s) is not charged', async (_name, format, broken) => {
    const answer = { chat: chatSse(true, chatUsage), responses: responsesSse(true, usage), anthropic: anthropicSse(true, { input_tokens: 1000, output_tokens: 1 }, { output_tokens: 20 }) }[format];
    const round = { chat: chatSse(false, chatUsage), responses: responsesSse(false, usage), anthropic: anthropicSse(false, { input_tokens: 1000, output_tokens: 1 }, { output_tokens: 20 }) }[format];
    // Without a text that the buyer has, the broken round is asked for again, so the next body is the answer.
    const goesOn = broken.startsWith(textChunk(LARGE).split('\n\n')[0]!) || format === 'anthropic';
    for (const [bodies, price] of [[[round, broken, answer], 6600], ...(goesOn ? [[[broken, round, answer], 6600] as const] : []), [[broken, answer], 3300]] as const) {
      for (const maxIterations of [5, bodies.length - 1]) {
        const { received, returned } = await stream(scriptedProvider([...bodies]), format, maxIterations);
        expect(cost(received, format)).toBe(price);
        expect(decoder.decode(received)).toContain(ANSWER);
        expect(decoder.decode(returned)).toBe(decoder.decode(received));
      }
    }
  });

  it('text that comes with a usage report is not held back, and the report does not count before the round is over', async () => {
    const chunks: string[] = [];
    let beforeEnd = '';
    const inner = scriptedProvider([chatSse(false, chatUsage), textChunk(LARGE) + chatSse(true, chatUsage)]);
    const streamed = inner.handleRequestStream!;
    inner.handleRequestStream = async (req, callbacks) => {
      const response = await streamed(req, callbacks);
      beforeEnd = chunks.join('');
      return response;
    };
    await new AntAgentProvider(inner, agent).handleRequestStream!(makeReq('chat'), { onResponseStart: () => {}, onResponseChunk: ({ data }) => { chunks.push(decoder.decode(data)); } });
    expect(beforeEnd).toContain('Let me look.');
    expect(beforeEnd).toContain(ANSWER);
    // The call's own largest report counts, as it does for a request answered in one call.
    expect(cost(encoder.encode(chunks.join('')), 'chat')).toBe(3300 + 9000 * 3 + 100 * 15);
  });

  it('an answer that is cut off after a usage report keeps the price of that report', async () => {
    const { received } = await stream(scriptedProvider([textChunk(LARGE)]), 'chat');
    expect(cost(received, 'chat')).toBe(9000 * 3 + 100 * 15);
  });

  it('a completed chat tool round without usage costs what the shared reader makes of its own request', async () => {
    for (const isStream of [true, false]) {
      const requests: Uint8Array[] = [];
      const jsonOf = (message: Usage, reported?: Usage) => JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: 'stop' }], ...(reported ? { usage: reported } : {}) });
      const call = { content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'antseed_load_knowledge', arguments: '{"name":"facts"}' } }] };
      const bodies = isStream ? [chatSse(false, null), chatSse(false, null), chatSse(true, chatUsage)] : [jsonOf(call), jsonOf(call), jsonOf({ content: ANSWER }, chatUsage)];
      const inner = scriptedProvider([...bodies]);
      const { handleRequestStream, handleRequest } = inner;
      inner.handleRequestStream = (req, callbacks) => { requests.push(req.body); return handleRequestStream!(req, callbacks); };
      inner.handleRequest = (req) => { requests.push(req.body); return handleRequest(req); };
      const { received, returned } = await stream(inner, 'chat');
      const rounds = [0, 1].map((round) => {
        const { usage: counted, estimated: isEstimate } = usageForBilling(requests[round]!, { statusCode: 200, body: encoder.encode(bodies[round]) });
        expect(isEstimate).toBe(true);
        return counted.freshInputTokens * 3 + counted.outputTokens * 15;
      });
      // The second request holds the first round and the tool's answer.
      expect(rounds[1]).toBeGreaterThan(rounds[0]!);
      expectPaid(isStream ? received : returned, 'chat', 3300 + rounds[0]! + rounds[1]!);
    }
  });

  it.each([['breaks off', (round: string) => round.replace(/data: [^\n]*"finish_reason":"tool_calls"[^]*/, '')], ['fails', (round: string) => round.replace('data: [DONE]\n\n', 'data: {"error":{"message":"overloaded"}}\n\n')]])('a chat tool round without usage that %s is not estimated', async (_name, broken) => {
    const { received } = await stream(scriptedProvider([broken(chatSse(false, null)), chatSse(true, chatUsage)]), 'chat');
    expectPaid(received, 'chat', 3300);
  });

  it.each(['nested', 'flat'])('a %s response.completed ends an answer, with or without usage of its own', async (kind) => {
    const shaped = (body: string) => (kind === 'nested' ? body : body.replace(/(event: response\.completed\ndata: \{"type":"response\.completed"),"response":\{(.*)\}\}/, '$1,$2}'));
    for (const maxIterations of [5, 1]) {
      const { received, returned } = await stream(scriptedProvider([responsesSse(false, usage), responsesSse(true, usage)].map(shaped)), 'responses', maxIterations);
      expect(cost(received, 'responses')).toBe(6600);
      expect(decoder.decode(received)).toContain(ANSWER);
      expect(decoder.decode(returned)).toBe(decoder.decode(received));
      const bare = await stream(scriptedProvider([responsesSse(false, usage), responsesSse(true, {}).replace(',"usage":{}', '')].map(shaped)), 'responses', maxIterations);
      expect(cost(bare.received, 'responses')).toBe(3300);
    }
  });

  it.each(['chat', 'responses', 'anthropic'] as const)('a late JSON body with status 200 that is no answer (%s) returns a failure status, one that is keeps its own', async (format) => {
    const round = { chat: chatSse(false, chatUsage), responses: responsesSse(false, usage), anthropic: anthropicSse(false, { input_tokens: 1000, output_tokens: 1 }, { output_tokens: 20 }) }[format];
    const answer = { chat: '{"choices":[{"index":0,"message":{"role":"assistant","content":"42"},"finish_reason":"stop"}]}', responses: '{"status":"completed","output":[]}', anthropic: anthropicJson(true, usage) }[format];
    for (const maxIterations of [5, 1]) {
      expect((await stream(scriptedProvider([round, '{"detail":"not an answer"}']), format, maxIterations)).statusCode).toBeGreaterThanOrEqual(400);
      expect((await stream(scriptedProvider([round, answer]), format, maxIterations)).statusCode).toBe(200);
    }
  });

  // The reader buyer and seller bill by ends a line at LF only, so the buyer gets no other line ending than LF and CRLF.
  it.each((['anthropic', 'chat', 'responses'] as const).flatMap((format) => [[true, true, false], [false, true, false], [false, false, true], [true, true, true]].map((inCr) => [format, inCr] as const)))('%s calls with bare CR line endings (%j) cost every call', async (format, inCr) => {
    const bodies = STREAMS[format].map((body, call) => (inCr[call] ? body.replaceAll('\n', '\r') : body));
    for (const maxIterations of [5, 2]) {
      const { received, returned, text } = await stream(scriptedProvider(bodies, { chunkBytes: 37 }), format, maxIterations);
      expect(text).not.toMatch(/\r(?!\n)/);
      expectPaid(received, format, TOTAL_COST);
      expect(decoder.decode(returned)).toBe(text);
    }
  });

  it.each(['anthropic', 'chat', 'responses'] as const)('one %s call with bare CR line endings costs what it reports, sent or only returned', async (format) => {
    const body = STREAMS[format][2]!;
    const inner = scriptedProvider([]);
    inner.handleRequestStream = async (req) => ({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: encoder.encode(body.replaceAll('\n', '\r')) });
    for (const answer of [(await stream(scriptedProvider([body.replaceAll('\n', '\r')]), format)).received, (await stream(inner, format)).returned]) expectPaid(answer, format, cost(encoder.encode(body), format));
  });

  it('the opening of a failed Messages round is not charged, also if the answer opens without usage', async () => {
    const [opening] = anthropicSse(false, { input_tokens: 1000, output_tokens: 1 }, {}).split(/(?=event: message_delta)/);
    for (const [start, delta, price] of [
      [{ input_tokens: 1500, output_tokens: 1 }, { output_tokens: 20 }, 4800],
      [{ input_tokens: 700, output_tokens: 1 }, { output_tokens: 20 }, 2400],
      [{}, { input_tokens: 700, output_tokens: 20 }, 2400],
    ] as const) {
      for (const maxIterations of [5, 1]) {
        const { received, returned } = await stream(scriptedProvider([opening! + ERROR, anthropicSse(true, start, delta)]), 'anthropic', maxIterations);
        expectPaid(received, 'anthropic', price);
        expect(decoder.decode(returned)).toBe(decoder.decode(received));
      }
    }
  });

  it('a cancelled Responses JSON result with usage and an agent tool call keeps its price', async () => {
    const message = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Partial' }] };
    const bodies = [responsesJson('completed', [toolItem], usage), responsesJson('cancelled', [message, toolItem], { input_tokens: 1200, output_tokens: 5 })];
    const buffered = await new AntAgentProvider(scriptedProvider(bodies), agent, { maxIterations: 1 }).handleRequest(makeReq('responses'));
    expect(cost(buffered.body, 'responses')).toBe(1200 * 3 + 5 * 15);
  });

  it('the call after the last allowed tool round breaks off: the buyer still gets all it sent', async () => {
    const chunks: Uint8Array[] = [];
    const provider = new AntAgentProvider(scriptedProvider(STREAMS.chat, { failAfterStream: 2 }), agent, { maxIterations: 2 });
    // It reported its usage, so the stream ends with a failure at the price of that call.
    const { statusCode, body } = await provider.handleRequestStream!(makeReq('chat'), { onResponseStart: () => {}, onResponseChunk: (chunk) => { chunks.push(chunk.data); } });
    const text = decoder.decode(Buffer.concat(chunks));
    expect(text).toContain(STREAMS.chat[2]!);
    expect(text.trimEnd().split('\n\n').at(-1)).toContain('The model call failed');
    expect(cost(body, 'chat')).toBe(cost(encoder.encode(STREAMS.chat[2]), 'chat'));
    expect({ statusCode, text: decoder.decode(body) }).toEqual({ statusCode: 200, text });
  });

  it('the call after the last allowed tool round breaks off without a report: it still throws', async () => {
    const provider = new AntAgentProvider(scriptedProvider([STREAMS.chat[0]!, sse([[null, { choices: [{ index: 0, delta: { content: 'It is' }, finish_reason: null }] }]])], { failAfterStream: 1 }), agent, { maxIterations: 1 });
    await expect(provider.handleRequestStream!(makeReq('chat'), { onResponseStart: () => {}, onResponseChunk: () => {} })).rejects.toThrow('upstream closed');
  });

  it('a failed answer that mixes a buyer tool with an agent tool reaches the buyer with its failure, and costs its own call only, like any stream that fails', async () => {
    const tool = (name: string) => ({ choices: [{ index: 0, delta: { tool_calls: [{ index: name === 'buyer_tool' ? 0 : 1, id: name, type: 'function', function: { name, arguments: '{}' } }] }, finish_reason: null }], usage: null });
    const visible = sse([[null, tool('buyer_tool')]]);
    const reported = sse([[null, { choices: [], usage: { prompt_tokens: 1700, completion_tokens: 30 } }]]) + ERROR;
    const prices = await Promise.all([sse([[null, tool('antseed_load_knowledge')]]), ''].map(async (hidden) => {
      const { received, text, ends } = await stream(scriptedProvider([chatCall, visible + hidden + reported]), 'chat');
      expect(text.endsWith(visible + reported)).toBe(true);
      expect(ends).toBe(1);
      return cost(received, 'chat');
    }));
    expect(prices).toEqual([1700 * 3 + 30 * 15, 1700 * 3 + 30 * 15]);
  });

  it('a JSON error in place of the answer carries no usage', async () => {
    const error = '{"error":{"message":"overloaded"},"choices":[]}';
    const chatCall = JSON.stringify({ choices: [{ message: { tool_calls: [{ id: 'call_1', function: { name: 'antseed_load_knowledge', arguments: '{"name":"facts"}' } }] } }], usage: { prompt_tokens: 1000, completion_tokens: 20 } });
    const { returned } = await stream(scriptedProvider([chatCall, error]), 'chat');
    expect(decoder.decode(returned)).toBe(error);
  });
});

describe('agent loop pass-through', () => {
  it.each([['the loop', undefined], ['the call after the last allowed round', 0]])('events in the start callback are part of the returned stream (%s)', async (_name, maxIterations) => {
    const [first, ...rest] = STREAMS.chat[2]!.split(/(?<=\n\n)/);
    const inner = scriptedProvider([]);
    inner.handleRequestStream = async (req, callbacks) => {
      const start = { requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: encoder.encode(first) };
      callbacks.onResponseStart(start);
      callbacks.onResponseChunk({ requestId: req.requestId, data: encoder.encode(rest.join('')), done: true });
      return { ...start, body: encoder.encode(STREAMS.chat[2]) };
    };
    const { text, returned } = await stream(inner, 'chat', maxIterations);
    expect(text).toBe(STREAMS.chat[2]);
    expect(decoder.decode(returned)).toBe(STREAMS.chat[2]);
  });

  it.each(['chat', 'responses'] as const)('a request answered in one call is passed through byte for byte (%s)', async (format) => {
    const { received, returned } = await stream(scriptedProvider([STREAMS[format][2]!], { chunkBytes: 37 }), format);
    expect(decoder.decode(received)).toBe(STREAMS[format][2]);
    expect(decoder.decode(returned)).toBe(STREAMS[format][2]);
  });

  it('a Messages request answered in one call says at its end what it costs, and all else is passed through', async () => {
    const answer = STREAMS.anthropic[2]!;
    const { received, returned, text } = await stream(scriptedProvider([answer], { chunkBytes: 37 }), 'anthropic');
    expect(decoder.decode(returned)).toBe(text);
    expect(cost(received, 'anthropic')).toBe(cost(encoder.encode(answer), 'anthropic'));
    // The opening says zeros: the call can still fail, and no later report could take its counts back.
    expect(text).toContain('"usage":{"input_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0}');
    expect(text).toContain('"usage":{"input_tokens":170,"cache_creation_input_tokens":50,"cache_read_input_tokens":2000,"output_tokens":500}');
    expect(withoutUsage(text)).toBe(withoutUsage(answer));
  });
});
