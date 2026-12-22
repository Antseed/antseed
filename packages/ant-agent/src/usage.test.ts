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

function makeReq(format: Format): SerializedHttpRequest {
  const messages = [{ role: 'user', content: 'What is the answer?' }];
  const body = { model: 'test-model', ...(format === 'responses' ? { input: messages } : { messages }) };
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
async function stream(provider: Provider, format: Format, maxIterations?: number) {
  const chunks: Uint8Array[] = [];
  let ends = 0;
  let start: SerializedHttpResponse | undefined;
  const returned = await new AntAgentProvider(provider, agent, { maxIterations }).handleRequestStream!(makeReq(format), {
    onResponseStart: (response) => { start = response; },
    onResponseChunk: (chunk) => {
      expect(ends, 'a chunk after the end').toBe(0);
      chunks.push(chunk.data);
      if (chunk.done) ends += 1;
    },
  });
  // The seller signs the returned headers, the buyer checks them against those the stream started with.
  if (start) expect(returned.headers).toEqual(start.headers);
  const received = new Uint8Array(Buffer.concat(chunks));
  return { received, text: decoder.decode(received), ends, returned: returned.body, statusCode: returned.statusCode };
}

describe('agent loop usage of a complete answer', () => {
  it('buffered loop: the returned body costs every call', async () => {
    const response = await new AntAgentProvider(scriptedProvider(JSON_ANSWERS), agent).handleRequest(makeReq('anthropic'));
    expect(cost(response.body, 'anthropic')).toBe(TOTAL_COST);
  });

  it.each(['anthropic', 'chat', 'responses'] as const)('%s stream: the forwarded bytes cost every call', async (format) => {
    const { received, text, ends, returned } = await stream(scriptedProvider(STREAMS[format]), format);
    expect(cost(received, format)).toBe(TOTAL_COST);
    expect(decoder.decode(returned)).toBe(text);
    expect(text).toContain(ANSWER);
    expect(ends).toBe(1);
  });

  it.each([['LF', '\n'], ['CRLF', '\r\n']])('a stream with %s line endings, cut anywhere, costs every call and keeps its line endings', async (_name, eol) => {
    const bodies = STREAMS.anthropic.map((body) => body.replaceAll('\n', eol));
    const { received, text } = await stream(scriptedProvider(bodies, { chunkBytes: 37 }), 'anthropic');
    expect(cost(received, 'anthropic')).toBe(TOTAL_COST);
    expect(text.replaceAll(eol, '')).not.toMatch(/[\r\n]/);
    expect(text).toContain(ANSWER);
  });

  it('counts the call after the last allowed tool round', async () => {
    const { received } = await stream(scriptedProvider(STREAMS.anthropic), 'anthropic', 2);
    expect(cost(received, 'anthropic')).toBe(TOTAL_COST);
  });

  it('JSON answers on the streaming path: the returned body costs every call', async () => {
    const { returned } = await stream(scriptedProvider(JSON_ANSWERS), 'anthropic');
    expect(cost(returned, 'anthropic')).toBe(TOTAL_COST);
  });

  it('a JSON retry after a stream that did not start costs every completed call', async () => {
    const inner = scriptedProvider(JSON_ANSWERS);
    let calls = 0;
    const streamed = inner.handleRequestStream!;
    inner.handleRequestStream = async (req, callbacks) => {
      if (++calls === 3) throw new Error('connection refused');
      return streamed(req, callbacks);
    };
    const { text, returned } = await stream(inner, 'anthropic');
    expect(cost(returned, 'anthropic')).toBe(TOTAL_COST);
    expect(decoder.decode(returned)).toBe(text);
  });

  // Two chat calls of 1,000 input and 20 output tokens each.
  const CHAT = { prompt_tokens: 1000, completion_tokens: 20 };
  const CHAT_COST = 2 * (1000 * 3 + 20 * 15);
  const EARLY = { prompt_tokens: 50_000, completion_tokens: 1, estimated: true };

  it('a final report replaces the early estimate of its call', async () => {
    const { received } = await stream(scriptedProvider([chatSse(false, CHAT, EARLY), chatSse(true, CHAT, EARLY)]), 'chat');
    expect(cost(received, 'chat')).toBe(CHAT_COST);
  });

  it.each([['real', CHAT, CHAT_COST], ['only estimated', { ...CHAT, estimated: true }, CHAT_COST / 2]])('usage next to another event, without a blank line between them, counts if it is real (%s)', async (_name, usage, expected) => {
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
      expect(cost(received, 'chat')).toBe(CHAT_COST);
      expect(text.match(/"usage":\{"prompt_tokens":2000/g)).toHaveLength(1);
      expect(text.endsWith('data: [DONE]\n\n')).toBe(true);
      expect(ends).toBe(1);
    }
  });

  /** Runs a chat request, and also returns what the buyer had received when the last call had sent everything. */
  async function streamAndWatch(bodies: string[]) {
    const chunks: Uint8Array[] = [];
    let beforeEnd = '';
    const inner = scriptedProvider(bodies);
    const streamed = inner.handleRequestStream!;
    inner.handleRequestStream = async (req, callbacks) => {
      const response = await streamed(req, callbacks);
      beforeEnd = decoder.decode(Buffer.concat(chunks));
      return response;
    };
    await new AntAgentProvider(inner, agent).handleRequestStream!(makeReq('chat'), { onResponseStart: () => {}, onResponseChunk: (chunk) => { chunks.push(chunk.data); } });
    return { received: new Uint8Array(Buffer.concat(chunks)), beforeEnd };
  }

  it('a usage chunk before the text does not hold the text back', async () => {
    const usageFirst = `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 0 } })}\n\n`;
    const { received, beforeEnd } = await streamAndWatch([chatSse(false, CHAT), usageFirst + chatSse(true, CHAT)]);
    expect(beforeEnd).toContain(ANSWER);
    expect(cost(received, 'chat')).toBe(CHAT_COST);
  });

  it('cache hits reported under different names per call keep the cached price', async () => {
    const calls = [
      chatSse(false, { ...CHAT, prompt_tokens_details: { cached_tokens: 800 } }),
      chatSse(true, { ...CHAT, prompt_cache_hit_tokens: 700, prompt_cache_miss_tokens: 300 }),
    ];
    const { received } = await stream(scriptedProvider(calls), 'chat');
    expect(cost(received, 'chat')).toBe(500 * 3 + 1500 * 1 + 40 * 15);
  });

  it('counts reported as numeric strings are added up', async () => {
    const { received } = await stream(scriptedProvider([chatSse(false, { prompt_tokens: '1000', completion_tokens: '20' }), chatSse(true, CHAT)]), 'chat');
    expect(cost(received, 'chat')).toBe(CHAT_COST);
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
      expect(cost(received, format)).toBe(CHAT_COST);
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
    expect(cost(answer, 'anthropic')).toBe(TOTAL_COST);
  });

  it('a chat choice that goes on after another one finished is not held back', async () => {
    const chunk = (index: number, content: string, finish: string | null, usage: Usage | null = null): [null, unknown] => [null, { choices: [{ index, delta: { content }, finish_reason: finish }], usage }];
    const answer = sse([chunk(0, 'one', null), chunk(0, '', 'stop', CHAT), chunk(1, 'the other choice', null), chunk(1, '', 'stop'), [null, { choices: [], usage: CHAT }], [null, '[DONE]']]);
    const { received, beforeEnd } = await streamAndWatch([chatSse(false, CHAT), answer]);
    expect(beforeEnd).toContain('the other choice');
    expect(cost(received, 'chat')).toBe(CHAT_COST);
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

  // The reader buyer and seller bill by ends a line at LF only, so it can't see events in bare CR. Both must find the
  // total, whichever version they run: that reader, and one that ends a line at CR too, as the SSE standard says.
  const CR_LOOPS = (['anthropic', 'chat', 'responses'] as const).flatMap((format) => [[true, true, true], [true, true, false], [false, false, true]].map((inCr) => [format, inCr] as const));
  it.each(CR_LOOPS)('%s calls in bare CR (%j) cost every call for a reader of LF lines and of CR lines', async (format, inCr) => {
    const bodies = STREAMS[format].map((body, call) => (inCr[call] ? body.replaceAll('\n', '\r') : body));
    const { received, text, ends, returned } = await stream(scriptedProvider(bodies, { chunkBytes: 37 }), format);
    const readable = text.split('\n').map((line) => line.trim()).filter((line) => /^data:.*\}$/.test(line) && !line.includes('\r')).join('\n\n');
    for (const bytes of [received, encoder.encode(readable), encoder.encode(text.replace(/\r\n?/g, '\n'))]) expect(cost(bytes, format)).toBe(TOTAL_COST);
    expect(text).toContain(ANSWER);
    expect(ends).toBe(1);
    expect(decoder.decode(returned)).toBe(text);
  });

  it('an answer in bare CR that mixes a buyer tool with an agent tool costs every call', async () => {
    const calls = [chatSse(false, CHAT), mixedChat(false, 'end')].map((body) => body.replaceAll('\n', '\r'));
    const { received, text } = await stream(scriptedProvider(calls), 'chat');
    for (const bytes of [received, encoder.encode(text.replace(/\r\n?/g, '\n'))]) expect(cost(bytes, 'chat')).toBe(CHAT_COST);
  });

  it.each([['with', 5], ['without', 4]])('chat usage that comes before the finish chunk is totalled (%s [DONE])', async (_name, count) => {
    const [role, content, finish, usage, done] = chatSse(true, CHAT).split(/(?<=\n\n)/);
    const answer = [role, content, usage, finish, done].slice(0, count).join('');
    const { received, ends } = await stream(scriptedProvider([chatSse(false, CHAT), answer]), 'chat');
    expect(cost(received, 'chat')).toBe(CHAT_COST);
    expect(ends).toBe(1);
  });

  it('a last usage report that shares its event with [DONE] gets the total, and [DONE] stays', async () => {
    for (const [from, to] of [['}\n\ndata: [DONE]', '}\ndata: [DONE]'], [/(data: [^\n]*)\n\ndata: \[DONE\]/, 'data: [DONE]\n$1']] as const) {
      const { received, text, ends } = await stream(scriptedProvider([chatSse(false, CHAT), chatSse(true, CHAT).replace(from, to)]), 'chat');
      expect(cost(received, 'chat')).toBe(CHAT_COST);
      expect(text.split('\n\n').at(-2)!.split('\n').filter((line) => line === 'data: [DONE]')).toHaveLength(1);
      expect(ends).toBe(1);
    }
  });

  // The answer comes as JSON without events after a tool round was streamed: the buyer gets it as events.
  const chatJson = (message: Usage, finish_reason: string) => ({ id: 'chatcmpl-1', object: 'chat.completion', model: 'test-model', choices: [{ index: 0, message: { role: 'assistant', content: null, ...message }, finish_reason }], usage: CHAT });
  const responsesAnswer = (output: unknown[], more: Usage = {}) => ({ id: 'resp_1', object: 'response', model: 'test-model', status: 'completed', output, usage: { input_tokens: 1000, output_tokens: 20 }, ...more });
  const textItem = { id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: ANSWER, annotations: [] }] };
  const called = (name: string) => ({ call_id: `call_${name}`, name, arguments: '{"name":"x"}' });
  const chatTools = ['buyer_tool', 'antseed_load_knowledge'].map((name) => ({ id: `call_${name}`, type: 'function', function: { name, arguments: '{"name":"x"}' } }));
  const responsesTools = ['buyer_tool', 'antseed_load_knowledge'].map((name) => ({ type: 'function_call', ...called(name) }));
  const messagesJson = (content: unknown[], stop_reason: string) => ({ id: 'msg_1', type: 'message', role: 'assistant', model: 'test-model', content, stop_reason, stop_sequence: null, usage: { input_tokens: 1000, output_tokens: 20 } });
  const messagesTools = ['buyer_tool', 'antseed_load_knowledge'].map((name) => ({ type: 'tool_use', id: `toolu_${name}`, name, input: { name: 'x' } }));
  const FIRST: Record<Format, string> = {
    chat: chatSse(false, CHAT), responses: responsesSse(false, { input_tokens: 1000, output_tokens: 20 }), anthropic: anthropicSse(false, { input_tokens: 1000, output_tokens: 1 }, { output_tokens: 20 }),
  };

  it.each<[name: string, format: Format, answer: unknown, shown: string]>([
    ['chat text', 'chat', chatJson({ content: ANSWER }, 'stop'), ANSWER],
    ['chat tools', 'chat', chatJson({ tool_calls: chatTools }, 'tool_calls'), 'buyer_tool'],
    ['responses text', 'responses', responsesAnswer([textItem]), ANSWER],
    ['responses text cut at the limit', 'responses', responsesAnswer([textItem], { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }), ANSWER],
    ['responses tools', 'responses', responsesAnswer(responsesTools), 'buyer_tool'],
    ['messages text', 'anthropic', messagesJson([{ type: 'thinking', thinking: 'Hm.', signature: 'sig' }, { type: 'text', text: ANSWER }], 'end_turn'), ANSWER],
    ['messages tools', 'anthropic', messagesJson(messagesTools, 'tool_use'), 'buyer_tool'],
  ])('a JSON answer after a streamed tool round reaches the buyer as events that cost every call (%s)', async (_name, format, answer, shown) => {
    for (const maxIterations of [5, 1]) {
      const { received, text, ends, returned } = await stream(scriptedProvider([FIRST[format], echoing(JSON.stringify(answer))]), format, maxIterations);
      expect(cost(received, format)).toBe(CHAT_COST);
      expect(ends).toBe(1);
      expect(text).toContain(shown);
      expect(text).not.toMatch(/antseed_|SECRET/);
      expect(decoder.decode(returned)).toBe(text);
      // Every event is one a client of the format can read, also through the adapter.
      expect(text.endsWith('\n\n')).toBe(true);
      for (const line of text.split('\n').filter((each) => each.startsWith('data: {'))) expect(() => JSON.parse(line.slice(6))).not.toThrow();
      for (const other of ['chat', 'responses', 'anthropic'] as const) if (other !== format) {
        const client = translated(received, format, other);
        expect(client).toContain(shown);
        if (shown === 'buyer_tool') expect(client).toMatch(/\{\\"name\\":\\"x\\"\}/);
      }
    }
  });

  it.each([
    ['chat', { id: 'c', choices: [{ index: 0, finish_reason: 'stop' }] }], ['responses', { id: 'r' }], ['anthropic', { id: 'm', stop_reason: 'end_turn' }],
  ] as const)('a JSON answer with fields missing still ends the stream (%s)', async (format, answer) => {
    const { text, ends } = await stream(scriptedProvider([FIRST[format], JSON.stringify(answer)]), format);
    expect(ends).toBe(1);
    expect(text).toMatch(/data: \[DONE\]|response\.completed|message_stop/);
  });

  const FAILURE = { chat: /\n\ndata: \{"error":\{[^\n]*\}\}\n\n$/, responses: /\n\nevent: response\.failed\ndata: [^\n]*"status":"failed"[^\n]*\n\n$/, anthropic: /\n\nevent: error\ndata: \{"type":"error","error":\{[^\n]*\}\}\n\n$/ };
  it.each((['chat', 'responses', 'anthropic'] as const).flatMap((format) => [
    [format, 'a JSON error', JSON.stringify({ error: { message: 'account acme is out of credit' } }), 402], [format, 'a JSON error with status 200', '{"error":{"message":"acme"}}', 200], [format, 'no answer', '', 200], [format, 'a page', '<html>acme</html>', 403],
  ] as const))('%s: %s after a streamed tool round ends the stream with an error that does not quote the upstream', async (format, _name, answer, status) => {
    const inner = scriptedProvider([FIRST[format]]);
    const streamed = inner.handleRequestStream!;
    let calls = 0;
    inner.handleRequestStream = async (req, callbacks) => (calls++ === 0 ? streamed(req, callbacks)
      : { requestId: req.requestId, statusCode: status, headers: { 'content-type': 'text/html' }, body: encoder.encode(answer) });
    const { received, text, ends, returned, statusCode } = await stream(inner, format);
    expect(ends).toBe(1);
    expect(text).toMatch(FAILURE[format]);
    expect(text).not.toContain('acme');
    // The seller charges nothing for a failed status, and still sees what its upstream said.
    expect(statusCode).toBe(status === 200 ? 502 : status);
    if (status !== 200) expect(decoder.decode(returned)).toBe(answer);
    // At most what the buyer was already sent: the first counts of the Messages tool round.
    expect(cost(received, format)).toBeLessThanOrEqual(format === 'anthropic' ? 3015 : 0);
  });

  /** The second streamed call throws, after `forwards` if given. The loop then asks once more without a stream. */
  function throwsInSecondCall(bodies: string[], forwards?: string): { inner: Provider; retries: () => number } {
    const inner = scriptedProvider(bodies);
    const { handleRequest, handleRequestStream } = inner;
    let calls = 0;
    let retries = 0;
    inner.handleRequest = async (req) => { retries += 1; return handleRequest(req); };
    inner.handleRequestStream = async (req, callbacks) => {
      if (++calls === 1) return handleRequestStream!(req, callbacks);
      if (forwards) callbacks.onResponseChunk({ requestId: req.requestId, data: encoder.encode(forwards), done: false });
      throw new Error('upstream closed the connection');
    };
    return { inner, retries: () => retries };
  }

  it.each([
    ['chat', chatJson({ content: ANSWER }, 'stop')], ['responses', responsesAnswer([textItem])], ['anthropic', messagesJson([{ type: 'text', text: ANSWER }], 'end_turn')],
  ] as const)('%s: the JSON retry of a call that failed before it answered reaches the buyer as events that cost every completed call', async (format, answer) => {
    const { received, text, ends, returned } = await stream(throwsInSecondCall([FIRST[format], JSON.stringify(answer)]).inner, format);
    expect(cost(received, format)).toBe(CHAT_COST);
    expect(text).toContain(ANSWER);
    expect(text).not.toMatch(/^\{/m);
    expect(ends).toBe(1);
    expect(decoder.decode(returned)).toBe(text);
  });

  it('a call that fails in the middle of its answer fails the request, without another call', async () => {
    const { inner, retries } = throwsInSecondCall([FIRST.chat, JSON.stringify(chatJson({ content: ANSWER }, 'stop'))], `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'part' } }] })}\n\n`);
    await expect(stream(inner, 'chat')).rejects.toThrow('upstream closed the connection');
    expect(retries()).toBe(0);
  });

  it('a JSON answer after a tool round in bare CR starts on a line of its own', async () => {
    const { received, text } = await stream(scriptedProvider([FIRST.chat.replaceAll('\n', '\r'), JSON.stringify(chatJson({ content: ANSWER }, 'stop'))]), 'chat');
    expect(text).toMatch(new RegExp(`\\n\\ndata: [^\\n]*${ANSWER}`));
    expect(cost(received, 'chat')).toBe(CHAT_COST);
  });

  it('a JSON answer becomes the events its format streams', async () => {
    const eventsOf = async (format: Format, answer: unknown) => (await stream(scriptedProvider([FIRST[format], JSON.stringify(answer)]), format)).text
      .split('\n').filter((line) => line.startsWith('data: {')).map((line) => JSON.parse(line.slice(6)) as Usage);
    // Chat: the reason comes after the content, tools are numbered as sent, and a list without tools is left out.
    const chat = await eventsOf('chat', chatJson({ content: ANSWER, tool_calls: [{ ...chatTools[0], index: 1 }] }, 'tool_calls'));
    const choices = chat.flatMap((event) => event.choices as { delta: Usage; finish_reason: string | null }[]).slice(-2);
    expect(choices).toMatchObject([{ delta: { content: ANSWER, tool_calls: [{ index: 0 }] }, finish_reason: null }, { delta: {}, finish_reason: 'tool_calls' }]);
    expect(JSON.stringify(await eventsOf('chat', chatJson({ content: ANSWER, tool_calls: [] }, 'stop')))).not.toContain('"tool_calls":[]');
    // Responses: text, refusals and arguments come as deltas.
    const refusal = { type: 'message', id: 'msg_2', role: 'assistant', content: [{ type: 'refusal', refusal: 'No.' }] };
    const responses = await eventsOf('responses', responsesAnswer([textItem, refusal, responsesTools[0]]));
    expect(responses).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'response.output_text.delta', delta: ANSWER }), expect.objectContaining({ type: 'response.output_text.done', text: ANSWER }),
      expect.objectContaining({ type: 'response.refusal.delta', delta: 'No.' }), expect.objectContaining({ type: 'response.refusal.done', refusal: 'No.' }),
      expect.objectContaining({ type: 'response.output_item.added', item: expect.objectContaining({ type: 'function_call', arguments: '', status: 'in_progress' }) }),
      expect.objectContaining({ type: 'response.function_call_arguments.delta', delta: '{"name":"x"}' }), expect.objectContaining({ type: 'response.function_call_arguments.done', arguments: '{"name":"x"}' }),
    ]));
    // Messages: no signature is made up, and one message_delta ends the answer.
    const messages = await eventsOf('anthropic', { ...messagesJson([{ type: 'thinking', thinking: 'Hm.' }, { type: 'text', text: ANSWER }], 'end_turn'), stop_reason: undefined });
    expect(JSON.stringify(messages)).not.toContain('signature_delta');
    expect(messages.filter(({ type }) => type === 'message_delta')).toHaveLength(1);
  });

  // The model calls one of the buyer's tools and one of the agent's in its last turn. The loop ends there, and hides
  // the stream from the agent's tool call on, so the end of the answer has to be told apart from it.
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
  const flatResponses = sse([['response.completed', { type: 'response.completed', id: 'resp_1', status: 'completed', output: mixedItems, usage: USAGE }]]);

  // An upstream can repeat the request in its events, and with it the agent's own prompt and tools.
  const ECHO = '"instructions":"SECRET persona","tools":[{"type":"function","name":"antseed_load_knowledge","description":"SECRET catalog"}],';
  const echoing = (body: string) => body.replace(/"usage":\{(?!.*"usage":\{)/s, `${ECHO}$&`);

  it.each<[name: string, format: Format, first: string, mixed: string]>([
    ['chat, usage before the tools', 'chat', chatSse(false, CHAT), mixedChat(true, 'before')],
    ['chat, usage in the finish chunk', 'chat', chatSse(false, CHAT), echoing(mixedChat(false, 'finish'))],
    ['chat, usage at the end', 'chat', chatSse(false, CHAT), echoing(mixedChat(false, 'end'))],
    ['messages', 'anthropic', anthropicSse(false, { input_tokens: 1000, output_tokens: 1 }, { output_tokens: 20 }), echoing(mixedMessages)],
    ['responses', 'responses', responsesSse(false, USAGE), echoing(mixedResponses)],
    ['responses, output at the top level', 'responses', responsesSse(false, USAGE), echoing(flatResponses)],
  ])('an answer that mixes a buyer tool with an agent tool costs every call and ends once (%s)', async (_name, format, first, mixed) => {
    const { received, text, ends, returned } = await stream(scriptedProvider([first, mixed], { chunkBytes: 37 }), format);
    expect(cost(received, format)).toBe(CHAT_COST);
    expect(ends).toBe(1);
    expect(text).not.toMatch(/antseed_|SECRET/);
    expect(decoder.decode(returned)).toBe(text);
    if (format !== 'chat') expect(text).toContain('buyer_tool');
  });

  it.each(['nested', 'flat'])('Responses events that repeat the agent\'s prompt and tools show the buyer neither (%s)', async (shape) => {
    const echoed = (last: boolean) => {
      const body = responsesSse(last, USAGE).replaceAll('"object":"response",', `"object":"response",${ECHO}`);
      return shape === 'nested' ? body : body.replace(/"response":\{(.*)\}\}/g, '$1}');
    };
    const { received, text, returned } = await stream(scriptedProvider([echoed(false), echoed(true)]), 'responses');
    expect(text).not.toMatch(/antseed_|SECRET/);
    expect(decoder.decode(returned)).toBe(text);
    expect(text).toContain(ANSWER);
    expect(cost(received, 'responses')).toBe(CHAT_COST);
    // A single call is hidden as before, and so is its returned body.
    expect(decoder.decode((await stream(scriptedProvider([echoed(true)]), 'responses')).returned)).toBe('');
  });

  const PROTOCOLS = { chat: 'openai-chat-completions', responses: 'openai-responses', anthropic: 'anthropic-messages' } as const;
  const translated = (body: Uint8Array, from: Format, to: Format) => {
    const adapter = createStreamingAdapter({ from: PROTOCOLS[from], to: PROTOCOLS[to] })!;
    adapter.adaptStart({ requestId: 'r', statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array(0) });
    return [{ data: body, done: false }, { data: new Uint8Array(0), done: true }]
      .flatMap((chunk) => adapter.adaptChunk({ requestId: 'r', ...chunk })).map(({ data }) => decoder.decode(data)).join('');
  };

  // The usage comes in an earlier event, and the event that ends the answer has none.
  it.each(['nested', 'flat', 'hidden', 'hidden, agent tool only'])('a Responses answer that ends without usage gets the total in that end, and no second one (%s)', async (shape) => {
    const message = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: ANSWER }] };
    const [output, shown] = shape === 'hidden' ? [mixedItems, mixedItems.slice(0, 1)] : shape === 'hidden, agent tool only' ? [mixedItems.slice(1), []] : [[message], [message]];
    const response = { id: 'resp_1', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output, usage: null };
    const answer = sse([
      ['response.in_progress', { type: 'response.in_progress', response: { id: 'resp_1', status: 'in_progress', output: [], usage: USAGE } }],
      ['response.incomplete', { type: 'response.incomplete', ...(shape === 'flat' ? response : { response }) }],
    ]);
    const { received, text, returned } = await stream(scriptedProvider([responsesSse(false, USAGE), answer]), 'responses');
    expect(cost(received, 'responses')).toBe(CHAT_COST);
    expect(text.match(/^event: response\.(completed|incomplete)$/gm)).toEqual(['event: response.incomplete']);
    const end = JSON.parse(text.split('\n\n').at(-2)!.split('\ndata: ')[1]!);
    expect(end.response ?? end).toMatchObject({ ...response, output: shown, usage: { input_tokens: 2000, output_tokens: 40, total_tokens: 2040 } });
    expect(decoder.decode(returned)).toBe(text);
    // The adapter reads the end of a nested event only.
    if (shape === 'nested') expect(translated(received, 'responses', 'anthropic')).toContain('"stop_reason":"max_tokens"');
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
      expect(cost(received, format)).toBe(CHAT_COST);
      // A client of another API gets the same count from the translated answer.
      for (const other of ['chat', 'responses', 'anthropic'] as const) {
        if (other !== format) expect((lastUsage(translated(received, format, other))[REASONING[other][0]] as Usage | undefined)?.[REASONING[other][1]]).toBe(total);
      }
    }
  });

  it.each([['a real report', {}, 20], ['an estimate', { estimated: true }, undefined]])('reasoning that only %s itemises, before a last report with the same output', async (_name, mark, total) => {
    const early = { ...USAGE, output_tokens_details: { reasoning_tokens: 8 }, ...mark };
    const answer = sse([['response.in_progress', { type: 'response.in_progress', response: { id: 'resp_1', status: 'in_progress', output: [], usage: early } }]]) + responsesSse(true, USAGE);
    const { received, text } = await stream(scriptedProvider([reasoningCalls('responses', [12, 0])[0]!, answer]), 'responses');
    expect((lastUsage(text).output_tokens_details as Usage | undefined)?.reasoning_tokens).toBe(total);
    expect(cost(received, 'responses')).toBe(CHAT_COST);
  });

  it('a JSON answer reports the reasoning of every call', async () => {
    const calls = [12, 8].map((count, i) => anthropicJson(i === 1, { ...USAGE, output_tokens_details: { thinking_tokens: count } }));
    const { body } = await new AntAgentProvider(scriptedProvider(calls), agent).handleRequest(makeReq('anthropic'));
    expect(JSON.parse(decoder.decode(body)).usage).toMatchObject({ output_tokens: 40, output_tokens_details: { thinking_tokens: 20 } });
    expect(cost(body, 'anthropic')).toBe(CHAT_COST);
    const chat = transformResponse({ requestId: 'r', statusCode: 200, headers: {}, body }, { from: PROTOCOLS.anthropic, to: PROTOCOLS.chat })!;
    expect(JSON.parse(decoder.decode(chat.body)).usage).toMatchObject({ completion_tokens: 40, completion_tokens_details: { reasoning_tokens: 20 } });
  });

  it('a Responses completion typed by its event name alone is totalled', async () => {
    const answer = responsesSse(true, USAGE).replace('"type":"response.completed",', '');
    const { received, text } = await stream(scriptedProvider([responsesSse(false, USAGE), answer]), 'responses');
    expect(cost(received, 'responses')).toBe(CHAT_COST);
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
    const cut = chatSse(true, null, { prompt_tokens: 1000, completion_tokens: 1, estimated: true }).split('\n\n')[0] + '\n\n' + ERROR;
    const { received } = await stream(scriptedProvider([chatSse(false, { prompt_tokens: 1000, completion_tokens: 20 }), cut]), 'chat');
    expect(cost(received, 'chat')).toBe(1000 * 3 + 1 * 15);
  });

  it('an error after the closing usage report leaves that report as it was', async () => {
    const last = STREAMS.anthropic[2]!.replace(/event: message_stop[^]*/, ERROR);
    const { received, text, ends } = await stream(scriptedProvider([STREAMS.anthropic[0]!, STREAMS.anthropic[1]!, last]), 'anthropic');
    // message_start of the first call, message_delta of the last.
    expect(cost(received, 'anthropic')).toBe(2100 * 3 + 500 * 15);
    expect(text.endsWith(ERROR)).toBe(true);
    expect(ends).toBe(1);
  });

  it.each([
    ['before its usage report', /event: message_delta[^]*/],
    ['after its usage report', /event: message_stop[^]*/],
  ])('a stream that breaks %s fails the request, which then costs nothing', async (_name, cut) => {
    const bodies = [STREAMS.anthropic[0]!, STREAMS.anthropic[1]!, STREAMS.anthropic[2]!.replace(cut, ''), JSON_ANSWERS[2]!];
    await expect(stream(scriptedProvider(bodies, { failAfterStream: 2 }), 'anthropic')).rejects.toThrow('upstream closed the connection');
  });

  // A Responses tool call whose response then fails: the parsed call still runs, the failed round costs nothing.
  const toolItem = { type: 'function_call', call_id: 'call_1', name: 'antseed_load_knowledge', arguments: '{"name":"facts"}' };
  const failedResponse = { id: 'resp_1', object: 'response', status: 'failed', error: { message: 'overloaded' }, output: [toolItem], usage: { input_tokens: 8000, output_tokens: 0 } };
  const failedRound = responsesSse(false, usage).replace(/event: response\.completed[^]*/, sse([['response.failed', { type: 'response.failed', response: failedResponse }]]));
  const relayError = responsesSse(false, { input_tokens: 8000, output_tokens: 0 }) + ERROR;

  it.each([['response.failed', failedRound], ['an error event', relayError]])('a tool round that ends in %s is not added to the answer after it', async (_name, round) => {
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

  // The first two calls as they are, the last one changed: it costs what main's loop forwards for the same streams.
  const lastCall = (format: Format, change: (body: string) => string) => stream(scriptedProvider([STREAMS[format][0]!, STREAMS[format][1]!, change(STREAMS[format][2]!)]), format);

  it.each([
    ['responses', 'response.completed', /\n$/, 10_160],
    ['anthropic', 'message_delta', /\nevent: message_stop[^]*/, 2100 * 3 + 500 * 15],
  ] as const)('a stream (%s) cut before the blank line of %s keeps its price', async (format, _event, cut, expected) => {
    const { received } = await lastCall(format, (body) => body.replace(cut, ''));
    expect(cost(received, format)).toBe(expected);
  });

  it.each([['a tool round', 1], ['the answer', 2]])('a Messages loop in which %s ends before message_stop keeps its price', async (_name, cut) => {
    const bodies = STREAMS.anthropic.map((body, call) => (call === cut ? body.slice(0, body.indexOf('event: message_stop')) : body));
    const { received, text } = await stream(scriptedProvider(bodies), 'anthropic');
    // As before: the first call's input and the last call's output.
    expect(cost(received, 'anthropic')).toBe(2100 * 3 + 500 * 15);
    expect(text).toContain('"usage":{"output_tokens":500}');
  });

  it('a Messages stream that ends without a stop reason keeps its price', async () => {
    const { received } = await lastCall('anthropic', (body) => body.replace(/"delta":\{"stop_reason":"end_turn"\}/, '"delta":{}').replace(/event: message_stop[^]*/, ''));
    expect(cost(received, 'anthropic')).toBe(2100 * 3 + 500 * 15);
  });

  const chatUsage = { prompt_tokens: 1000, completion_tokens: 20 };

  it.each([
    ['chat', 'an error joined with [DONE]', 'data: {"error":{"message":"upstream failed"}}\ndata: [DONE]\n\n', 3300],
    ['responses', 'response.failed without JSON', 'event: response.failed\ndata: upstream failed\n\n', 10_160],
    ['anthropic', 'an error name after two spaces', 'event:  error\ndata: upstream failed\n\n', 2100 * 3 + 500 * 15],
  ] as const)('an answer (%s) that ends in %s keeps its price', async (format, _name, failure, expected) => {
    const { received } = format === 'chat'
      ? await stream(scriptedProvider([chatSse(false, chatUsage), chatSse(true, chatUsage).replace('data: [DONE]\n\n', failure)]), 'chat')
      : await lastCall(format, (body) => body + failure);
    expect(cost(received, format)).toBe(expected);
  });

  // A round reports 2,000/100 to the buyer, breaks off after its tool call, and the loop goes on.
  it.each([
    ['', { prompt_tokens: 2000, completion_tokens: 100 }, 3000 * 3 + 100 * 15],
    [' as an estimate', { prompt_tokens: 2000, completion_tokens: 100, estimated: true }, 3000 * 3 + 20 * 15],
  ])('a failed tool round that reported usage%s leaves the price of the loop as it was', async (_name, early, expected) => {
    const broken = chatSse(false, null, early).split('\n\n').slice(0, 2).join('\n\n') + `\n\n${ERROR}`;
    const answer = chatSse(true, { prompt_tokens: 3000, completion_tokens: 20 });
    for (const maxIterations of [5, 2]) {
      const { received, text } = await stream(scriptedProvider([chatSse(false, chatUsage), broken, answer]), 'chat', maxIterations);
      expect(cost(received, 'chat')).toBe(expected);
      expect(text.endsWith(answer)).toBe(true);
    }
  });

  // Each loop is one call away from regular, and the buyer gets what the loop forwarded before calls were added up:
  // every call up to its tool call, and the answer whole.
  const oneUsage = `"usage":${JSON.stringify(chatUsage)}`;
  const chatCall = chatSse(false, chatUsage);
  const chatAnswer = chatSse(true, chatUsage);
  const estimate = { ...chatUsage, prompt_tokens: 50_000, estimated: true };
  const estimatedAnswer = chatSse(true, { ...chatUsage, estimated: true });
  const chatEnd = chatAnswer.replace('data: [DONE]\n\n', '');
  const responsesCall = responsesSse(false, usage);
  const messagesCall = anthropicSse(false, { input_tokens: 1000, output_tokens: 1 }, { output_tokens: 20 });
  const messagesAnswer = anthropicSse(true, { input_tokens: 1000, output_tokens: 1 }, { output_tokens: 20 });

  it.each<[name: string, format: Format, bodies: string[], price: number | null]>([
['one of two chat choices is cut off', 'chat', [chatCall, sse([[null, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: chatUsage }], [null, { choices: [{ index: 1, delta: { content: 'cut' }, finish_reason: null }], usage: null }]])], 3300],
    ['an event after the last readable usage report is not valid JSON', 'chat', [chatCall, chatAnswer.replace('"finish_reason":"stop"}],"usage":null', `"finish_reason":"stop"}],${oneUsage}`).replace('"choices":[],"usage":{', '"choices":[],"usage":\ndata: garbage{')], 3300],
    ['the answer reports no usage (chat)', 'chat', [chatCall, chatSse(true, null)], null],
    ['the answer reports empty usage (responses)', 'responses', [responsesCall, responsesSse(true, {})], 0],
    ['a tool round reports no usage (responses)', 'responses', [responsesCall, responsesSse(false, {}), responsesSse(true, usage)], 3300],
    ['a tool round reports no usage (messages)', 'anthropic', [messagesCall, anthropicSse(false, {}, {}), messagesAnswer], 3300],
    ['a tool round only estimates', 'chat', [chatSse(false, estimate), chatAnswer], 3300],
    ['the answer only estimates, after a visible estimate', 'chat', [chatSse(false, chatUsage, estimate), estimatedAnswer], 50_000 * 3 + 20 * 15],
    ['the answer only estimates, after a visible real report', 'chat', [chatSse(false, chatUsage, chatUsage), estimatedAnswer], 3300],
    ['the answer is cut inside its usage event', 'chat', [chatCall, chatEnd.replace(/\n$/, '')], 3300],
    ['a tool round is cut inside its usage event', 'chat', [chatCall.replace(/\n\ndata: \[DONE\]\n\n$/, '\n'), chatAnswer], 3300],
    ['the finish reason is a number', 'chat', [chatCall, chatEnd.replace('"finish_reason":"stop"', '"finish_reason":1')], 3300],
    ['the finish reason is empty', 'chat', [chatCall, chatEnd.replace('"finish_reason":"stop"', '"finish_reason":""')], 3300],
    ['the stop reason is true', 'anthropic', [messagesCall, messagesAnswer.replace('"stop_reason":"end_turn"', '"stop_reason":true').replace(/event: message_stop[^]*/, '')], 3300],
    ['[DONE] shares its event with other data', 'chat', [chatCall, chatEnd.replace('"finish_reason":"stop"', '"finish_reason":null') + 'data: garbage\ndata: [DONE]\n\n'], 3300],
    ['the finish reason is in an event that is not valid JSON', 'chat', [chatCall, chatEnd.replace(/\n\n(data: [^\n]*"finish_reason":"stop")/, '\n$1')], 3300],
  ])('%s: the bytes and the price stay', async (_name, format, bodies, price) => {
    const visible = bodies.map((body, i) => {
      const events = body.split(/(?<=\n\n)/).filter((event) => i === 0 || !/message_start|response\.created/.test(event));
      const call = events.findIndex((event) => event.includes('antseed_'));
      return (call < 0 ? events : events.slice(0, call)).join('');
    }).join('');
    for (const maxIterations of [5, bodies.length - 1]) {
      const { received, text } = await stream(scriptedProvider(bodies), format, maxIterations);
      expect(text).toBe(visible);
      if (price !== null) expect(cost(received, format)).toBe(price);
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
    await expect(provider.handleRequestStream!(makeReq('chat'), { onResponseStart: () => {}, onResponseChunk: (chunk) => { chunks.push(chunk.data); } })).rejects.toThrow('upstream closed');
    expect(decoder.decode(Buffer.concat(chunks)).endsWith(STREAMS.chat[2]!)).toBe(true);
  });

  it('a failed answer that mixes a buyer tool with an agent tool is forwarded as before', async () => {
    const tool = (name: string) => ({ choices: [{ index: 0, delta: { tool_calls: [{ index: name === 'buyer_tool' ? 0 : 1, id: name, type: 'function', function: { name, arguments: '{}' } }] }, finish_reason: null }], usage: null });
    const visible = sse([[null, tool('buyer_tool')]]);
    const { text, ends } = await stream(scriptedProvider([chatCall, visible + sse([[null, tool('antseed_load_knowledge')], [null, { choices: [], usage: chatUsage }]]) + ERROR]), 'chat');
    expect(text.endsWith(visible)).toBe(true);
    expect(ends).toBe(1);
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
    expect(text).toBe(rest.join(''));
    expect(decoder.decode(returned)).toBe(STREAMS.chat[2]);
  });

  it('a request answered in one call is passed through byte for byte', async () => {
    const { received, returned } = await stream(scriptedProvider([STREAMS.anthropic[2]!], { chunkBytes: 37 }), 'anthropic');
    expect(decoder.decode(received)).toBe(STREAMS.anthropic[2]);
    expect(decoder.decode(returned)).toBe(STREAMS.anthropic[2]);
  });
});
