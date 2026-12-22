import { describe, it, expect } from 'vitest';
import type { Provider, SerializedHttpRequest, SerializedHttpResponse } from '@antseed/node';
// The rule buyer and seller price a response with, so these tests fail if the loop's own reading drifts from it.
import { parseResponseUsage } from '../../buyer-core/src/response-usage.js';
import { AntAgentProvider } from './provider.js';
import type { AntAgentDefinition } from './loader.js';

// A request that needs two tool rounds takes three upstream model calls. A stream is
// billed from the events the buyer receives, a JSON answer from the returned body, so
// both must report the usage of all three calls, each counted once.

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
function chatSse(last: boolean, usage: Usage, early: Usage | null = null): string {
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

/** Three calls that together read 6,470 input tokens, 4,000 of them cached, and write 570. */
const CALLS = [
  { fresh: 2100, cached: 0, output: 30 },
  { fresh: 150, cached: 2000, output: 40 },
  { fresh: 220, cached: 2000, output: 500 },
];
const TOTAL = { inputTokens: 6470, freshInputTokens: 2470, cachedInputTokens: 4000, outputTokens: 570 };

const anthropicInput = ({ fresh, cached }: { fresh: number; cached: number }) => ({ input_tokens: fresh - 50, cache_creation_input_tokens: 50, cache_read_input_tokens: cached });
const STREAMS: Record<Format, string[]> = {
  anthropic: CALLS.map((call, i) => anthropicSse(i === 2, { ...anthropicInput(call), output_tokens: 1 }, { output_tokens: call.output })),
  chat: CALLS.map(({ fresh, cached, output }, i) => chatSse(i === 2, { prompt_tokens: fresh + cached, completion_tokens: output, prompt_tokens_details: { cached_tokens: cached } })),
  responses: CALLS.map(({ fresh, cached, output }, i) => responsesSse(i === 2, { input_tokens: fresh + cached, output_tokens: output, input_tokens_details: { cached_tokens: cached } })),
};
const JSON_ANSWERS = CALLS.map((call, i) => anthropicJson(i === 2, { ...anthropicInput(call), output_tokens: call.output }));

/** Answers call N with `bodies[N]`, streamed in chunks of `chunkBytes`. */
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

/** Runs one streamed request: the bytes the buyer receives and the body the provider returns. */
async function stream(provider: Provider, format: Format, maxIterations?: number) {
  const chunks: Uint8Array[] = [];
  const returned = await new AntAgentProvider(provider, agent, { maxIterations }).handleRequestStream!(makeReq(format), {
    onResponseStart: () => {},
    onResponseChunk: (chunk) => { chunks.push(chunk.data); },
  });
  return { received: new Uint8Array(Buffer.concat(chunks)), returned: returned.body };
}

describe('agent loop usage', () => {
  it('buffered loop: the returned body reports every call', async () => {
    const response = await new AntAgentProvider(scriptedProvider(JSON_ANSWERS), agent).handleRequest(makeReq('anthropic'));
    expect(parseResponseUsage(response.body)).toEqual(TOTAL);
  });

  it.each(['anthropic', 'chat', 'responses'] as const)('%s stream: the buyer receives the usage of every call', async (format) => {
    const { received, returned } = await stream(scriptedProvider(STREAMS[format]), format);
    expect(parseResponseUsage(received)).toEqual(TOTAL);
    expect(parseResponseUsage(returned)).toEqual(TOTAL);
    expect(decoder.decode(received)).toContain(ANSWER);
  });

  it.each([['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r']])('a stream with %s line endings, cut anywhere, reports every call and keeps its line endings', async (_name, eol) => {
    const bodies = STREAMS.anthropic.map((body) => body.replaceAll('\n', eol));
    const { received } = await stream(scriptedProvider(bodies, { chunkBytes: 37 }), 'anthropic');
    const text = decoder.decode(received);
    expect(text.replaceAll(eol, '')).not.toMatch(/[\r\n]/);
    expect(parseResponseUsage(encoder.encode(text.replaceAll(eol, '\n')))).toEqual(TOTAL);
    expect(text).toContain(ANSWER);
  });

  it('counts the call after the last allowed tool round', async () => {
    const { received } = await stream(scriptedProvider(STREAMS.anthropic), 'anthropic', 2);
    expect(parseResponseUsage(received)).toEqual(TOTAL);
  });

  it('JSON answers on the streaming path: the returned body reports every call', async () => {
    const { returned } = await stream(scriptedProvider(JSON_ANSWERS), 'anthropic');
    expect(parseResponseUsage(returned)).toEqual(TOTAL);
  });

  it('a call whose stream fails counts once, from the JSON answer that replaces it', async () => {
    const bodies = [JSON_ANSWERS[0]!, JSON_ANSWERS[1]!, anthropicSse(true, { input_tokens: 9000 }, { output_tokens: 9000 }), JSON_ANSWERS[2]!];
    const { returned } = await stream(scriptedProvider(bodies, { failAfterStream: 2 }), 'anthropic');
    expect(parseResponseUsage(returned)).toEqual(TOTAL);
  });

  it('a final report replaces the early estimate of its call', async () => {
    const estimate = { prompt_tokens: 50_000, completion_tokens: 1, estimated: true };
    const usage = { prompt_tokens: 1000, completion_tokens: 20 };
    const { received } = await stream(scriptedProvider([chatSse(false, usage, estimate), chatSse(true, usage, estimate)]), 'chat');
    expect(parseResponseUsage(received)).toMatchObject({ inputTokens: 2000, outputTokens: 40 });
  });

  it.each([
    ['zeros', { input_tokens: 0, cache_read_input_tokens: 0 }],
    ['nulls', { input_tokens: null, cache_read_input_tokens: null }],
    ['a cache split of the same input', { input_tokens: 100, cache_read_input_tokens: 900 }],
  ])('the input of a call is counted once when message_delta repeats it as %s', async (name, repeated) => {
    const bodies = [false, true].map((last) => anthropicSse(last, { input_tokens: 1000, output_tokens: 1 }, { ...repeated, output_tokens: 20 }));
    const { received } = await stream(scriptedProvider(bodies), 'anthropic');
    expect(parseResponseUsage(received)).toMatchObject({ inputTokens: 2000, outputTokens: 40, cachedInputTokens: name.startsWith('a cache') ? 1800 : 0 });
  });

  it('a request answered in one call is passed through byte for byte', async () => {
    const { received, returned } = await stream(scriptedProvider([STREAMS.anthropic[2]!], { chunkBytes: 37 }), 'anthropic');
    expect(decoder.decode(received)).toBe(STREAMS.anthropic[2]);
    expect(decoder.decode(returned)).toBe(STREAMS.anthropic[2]);
  });

  it('a request without an agent hands the provider the caller\'s promise, so a slow buyer holds it back', async () => {
    const pending = Promise.resolve();
    let answered: unknown;
    const inner: Provider = {
      ...scriptedProvider([]),
      handleRequestStream: async (req, callbacks) => {
        answered = callbacks.onResponseChunk({ requestId: req.requestId, data: encoder.encode('x'), done: false });
        return { requestId: req.requestId, statusCode: 200, headers: {}, body: new Uint8Array(0) };
      },
    };
    await new AntAgentProvider(inner, { 'other-model': agent }).handleRequestStream!(makeReq('chat'), { onResponseStart: () => {}, onResponseChunk: () => pending });
    expect(answered).toBe(pending);
  });
});
