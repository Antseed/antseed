import { describe, expect, it, vi } from 'vitest';
import { estimateTokensFromBytesSampled, usageForBilling, type Provider, type SerializedHttpRequest, type SerializedHttpResponse } from '@antseed/node';
import { runAgentLoop, runAgentLoopStream } from './agent-loop.js';
import { AntAgentProvider } from './provider.js';
import { parseSSEResponse } from './sse-parser.js';
import { knowledgeTool, withOutputLimit } from './tools.js';
import { LoopUsage } from './usage.js';

// Buyer and seller price a request from the answer alone, with `usageForBilling`. Every test prices
// what the buyer received and what the loop returned to the seller with it.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

type Json = Record<string, unknown>;
type Format = 'anthropic' | 'openai' | 'openai-responses';
interface Call { fresh: number; written?: number; cached?: number; output: number }

const FORMATS: Format[] = ['anthropic', 'openai', 'openai-responses'];
const PATHS: Record<Format, string> = { anthropic: '/v1/messages', openai: '/v1/chat/completions', 'openai-responses': '/v1/responses' };
const ANSWER = 'Plant the seeds first.';
const KNOWLEDGE = [{ name: 'facts', description: 'Facts', content: 'Seeds first.' }];
const AGENT = { definition: { name: 'advisor', persona: 'You are an advisor.', guardrails: [], knowledge: KNOWLEDGE }, tools: [knowledgeTool(KNOWLEDGE)] };
const ARGUMENTS = '{"name":"facts"}';

/** Two tool rounds and the answer: 2,470 fresh tokens (150 of them written to the cache), 4,000 cached and 570 output. */
const CALLS: Call[] = [
  { fresh: 2_100, written: 100, output: 30 },
  { fresh: 150, written: 50, cached: 2_000, output: 40 },
  { fresh: 220, cached: 2_000, output: 500 },
];
/** At $3 fresh, $1 cached and $15 output per million tokens. */
const price = (...calls: Call[]): number => calls.reduce((sum, { fresh, cached = 0, output }) => sum + fresh * 3 + cached + output * 15, 0);

function request(format: Format, extra: Json = {}): SerializedHttpRequest {
  const messages = [{ role: 'user', content: 'What comes first?' }];
  const body = { model: 'chat-model', ...(format === 'openai-responses' ? { input: messages } : { messages }), ...extra };
  return { requestId: 'req-1', method: 'POST', path: PATHS[format], headers: {}, body: encoder.encode(JSON.stringify(body)) };
}

function usageOf(format: Format, { fresh, written = 0, cached = 0, output }: Call): Json {
  if (format === 'anthropic') return { input_tokens: fresh - written, cache_creation_input_tokens: written, cache_read_input_tokens: cached, output_tokens: output };
  if (format === 'openai') return { prompt_tokens: fresh + cached, completion_tokens: output, prompt_tokens_details: { cached_tokens: cached } };
  return { input_tokens: fresh + cached, output_tokens: output, input_tokens_details: { cached_tokens: cached } };
}

/** One model call as JSON: a call of the agent's tool, or the answer. */
function json(format: Format, call: Call | null, isAnswer: boolean): string {
  const usage = call ? { usage: usageOf(format, call) } : {};
  if (format === 'anthropic') {
    const block = isAnswer ? { type: 'text', text: ANSWER } : { type: 'tool_use', id: 'toolu_1', name: 'antseed_load_knowledge', input: { name: 'facts' } };
    return JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', content: [block], stop_reason: isAnswer ? 'end_turn' : 'tool_use', ...usage });
  }
  if (format === 'openai') {
    const message = isAnswer ? { content: ANSWER } : { content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'antseed_load_knowledge', arguments: ARGUMENTS } }] };
    return JSON.stringify({ id: 'chat_1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: isAnswer ? 'stop' : 'tool_calls' }], ...usage });
  }
  const item = isAnswer
    ? { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: ANSWER }] }
    : { type: 'function_call', call_id: 'call_1', name: 'antseed_load_knowledge', arguments: ARGUMENTS };
  return JSON.stringify({ id: 'resp_1', object: 'response', status: 'completed', output: [item], ...usage });
}

const event = (type: string, data: Json): string => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const chunk = (data: Json): string => `data: ${JSON.stringify({ id: 'chat_1', object: 'chat.completion.chunk', ...data })}\n\n`;

/** The same call as a stream. A Messages stream reports its input at the start, where the buyer already sees it. */
function sse(format: Format, call: Call | null, isAnswer: boolean): string {
  const whole = JSON.parse(json(format, call, isAnswer)) as { content: Json[]; choices: { message: Json; finish_reason: string }[]; output: Json[]; usage?: Json; stop_reason: string };
  if (format === 'anthropic') {
    const delta = isAnswer ? { type: 'text_delta', text: ANSWER } : { type: 'input_json_delta', partial_json: ARGUMENTS };
    return event('message_start', { message: { id: 'msg_1', role: 'assistant', content: [], usage: { ...whole.usage, output_tokens: 1 } } })
      + event('content_block_start', { index: 0, content_block: isAnswer ? { type: 'text', text: '' } : { ...whole.content[0], input: {} } })
      + event('content_block_delta', { index: 0, delta })
      + event('content_block_stop', { index: 0 })
      + event('message_delta', { delta: { stop_reason: whole.stop_reason }, usage: { output_tokens: whole.usage?.output_tokens } })
      + event('message_stop', {});
  }
  if (format === 'openai') {
    const { message, finish_reason } = whole.choices[0]!;
    const toolCalls = message.tool_calls as Json[] | undefined;
    const delta = { ...message, ...(toolCalls ? { tool_calls: toolCalls.map((toolCall, index) => ({ index, ...toolCall })) } : {}) };
    return chunk({ choices: [{ index: 0, delta, finish_reason: null }] })
      + chunk({ choices: [{ index: 0, delta: {}, finish_reason }] })
      + (whole.usage ? chunk({ choices: [], usage: whole.usage }) : '')
      + 'data: [DONE]\n\n';
  }
  return event('response.created', { response: { id: 'resp_1', status: 'in_progress', output: [] } })
    + event('response.output_item.added', { output_index: 0, item: whole.output[0] })
    + event('response.output_item.done', { output_index: 0, item: whole.output[0] })
    + event('response.completed', { response: whole });
}

interface Upstream { body: string; status?: number; throws?: boolean; inStart?: boolean; isReturned?: boolean; isRepeated?: boolean }
const NOT_DELIVERED = '"message":"The answer could not be delivered."';

/** Answers call N with `calls[N]`. A stream comes in one chunk per event, or `inStart`; JSON, and a stream that `isReturned`, only as the returned response, or if it `isRepeated` also with the start and as the last chunk. */
function upstream(calls: (string | Upstream)[]): Provider & { requests: Json[]; headers: Record<string, string>[] } {
  const requests: Json[] = [];
  const seen: Record<string, string>[] = [];
  const next = (req: SerializedHttpRequest): Omit<Upstream, 'body' | 'status'> & { response: SerializedHttpResponse } => {
    const call = calls[requests.length];
    if (call === undefined) throw new Error('more model calls than expected');
    requests.push(JSON.parse(decoder.decode(req.body)) as Json);
    seen.push(req.headers);
    const { body, status = 200, ...how } = typeof call === 'string' ? { body: call } as Upstream : call;
    const headers = { 'content-type': body.startsWith('{') ? 'application/json' : 'text/event-stream' };
    return { response: { requestId: req.requestId, statusCode: status, headers, body: encoder.encode(body) }, ...how };
  };
  return {
    name: 'mock',
    services: ['chat-model'],
    pricing: { defaults: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 } },
    maxConcurrency: 1,
    getCapacity: () => ({ current: 0, max: 1 }),
    requests,
    headers: seen,
    handleRequest: async (req) => next(req).response,
    handleRequestStream: async (req, callbacks) => {
      const { response, throws, inStart, isReturned, isRepeated } = next(req);
      if (throws && response.body.length === 0) throw new Error('connection refused');
      if (isRepeated) {
        callbacks.onResponseStart(response);
        callbacks.onResponseChunk({ requestId: req.requestId, data: response.body, done: true });
        return response;
      }
      if (isReturned || response.headers['content-type'] === 'application/json') return response;
      if (inStart) {
        callbacks.onResponseStart(response);
        callbacks.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
        return { ...response, body: new Uint8Array(0) };
      }
      callbacks.onResponseStart({ ...response, body: new Uint8Array(0) });
      for (const data of decoder.decode(response.body).split(/(?<=\n\n)/)) callbacks.onResponseChunk({ requestId: req.requestId, data: encoder.encode(data), done: false });
      if (throws) throw new Error('connection reset');
      callbacks.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
      return response;
    },
  };
}

function costOf(req: SerializedHttpRequest, response: { statusCode: number; body: Uint8Array }): number {
  if (response.statusCode >= 400) return 0;
  const { usage } = usageForBilling(req.body, response);
  return usage.freshInputTokens * 3 + usage.cachedInputTokens + usage.outputTokens * 15;
}

async function buffered(format: Format, calls: (string | Upstream)[], extra?: Json, agent = AGENT) {
  const req = request(format, extra);
  const inner = upstream(calls);
  const response = await runAgentLoop(inner, req, () => agent);
  return { text: decoder.decode(response.body), cost: costOf(req, response), statusCode: response.statusCode, requests: inner.requests };
}

/** Runs a streamed request. The seller has to bill what the buyer can read from the bytes it got. */
async function streamed(format: Format, calls: (string | Upstream)[], { extra, maxIterations, agent = AGENT }: { extra?: Json; maxIterations?: number; agent?: typeof AGENT } = {}) {
  const req = request(format, extra);
  const inner = upstream(calls);
  const received: Uint8Array[] = [];
  let ends = 0;
  const response = await runAgentLoopStream(inner, req, () => agent, {
    onResponseStart: ({ body }) => { received.push(body); },
    onResponseChunk: ({ data, done }) => { received.push(data); if (done) ends += 1; },
  }, { maxIterations });
  const forwarded = Buffer.concat(received);
  expect(decoder.decode(response.body), 'the seller prices other bytes than the buyer got').toBe(decoder.decode(forwarded));
  expect(ends).toBe(1);
  const cost = costOf(req, response);
  if (response.statusCode < 400) expect(costOf(req, { statusCode: 200, body: forwarded }), 'buyer and seller disagree').toBe(cost);
  return { text: decoder.decode(forwarded), cost, statusCode: response.statusCode, requests: inner.requests };
}

/** Every usage object in an answer, in order. */
const reportsIn = (text: string): Json[] => (text.startsWith('{') ? [text] : [...text.matchAll(/^data: (\{.*)$/gm)].map(([, data]) => data!))
  .map((data) => JSON.parse(data) as Json)
  .map((data) => (data.usage ?? (data.response as Json | undefined)?.usage ?? (data.message as Json | undefined)?.usage) as Json | undefined)
  .filter((usage) => usage !== undefined);

const eventsIn = (text: string): Json[] => [...text.matchAll(/^data: (\{.*)$/gm)].map(([, data]) => JSON.parse(data!) as Json);

const TOTAL: Record<Format, Json> = {
  anthropic: { input_tokens: 2_320, cache_creation_input_tokens: 150, cache_read_input_tokens: 4_000, output_tokens: 570 },
  openai: { prompt_tokens: 6_470, completion_tokens: 570, total_tokens: 7_040, prompt_tokens_details: { cached_tokens: 4_000 } },
  'openai-responses': { input_tokens: 6_470, output_tokens: 570, total_tokens: 7_040, input_tokens_details: { cached_tokens: 4_000 } },
};
const SMALL: Call = { fresh: 1_000, output: 20 };

describe.each(FORMATS)('usage of a tool loop (%s)', (format) => {
  const loop = (write: typeof json): string[] => CALLS.map((call, index) => write(format, call, index === CALLS.length - 1));

  it('an answer in JSON costs every model call', async () => {
    const { text, cost } = await buffered(format, loop(json));
    expect(cost).toBe(price(...CALLS));
    expect(reportsIn(text)).toEqual([TOTAL[format]]);
    expect(text).toContain(ANSWER);
  });

  it.each([['', undefined], [' that used up its tool rounds', 2]])('a streamed answer%s costs every model call', async (_name, maxIterations) => {
    const { text, cost } = await streamed(format, loop(sse), { maxIterations });
    expect(cost).toBe(price(...CALLS));
    expect(reportsIn(text).at(-1)).toEqual(TOTAL[format]);
    expect(text).toContain(ANSWER);
    expect(text).not.toContain('antseed_');
  });

  it('an answer in JSON after the stream could not start costs the tool rounds too', async () => {
    const { text, cost } = await streamed(format, [json(format, SMALL, false), { body: '', throws: true }, json(format, SMALL, true)]);
    expect(cost).toBe(price(SMALL, SMALL));
    expect(text).toContain(ANSWER);
  });

  it('a tool round that reported usage and then failed adds nothing', async () => {
    const [start, toolCall] = [sse(format, { ...SMALL, fresh: 50_000 }, false), sse(format, SMALL, true)];
    const broken = start.split(/(?<=\n\n)/).slice(0, format === 'openai' ? 1 : -1).join('');
    const { text, cost } = await streamed(format, [broken, toolCall]);
    expect(cost).toBe(price(SMALL));
    expect(text).toContain(ANSWER);
  });

  it('a tool round costs nothing when the call after it gets a 429', async () => {
    const { text, cost, statusCode } = await streamed(format, [sse(format, CALLS[0]!, false), { body: event('error', { error: { message: 'slow down' } }), status: 429 }]);
    expect(statusCode).toBe(429);
    expect(cost).toBe(0);
    for (const usage of reportsIn(text)) expect(JSON.stringify(usage)).not.toMatch(/_tokens":[1-9]/);
  });

  it('a tool round costs nothing when the call after it only returns an error, and the stream ends with one', async () => {
    const [round, limited] = [sse(format, CALLS[0]!, false), { body: '{"error":{"message":"account 42 is out of credit"}}', status: 429 }];
    // As the next call, as the last one, and as the retry of a stream that could not start.
    for (const [calls, maxIterations] of [[[round, limited], 5], [[round, limited], 1], [[round, { body: '', throws: true }, limited], 5]] as const) {
      const { text, cost, statusCode } = await streamed(format, [...calls], { maxIterations });
      expect({ statusCode, cost }).toEqual({ statusCode: 429, cost: 0 });
      // The buyer's stream opened with a 200: what it got is free by itself.
      expect(costOf(request(format), { statusCode: 200, body: encoder.encode(text) })).toBe(0);
      expect(text).toContain(NOT_DELIVERED);
      expect(text).toContain('rate_limit_error');
      expect(text).not.toContain('account 42');
    }
  });

  const END = { anthropic: 'event: message_stop', openai: 'data: [DONE]', 'openai-responses': 'event: response.completed' }[format];
  const THROWS = { body: '', throws: true };

  it.each([
    ['JSON', { body: json(format, SMALL, true) }],
    ['a stream', { body: sse(format, SMALL, true), isReturned: true }],
  ])('an answer that is only returned after the stream began, as %s, arrives as its next events and costs every model call', async (_name, last) => {
    const round = sse(format, SMALL, false);
    // As the next call, as the last one, and as the retry of a stream that could not start.
    for (const [calls, maxIterations] of [[[round, last], 5], [[round, last], 1], [[round, THROWS, last], 5]] as const) {
      const { text, cost, statusCode } = await streamed(format, [...calls], { maxIterations });
      expect({ statusCode, cost }).toEqual({ statusCode: 200, cost: price(SMALL, SMALL) });
      for (const line of text.split('\n')) expect(line).toMatch(/^(event: \S+|data: (\[DONE\]|\{.*\}))?$/);
      expect(JSON.stringify(parseSSEResponse(encoder.encode(text), format))).toContain(ANSWER);
      expect(text.match(/^event: (message_start|response\.created)$/gm) ?? []).toHaveLength(format === 'openai' ? 0 : 1);
      expect(text.split(END)).toHaveLength(2);
      expect(text.endsWith('\n\n')).toBe(true);
      expect(text).not.toContain('antseed_');
    }
  });

  it.each(['', '<html>Bad gateway</html>', '{"ok":true}', '{"error":{"message":"account 42"},"choices":[],"content":[],"output":[]}'])('ends the stream with an error that costs nothing if what is returned is no answer: %s', async (body) => {
    for (const calls of [[sse(format, SMALL, false), { body, isReturned: true }], [sse(format, SMALL, false), THROWS, { body }]]) {
      const { text, cost } = await streamed(format, calls);
      expect(cost).toBe(0);
      expect(text).toContain(NOT_DELIVERED);
      expect(text).not.toMatch(/html|"ok"|account 42/);
    }
  });

  it.each([
    ['streamed', (last: string) => streamed(format, [sse(format, SMALL, false), last])],
    ['returned after the stream began', (last: string) => streamed(format, [sse(format, SMALL, false), { body: last, isReturned: true }])],
    ['returned without a stream', (last: string) => buffered(format, [json(format, SMALL, false), last])],
  ])('costs no tool round if the event that ends the answer is not closed (%s)', async (_name, run) => {
    // In chat the finish reason, with the usage in the same event: [DONE] alone says nothing.
    const answer = format === 'openai' ? chunk({ choices: [{ index: 0, delta: { content: ANSWER }, finish_reason: 'stop' }], usage: usageOf(format, SMALL) }) : sse(format, SMALL, true);
    for (const [end, calls] of [['\n\n', [SMALL, SMALL]], ['\n', [SMALL]], ['', [SMALL]]] as const) {
      expect((await run(answer.trimEnd() + end)).cost, JSON.stringify(end)).toBe(price(...calls));
    }
  });

  /** `body` with the types of its events in their names only. */
  const nameOnly = (body: string): string => body.replace(/^data: \{"type":"[^"]+",?/gm, 'data: {');

  // A chat stream has no types and no names.
  if (format !== 'openai') it('counts every call of a stream that only names its events, if the last one is closed', async () => {
    const [round, answer] = [nameOnly(sse(format, SMALL, false)), nameOnly(sse(format, SMALL, true))];
    expect(answer).not.toMatch(/"type":"(message|response|content_block)_?[a-z.]*(stop|completed|delta)"/);
    for (const last of [answer, { body: answer, isReturned: true }]) {
      const { text, cost } = await streamed(format, [round, last]);
      expect(cost).toBe(price(SMALL, SMALL));
      expect(text).toContain(ANSWER);
      expect(reportsIn(text).at(-1)).toMatchObject({ output_tokens: 40 });
    }
    expect((await streamed(format, [round, answer.trimEnd()])).cost).toBe(price(SMALL));
    expect((await streamed(format, [round, json(format, SMALL, true)])).cost).toBe(price(SMALL, SMALL));
  });

  it('a stream that ends its lines with a bare CR reaches the buyer with LF, and costs every model call', async () => {
    const cr = (body: string): string => body.replaceAll('\n', '\r');
    const calls = loop(sse);
    const usesTools = await streamed(format, calls.map(cr));
    expect(usesTools.cost).toBe(price(...CALLS));
    expect(usesTools.text).toBe((await streamed(format, calls)).text);
    // Also an answer that nothing else has to change in, streamed or only returned.
    const single = sse(format, SMALL, true);
    const direct = await streamed(format, [cr(single)]);
    expect(direct.cost).toBe(price(SMALL));
    expect(direct.text).toBe((await streamed(format, [single])).text);
    expect(await buffered(format, [cr(single)])).toMatchObject({ text: single, cost: price(SMALL) });
  });

  it('an answer that comes with the start of its stream costs every model call, and arrives once', async () => {
    for (const calls of [[{ body: sse(format, SMALL, true), inStart: true }], [{ body: sse(format, SMALL, false), inStart: true }, { body: sse(format, SMALL, true), inStart: true }]]) {
      const { text, cost } = await streamed(format, calls);
      expect(cost).toBe(price(...calls.map(() => SMALL)));
      expect(text.split(ANSWER).length).toBe(sse(format, SMALL, true).split(ANSWER).length);
    }
  });

  it('a request answered in one model call costs what it did, with one final report', async () => {
    const whole = json(format, SMALL, true);
    expect((await buffered(format, [whole])).text).toBe(whole);
    const answer = sse(format, SMALL, true);
    const { text, cost } = await streamed(format, [answer]);
    expect(cost).toBe(price(SMALL));
    expect(text.match(/^data:/gm)).toHaveLength(answer.match(/^data:/gm)!.length);
    // Only a Messages stream changes: it reports its input before the loop can know that no tool round follows.
    if (format !== 'anthropic') expect(text).toBe(answer);
  });
});

describe('usage of a tool loop', () => {
  it('counts a chat call without usage by the estimate buyer and seller use', async () => {
    const round = sse('openai', null, false);
    const { text, requests, cost } = await streamed('openai', [round, sse('openai', SMALL, true)]);
    const { usage, estimated } = usageForBilling(encoder.encode(JSON.stringify(requests[0])), { statusCode: 200, body: encoder.encode(round) });
    expect(estimated).toBe(true);
    expect(cost).toBe(price(SMALL, { fresh: usage.freshInputTokens, output: usage.outputTokens }));
    expect(text).toContain(ANSWER);
  });

  it('estimates an answer without usage from the request of its own call, with the knowledge the agent added', async () => {
    const knowledge = [{ ...KNOWLEDGE[0]!, content: 'Seeds go first. '.repeat(1_000) }];
    const agent = { definition: { ...AGENT.definition, knowledge }, tools: [knowledgeTool(knowledge)] };
    for (const [write, run] of [
      [json, (calls: string[]) => buffered('openai', calls, undefined, agent)],
      [sse, (calls: string[]) => streamed('openai', calls, { agent })],
    ] as const) {
      const answer = write('openai', null, true);
      for (const calls of [[write('openai', SMALL, false), answer], [write('openai', SMALL, false), write('openai', SMALL, false), answer]]) {
        const { cost, requests } = await run(calls);
        const { usage } = usageForBilling(encoder.encode(JSON.stringify(requests.at(-1))), { statusCode: 200, body: encoder.encode(answer) });
        expect(usage.inputTokens).toBeGreaterThan(3_000);
        expect(cost).toBe(price(...calls.slice(1).map(() => SMALL), { fresh: usage.inputTokens, output: usage.outputTokens }));
      }
    }
  });

  it('adds a report to a chat answer that has none', async () => {
    const { text, cost } = await streamed('openai', [sse('openai', SMALL, false), sse('openai', null, true)]);
    expect(cost).toBeGreaterThan(price(SMALL));
    expect(reportsIn(text)).toHaveLength(1);
    expect(text.trimEnd().endsWith('data: [DONE]')).toBe(true);
  });

  it('costs its own call only if the rest of the answer is dropped after a call of the buyer\'s tool', async () => {
    const buyerTool = event('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_0', name: 'search', input: {} } }) + event('content_block_stop', { index: 0 });
    const mixed = sse('anthropic', SMALL, false).replaceAll('"index":0', '"index":1').replace('event: content_block_start', `${buyerTool}event: content_block_start`);
    const { text, cost } = await streamed('anthropic', [sse('anthropic', SMALL, false), mixed]);
    expect(cost).toBe(price(SMALL));
    expect(text).toContain('"name":"search"');
  });

  describe('a chat answer that did not arrive whole', () => {
    const choices = (...listed: Json[]): string => chunk({ choices: listed });
    const usage = { prompt_tokens: 100, completion_tokens: 5 };
    const OWN = 100 * 3 + 5 * 15;
    const report = chunk({ choices: [], usage });
    const unfinished = choices({ index: 0, delta: { content: 'One' } }, { index: 1, delta: { content: 'Two' } }) + choices({ index: 0, delta: {}, finish_reason: 'stop' });
    const failed = choices({ index: 0, delta: { content: 'One' } }) + choices({ index: 0, delta: {}, finish_reason: 'error' });
    /** What a tool round shows the buyer before its call. */
    const preamble = choices({ index: 0, delta: { content: 'word '.repeat(60) } });
    const toolRound = preamble + sse('openai', SMALL, false);

    it.each([
      ['a second choice never ends', unfinished + report],
      ['a second choice never ends, with [DONE]', `${unfinished}${report}data: [DONE]\n\n`],
      ['it finishes with an error', `${failed}${report}data: [DONE]\n\n`],
      ['a choice has an error', `${choices({ index: 0, delta: { content: 'One' }, finish_reason: 'stop', error: { message: 'failed' } })}${report}data: [DONE]\n\n`],
      ['only [DONE] ends it', `${choices({ index: 0, delta: { content: 'One' } })}${report}data: [DONE]\n\n`],
    ])('costs its own call only: %s', async (_name, answer) => {
      expect((await streamed('openai', [sse('openai', SMALL, false), answer])).cost).toBe(OWN);
    });

    it.each([
      ['has an unfinished choice', [{ index: 0, message: { content: 'One' }, finish_reason: 'stop' }, { index: 1, message: { content: 'Tw' }, finish_reason: null }]],
      ['finished with an error', [{ index: 0, message: { content: 'One' }, finish_reason: 'error' }]],
    ])('costs its own call only, in JSON: it %s', async (_name, listed) => {
      expect((await buffered('openai', [json('openai', SMALL, false), JSON.stringify({ choices: listed, usage })])).cost).toBe(OWN);
    });

    it.each([
      ['never appears', '', OWN],
      ['ends too', choices({ index: 1, delta: { content: 'Two' } }) + choices({ index: 1, delta: {}, finish_reason: 'length' }), 0],
    ])('costs the tool round before it only if every choice the request asks for ended: the second of two %s', async (_name, second, own) => {
      const extra = { n: 2 };
      const both = (body: string): string => {
        const whole = JSON.parse(body) as { choices: Json[] };
        return JSON.stringify({ ...whole, choices: [...whole.choices, { ...whole.choices[0], index: 1 }] });
      };
      const roundEvents = sse('openai', SMALL, false).split(/(?<=\n\n)/);
      const round = [...roundEvents.slice(0, 2), ...roundEvents.slice(0, 2).map((text) => text.replace('"index":0,"delta"', '"index":1,"delta"')), ...roundEvents.slice(2)].join('');
      const first = choices({ index: 0, delta: { content: 'One' } }) + choices({ index: 0, delta: {}, finish_reason: 'stop' });
      const expected = own || price(SMALL) + OWN;
      expect((await streamed('openai', [round, `${first}${second}${report}data: [DONE]\n\n`], { extra })).cost).toBe(expected);
      const listed = [{ index: 0, message: { content: 'One' }, finish_reason: 'stop' }, ...(second ? [{ index: 1, message: { content: 'Two' }, finish_reason: 'length' }] : [])];
      expect((await buffered('openai', [both(json('openai', SMALL, false)), JSON.stringify({ choices: listed, usage })], extra)).cost).toBe(expected);
    });

    it.each([[[0, 0]], [[0, 2]], [[0, null]]])('costs its own call only, in JSON: its two choices have the indexes %j', async (indexes) => {
      const round = JSON.parse(json('openai', SMALL, false)) as { choices: Json[] };
      const answer = { choices: indexes.map((index) => ({ index, message: { content: 'One' }, finish_reason: 'stop' })), usage };
      const bothRounds = JSON.stringify({ ...round, choices: [0, 1].map((index) => ({ ...round.choices[0], index })) });
      expect((await buffered('openai', [bothRounds, JSON.stringify(answer)], { n: 2 })).cost).toBe(OWN);
    });

    it('counts no tool round that finishes with an error', async () => {
      const round = (body: string): string => body.replace('"finish_reason":"tool_calls"', '"finish_reason":"error"');
      expect((await streamed('openai', [round(sse('openai', SMALL, false)), sse('openai', SMALL, true)])).cost).toBe(price(SMALL));
      expect((await buffered('openai', [round(json('openai', SMALL, false)), json('openai', SMALL, true)])).cost).toBe(price(SMALL));
    });

    it('is estimated without the text of the tool round before it', async () => {
      const cut = choices({ index: 0, delta: { content: 'x' } });
      const { text, cost, requests } = await streamed('openai', [toolRound, cut]);
      expect(text).toContain('word word');
      expect(cost).toBe(costOf({ ...request('openai'), body: encoder.encode(JSON.stringify(requests[1])) }, { statusCode: 200, body: encoder.encode(cut) }));
    });

    const both = (content: Json = {}): string => choices({ index: 0, delta: { ...content, tool_calls: [
      { index: 0, id: 'call_0', type: 'function', function: { name: 'search', arguments: '{}' } },
      { index: 1, id: 'call_1', type: 'function', function: { name: 'antseed_load_knowledge', arguments: ARGUMENTS } },
    ] } }) + choices({ index: 0, delta: {}, finish_reason: 'tool_calls' }) + `${report}data: [DONE]\n\n`;

    it('costs nothing if all of it was dropped with a call of the agent', async () => {
      for (const calls of [[sse('openai', SMALL, false), both()], [toolRound, both()], [choices({ index: 0, delta: { role: 'assistant', content: '' } }) + both()], [toolRound, 'data: [DONE]\n\n']]) {
        const { text, cost } = await streamed('openai', calls);
        expect(cost).toBe(0);
        // The buyer has to know that no answer follows. In chat the text of the tool round would be billed too, because an answer without usage is estimated.
        expect(text).toContain('"error":{"message":"The answer could not be delivered."');
      }
    });

    it('costs its own call only if a part of it arrived before the rest was dropped', async () => {
      const { text, cost } = await streamed('openai', [toolRound, choices({ index: 0, delta: { content: 'One' } }) + both()]);
      expect(cost).toBe(OWN);
      expect(text).toContain('"One"');
    });
  });

  it('costs only its own call if the answer breaks off, with the input that call reported at its start', async () => {
    const answer = sse('anthropic', CALLS[2]!, true);
    const { cost } = await streamed('anthropic', [sse('anthropic', CALLS[0]!, false), answer.slice(0, answer.indexOf('event: message_stop'))]);
    expect(cost).toBe(price(CALLS[2]!));
  });

  it('adds no usage to an error that comes in place of the answer', async () => {
    const error = '{"error":{"message":"overloaded"},"choices":[]}';
    expect((await buffered('openai', [json('openai', SMALL, false), error])).text).toBe(error);
  });

  it('sends a count that comes before the end of its call as zero, also one in a string', async () => {
    const early = chunk({ choices: [{ index: 0, delta: { content: 'Let me look.' } }], usage: { prompt_tokens: '50000', completion_tokens: '1' } });
    const { text, cost } = await streamed('openai', [early + sse('openai', SMALL, false).split(/(?<=\n\n)/)[0], sse('openai', SMALL, true)]);
    expect(reportsIn(text)[0]).toEqual({ prompt_tokens: 0, completion_tokens: 0 });
    expect(cost).toBe(price(SMALL));
  });

  it('adds up the reasoning and keeps what else the answer reports', async () => {
    const withDetails = (body: string, reasoning: number): string => body.replace('"usage":{', `"usage":{"service_tier":"default","completion_tokens_details":{"reasoning_tokens":${reasoning}},`);
    const { text } = await streamed('openai', [withDetails(sse('openai', SMALL, false), 12), withDetails(sse('openai', SMALL, true), 8)]);
    expect(reportsIn(text)).toEqual([{ service_tier: 'default', prompt_tokens: 2_000, completion_tokens: 40, total_tokens: 2_040, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 20 } }]);
  });

  const reporting = (body: string, usage: Json): string => body.replace(/"usage":\{("prompt_tokens"|"input_tokens":\d+,"output_tokens"|"output_tokens")/g, `"usage":{${JSON.stringify(usage).slice(1, -1)},$1`);

  it.each([
    ['openai', 'prompt_tokens_details', 'completion_tokens_details', 'prompt_tokens', 'completion_tokens'],
    ['openai-responses', 'input_tokens_details', 'output_tokens_details', 'input_tokens', 'output_tokens'],
  ] as const)('adds up the details that nobody bills by (%s)', async (format, input, output, inputTokens, outputTokens) => {
    const details = (audio: number, accepted: number, rejected: number): Json => ({ [output]: { reasoning_tokens: 1, audio_tokens: audio, accepted_prediction_tokens: accepted, rejected_prediction_tokens: rejected, note: 'kept' } });
    const withInput = (body: string, audio: number): string => body.replaceAll(`"${input}":{`, `"${input}":{"audio_tokens":${audio},`);
    for (const write of [json, sse]) {
      const calls = [withInput(reporting(write(format, SMALL, false), details(5, 3, 0)), 400), withInput(reporting(write(format, SMALL, true), details(2, 4, 6)), 300)];
      const { text, cost } = write === json ? await buffered(format, calls) : await streamed(format, calls);
      expect(reportsIn(text).at(-1)).toEqual({
        [inputTokens]: 2_000, [outputTokens]: 40, total_tokens: 2_040,
        [input]: { cached_tokens: 0, audio_tokens: 700 },
        [output]: { reasoning_tokens: 2, audio_tokens: 7, accepted_prediction_tokens: 7, rejected_prediction_tokens: 6, note: 'kept' },
      });
      expect(cost).toBe(price(SMALL, SMALL));
    }
  });

  it('keeps those details when it writes the usage of a single call, and no empty ones', async () => {
    const answer = sse('anthropic', SMALL, true);
    const kept = await streamed('anthropic', [reporting(answer, { output_tokens_details: { thinking_tokens: 5, audio_tokens: 3 } })]);
    expect(reportsIn(kept.text).at(-1)).toMatchObject({ output_tokens: 20, output_tokens_details: { thinking_tokens: 5, audio_tokens: 3 } });
    const empty = await streamed('anthropic', [reporting(answer, { output_tokens_details: { thinking_tokens: 0 } })]);
    expect(reportsIn(empty.text).at(-1)).not.toHaveProperty('output_tokens_details');
  });

  it('keeps them if only an earlier call reports them, and never above what the buyer counts', async () => {
    const first = reporting(json('openai', { fresh: 1_000, output: 300 }, false), { completion_tokens_details: { audio_tokens: 300 } });
    const { text } = await buffered('openai', [first, json('openai', { fresh: 1_000, output: 300 }, true)], { max_tokens: 50 });
    const [usage] = reportsIn(text);
    expect(usage!.completion_tokens).toBe(200);
    expect(usage!.completion_tokens_details).toEqual({ audio_tokens: 200 });
  });

  it('adds up cache hits that a chat reports outside its details, where the billing reader sees them too', async () => {
    const hits = (isAnswer: boolean, hit: number): string => reporting(json('openai', { fresh: 1_000 - hit, cached: hit, output: 20 }, isAnswer), { prompt_cache_hit_tokens: hit, prompt_cache_miss_tokens: 1_000 - hit });
    const { text, cost } = await buffered('openai', [hits(false, 100), hits(true, 900)]);
    expect(reportsIn(text)).toMatchObject([{ prompt_tokens: 2_000, prompt_tokens_details: { cached_tokens: 1_000 }, prompt_cache_hit_tokens: 1_000, prompt_cache_miss_tokens: 1_000 }]);
    expect(cost).toBe(price({ fresh: 1_000, cached: 1_000, output: 40 }));
  });

  it('counts a report that is spread over several data lines', async () => {
    const split = (body: string): string => body.replace('"usage":{', '"usage":\ndata: {');
    const { cost } = await streamed('openai', [split(sse('openai', SMALL, false)), split(sse('openai', SMALL, true))]);
    expect(cost).toBe(price(SMALL, SMALL));
  });

  it.each([['LF, CRLF', '\n\r\n'], ['LF, CR', '\n\r'], ['CR, CRLF', '\r\r\n'], ['CRLF, CR', '\r\n\r']])('keeps the events of a returned stream apart when a blank line mixes line ends (%s)', async (_name, blankLine) => {
    const answer = sse('openai', SMALL, true).replace('"finish_reason":"stop"}]}\n\n', `"finish_reason":"stop"}]}${blankLine}`);
    expect(answer).toContain(blankLine);
    const { text, cost } = await buffered('openai', [json('openai', SMALL, false), answer]);
    expect(cost).toBe(price(SMALL, SMALL));
    const events = text.split(/\r?\n\r?\n/).filter(Boolean).map((part) => part.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n'));
    expect(events.at(-1)).toBe('[DONE]');
    expect(events.slice(0, -1).map((data) => (JSON.parse(data) as { choices: Json[] }).choices.length)).toEqual([1, 1, 0]);
  });

  it('sends the text on as it comes, before the answer has ended', async () => {
    const inner = upstream([sse('openai', SMALL, false), sse('openai', SMALL, true)]);
    const call = inner.handleRequestStream!;
    const received: string[] = [];
    let beforeEnd = '';
    inner.handleRequestStream = async (req, callbacks) => {
      const response = await call(req, callbacks);
      beforeEnd = received.join('');
      return response;
    };
    await runAgentLoopStream(inner, request('openai'), () => AGENT, { onResponseStart: () => {}, onResponseChunk: ({ data }) => { received.push(decoder.decode(data)); } });
    expect(beforeEnd).toContain(ANSWER);
    expect(beforeEnd).not.toContain('"usage"');
  });
});

describe.each(FORMATS)('the last call, after which no tool of the agent runs (%s)', (format) => {
  const nameOf = (tool: Json): unknown => (tool.function as Json | undefined)?.name ?? tool.name;
  const search: Json = format === 'openai' ? { type: 'function', function: { name: 'search', parameters: {} } } : { type: 'function', name: 'search', ...(format === 'anthropic' ? { input_schema: {} } : { parameters: {} }) };
  const limit = { [format === 'openai-responses' ? 'max_output_tokens' : 'max_tokens']: 100 };
  const full: Call = { fresh: 10, output: 100 };
  /** Three full tool rounds leave room for an answer only. The model calls the agent's tool as long as it may. */
  const run = async (isStream: boolean, extra: Json) => {
    const write = isStream ? sse : json;
    const inner = upstream([write(format, full, false), write(format, full, false), write(format, full, false), write(format, full, true)]);
    const mayCall = ({ tools, tool_choice }: Json): boolean => (tool_choice as Json | undefined)?.type !== 'none' && ((tools ?? []) as Json[]).some((tool) => String(nameOf(tool)).startsWith('antseed_'));
    const req = request(format, { ...limit, ...extra });
    const response = isStream
      ? await runAgentLoopStream(inner, req, () => AGENT, { onResponseStart: () => {}, onResponseChunk: () => {} })
      : await runAgentLoop(inner, req, () => AGENT);
    expect(decoder.decode(response.body)).toContain(ANSWER);
    expect(costOf(req, response)).toBe(price(full, full, full, full));
    expect(inner.requests.map(mayCall)).toEqual([true, true, true, false]);
    return inner.requests.at(-1)!;
  };

  it.each([['streamed', true], ['JSON', false]])('offers the tools of the buyer only, with the results so far (%s)', async (_name, isStream) => {
    const auto = format === 'anthropic' ? { type: 'auto' } : 'auto';
    const last = await run(isStream, { tools: [search], tool_choice: auto });
    expect(last.tools).toEqual([search]);
    expect(last.tool_choice).toEqual(auto);
    expect(JSON.stringify(last.messages ?? last.input).split('Seeds first.')).toHaveLength(4);
  });

  it.each([['streamed', true], ['JSON', false]])('lets the model call nothing if the buyer has no tools (%s)', async (_name, isStream) => {
    const last = await run(isStream, format === 'anthropic' ? {} : { tool_choice: 'auto', parallel_tool_calls: true });
    // The Messages API can refuse the tool calls of earlier rounds in a request that defines no tools.
    if (format === 'anthropic') expect(last).toMatchObject({ tools: [{ name: 'antseed_load_knowledge' }], tool_choice: { type: 'none' } });
    else for (const field of ['tools', 'tool_choice', 'parallel_tool_calls']) expect(last).not.toHaveProperty(field);
  });
});

describe('a last call that calls a tool of the agent although it may not', () => {
  const full: Call = { fresh: 10, output: 100 };
  const extra = { max_tokens: 100 };

  it.each([['streamed', sse], ['JSON', json]])('hides the call, and costs nothing if there is nothing else (%s)', async (_name, write) => {
    const calls = [1, 2, 3, 4].map(() => write('anthropic', full, false));
    const { text, cost, requests } = write === json ? await buffered('anthropic', calls, extra) : await streamed('anthropic', calls, { extra });
    expect(requests).toHaveLength(4);
    expect(requests[3]).toMatchObject({ tool_choice: { type: 'none' } });
    expect(text).not.toMatch(/antseed_|tool_use/);
    expect(cost).toBe(0);
    for (const usage of reportsIn(text)) expect(JSON.stringify(usage)).not.toMatch(/_tokens":[1-9]/);
  });

  it.each([['streamed', sse], ['JSON', json]])('costs its own call only if it has text for the buyer too (%s)', async (_name, write) => {
    const round = write('anthropic', full, false);
    const last = write === json
      ? round.replace('"content":[', `"content":[${JSON.stringify({ type: 'text', text: ANSWER })},`)
      : round.replace('event: content_block_start', `${event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: ANSWER } })}event: content_block_start`);
    const calls = [round, round, round, last];
    const { text, cost } = write === json ? await buffered('anthropic', calls, extra) : await streamed('anthropic', calls, { extra });
    expect(text).toContain(ANSWER);
    expect(text).not.toContain('antseed_');
    expect(cost).toBe(price(full));
  });
});

describe.each(FORMATS)('a call of the agent\'s tool that nobody runs (%s)', (format) => {
  const inJson = json(format, SMALL, false);
  const inStream = sse(format, SMALL, false);
  /** `inJson` with a text of the answer before the call. */
  const withText = ((): string => {
    const [call, text] = [inJson, json(format, null, true)].map((body) => JSON.parse(body) as { content: Json[]; output: Json[]; choices: { message: Json }[] });
    if (format === 'openai') call!.choices[0]!.message.content = ANSWER;
    else for (const key of ['content', 'output'] as const) if (call![key]) call![key].unshift(text![key][0]!);
    return JSON.stringify(call);
  })();

  it.each([
    ['without a space after data:', (body: string) => body.replaceAll('data: ', 'data:')],
    ['with spaces around the colon', (body: string) => body.replaceAll('"name":"antseed_', '"name" : "antseed_')],
    ['over two data lines', (body: string) => body.replaceAll('"name":"antseed_', '"name":\ndata: "antseed_')],
  ])('is hidden and free in the last stream however the event is written: %s', async (_name, write) => {
    const last = write(inStream);
    expect(last).not.toBe(inStream);
    const { text, cost } = await streamed(format, [inStream, last], { maxIterations: 1 });
    expect(text).not.toMatch(/antseed_|facts/);
    expect(cost).toBe(0);
  });

  it('ends the last stream with an error if it is all of the answer', async () => {
    for (const last of [inStream, { body: inStream, isReturned: true }]) {
      const { text, cost, statusCode } = await streamed(format, [inStream, last], { maxIterations: 1 });
      expect({ statusCode, cost }).toEqual({ statusCode: 200, cost: 0 });
      expect(text.split(NOT_DELIVERED)).toHaveLength(2);
      expect(text).not.toMatch(/antseed_|event: (message_stop|response\.completed)|\[DONE\]/);
      if (format !== 'openai') expect(text).toMatch(/event: (message_start|response\.created)\n[^]*event: error\n/);
    }
  });

  it.each([['nothing else', inJson, 0], ['a text', withText, price(SMALL)]])('costs no earlier round in the retry of a stream that could not start, next to %s', async (_name, retry, expected) => {
    for (const rounds of [[], [inJson], ...(retry === inJson ? [[inStream]] : [])]) {
      const { text, cost, statusCode, requests } = await streamed(format, [...rounds, { body: '', throws: true }, retry]);
      expect(text).not.toContain('antseed_');
      expect(text.includes(ANSWER)).toBe(retry === withText);
      expect(text.includes(NOT_DELIVERED)).toBe(retry === inJson);
      expect({ statusCode, cost }).toEqual({ statusCode: retry === inJson ? 502 : 200, cost: expected });
      // No tool of the agent runs after the retry, so it may not call one.
      if (format === 'anthropic') expect(requests.at(-1)).toMatchObject({ stream: false, tool_choice: { type: 'none' } });
      else expect(requests.at(-1)).not.toHaveProperty('tools');
    }
  });

  it.each([['nothing else', inJson, 0], ['a text', withText, price(SMALL)]])('costs no earlier round in JSON that a streaming provider only returns, next to %s', async (_name, last, expected) => {
    const req = request(format);
    const response = await runAgentLoopStream(upstream([inJson, last]), req, () => AGENT, { onResponseStart: () => {}, onResponseChunk: () => {} }, { maxIterations: 1 });
    expect(decoder.decode(response.body)).not.toContain('antseed_');
    expect(costOf(req, response)).toBe(expected);
    expect(response.statusCode).toBe(last === inJson ? 502 : 200);
  });

  it('is an error that costs nothing if it is all of an answer in JSON', async () => {
    const limit = { [format === 'openai-responses' ? 'max_output_tokens' : 'max_tokens']: SMALL.output };
    const { text, cost, statusCode, requests } = await buffered(format, [inJson, inJson, inJson, inJson], limit);
    expect(requests).toHaveLength(4);
    expect({ statusCode, cost }).toEqual({ statusCode: 502, cost: 0 });
    const error = { message: 'The answer could not be delivered.', type: format === 'anthropic' ? 'api_error' : 'server_error' };
    expect(JSON.parse(text)).toEqual(format === 'anthropic' ? { type: 'error', error } : { error });
  });
});

describe('a call of the agent\'s tool that nobody runs, in chat', () => {
  const extra = { n: 2, max_tokens: 100 };
  const usage = { prompt_tokens: 10, completion_tokens: 100 };
  const OWN = price({ fresh: 10, output: 100 });
  const toolCall = { index: 0, id: 'call_1', type: 'function', function: { name: 'antseed_load_knowledge', arguments: ARGUMENTS } };
  const call = { tool_calls: [toolCall] };

  it('is hidden in the second choice, and the text in the first costs its own call only', async () => {
    const write = (first: Json, second: Json): string[] => {
      const reason = (part: Json): string => (part.tool_calls ? 'tool_calls' : 'stop');
      return [
        JSON.stringify({ choices: [first, second].map((message, index) => ({ index, message, finish_reason: reason(message) })), usage }),
        [first, second].map((delta, index) => chunk({ choices: [{ index, delta, finish_reason: reason(delta) }] })).join('') + chunk({ choices: [], usage }) + 'data: [DONE]\n\n',
      ];
    };
    const [round, last] = [write(call, call), write({ content: ANSWER }, call)];
    for (const { text, cost } of [
      await buffered('openai', [round[0]!, round[0]!, round[0]!, last[0]!], extra),
      await streamed('openai', [round[1]!, last[1]!], { extra, maxIterations: 1 }),
    ]) {
      expect(text).toContain(ANSWER);
      expect(text).not.toContain('antseed_');
      expect(cost).toBe(OWN);
    }
  });

  it('costs no model call if its arguments are no JSON', async () => {
    const round = json('openai', { fresh: 10, output: 100 }, false);
    const broken = round.replace(JSON.stringify(ARGUMENTS), '"{"');
    expect(broken).not.toBe(round);
    const { text, cost, statusCode } = await buffered('openai', [round, round, round, broken], { max_tokens: 100 });
    expect(text).not.toContain('antseed_');
    expect({ statusCode, cost }).toEqual({ statusCode: 502, cost: 0 });
  });

  /** What the buyer reads in a stream, for each choice. */
  const read = (text: string): { content: string; finish: unknown[] }[] => {
    const read: { content: string; finish: unknown[] }[] = [];
    for (const [, data] of text.matchAll(/^data: (\{.*)$/gm)) {
      for (const { index, delta, finish_reason } of (JSON.parse(data!) as { choices: { index: number; delta: { content?: string }; finish_reason?: string }[] }).choices) {
        const choice = (read[index] ??= { content: '', finish: [] });
        choice.content += delta.content ?? '';
        if (finish_reason) choice.finish.push(finish_reason);
      }
    }
    return read;
  };
  const say = (index: number, content: string, finish_reason: string | null = null): Json => ({ index, delta: { content }, finish_reason });
  const load = (index: number): Json => ({ index, delta: call, finish_reason: null });
  const end = (index: number, finish_reason: string): Json => ({ index, delta: {}, finish_reason });
  const answer = (...chunks: Json[][]): string => chunks.map((choices) => chunk({ choices })).join('') + chunk({ choices: [], usage }) + 'data: [DONE]\n\n';

  it.each([
    ['in the event of its text', [[say(0, 'Plant '), load(1)], [say(0, 'the seeds ')], [say(0, 'first.'), end(1, 'tool_calls')], [end(0, 'stop')]]],
    ['in an event of its own', [[say(0, 'Plant ')], [load(1)], [say(0, 'the seeds ')], [end(1, 'tool_calls')], [say(0, 'first.')], [end(0, 'stop')]]],
  ])('keeps the whole first choice when the second calls it %s', async (_name, chunks) => {
    const { text, cost, requests } = await streamed('openai', [answer(...chunks)], { extra });
    expect(requests).toHaveLength(1);
    expect(text).not.toContain('antseed_');
    expect(read(text)).toEqual([{ content: ANSWER, finish: ['stop'] }, { content: '', finish: ['stop'] }]);
    expect(text.endsWith('data: [DONE]\n\n')).toBe(true);
    expect(cost).toBe(OWN);
    // After a tool round, which the answer with a missing choice does not pay for.
    const round = answer([load(0)], [load(1)], [end(0, 'tool_calls'), end(1, 'tool_calls')]);
    expect(await streamed('openai', [round, answer(...chunks)], { extra })).toMatchObject({ cost: OWN, text });
  });

  it('takes a request for more choices than there can be', async () => {
    const { text, cost } = await streamed('openai', [answer([say(0, ANSWER)], [load(1)], [end(0, 'stop')])], { extra: { n: 1e15, max_tokens: 100 } });
    expect(text).toContain(ANSWER);
    expect(text).not.toContain('antseed_');
    expect(cost).toBe(OWN);
  });

  it('keeps the whole second choice when the first calls it in the last call, but not in a tool round', async () => {
    const chunks = [[load(0), say(1, 'Plant ')], [say(1, 'the seeds first.')], [end(0, 'tool_calls')], [end(1, 'stop')]];
    const round = answer(...chunks);
    const last = await streamed('openai', [round, round], { extra, maxIterations: 1 });
    expect(last.text).not.toContain('antseed_');
    expect(read(last.text)).toEqual([{ content: '', finish: ['stop'] }, { content: ANSWER, finish: ['stop'] }]);
    expect(last.cost).toBe(OWN);
    // The loop runs the tool, and the next call answers both choices.
    const both = await streamed('openai', [round, answer([say(0, 'One', 'stop'), say(1, 'Two', 'stop')])], { extra });
    expect(read(both.text)).toEqual([{ content: 'One', finish: ['stop'] }, { content: 'Two', finish: ['stop'] }]);
    expect(both.cost).toBe(2 * OWN);
  });
});

describe('a Responses stream that only names its events', () => {
  const answer = (name: string): string => `${sse('openai-responses', null, true).split(/(?<=\n\n)/).slice(0, -1).join('')}event: ${name}\ndata: ${JSON.stringify({ response: { id: 'resp_1', output: [], usage: usageOf('openai-responses', SMALL) } })}\n\n`;

  it.each([
    ['response.completed', [SMALL, SMALL]], ['response.incomplete', [SMALL, SMALL]],
    ['response.failed', [SMALL]], ['response.cancelled', [SMALL]],
  ])('costs the round before it only if it did not fail: %s', async (name, calls) => {
    const { text, cost } = await streamed('openai-responses', [sse('openai-responses', SMALL, false), answer(name)]);
    expect(cost).toBe(price(...calls));
    expect(text).toContain(`event: ${name}\n`);
  });

  it.each([['response.failed'], ['response.cancelled']])('failed, also if a typed end follows: %s', async (name) => {
    const both = answer(name) + sse('openai-responses', SMALL, true).split(/(?<=\n\n)/).at(-1)!;
    expect((await streamed('openai-responses', [sse('openai-responses', SMALL, false), both])).cost).toBe(price(SMALL));
  });
});

describe('the cache writes of a Messages answer, by how long the cache keeps them', () => {
  const split = (short: number, long: number): Json => ({ ephemeral_5m_input_tokens: short, ephemeral_1h_input_tokens: long });
  const write = (body: string, short: number, long: number): string => body.replace('"cache_creation_input_tokens":', `"cache_creation":${JSON.stringify(split(short, long))},"cache_creation_input_tokens":`);
  const call: Call = { fresh: 1_000, written: 100, output: 20 };

  it('stay in the last report of an answer in one call, and are zero in the first', async () => {
    const { text, cost } = await streamed('anthropic', [write(sse('anthropic', call, true), 70, 30)]);
    const [first, last] = reportsIn(text);
    expect(first).toMatchObject({ cache_creation_input_tokens: 0, cache_creation: split(0, 0) });
    expect(last).toMatchObject({ cache_creation_input_tokens: 100, cache_creation: split(70, 30) });
    expect(cost).toBe(price(call));
  });

  it('are added up over the calls', async () => {
    const calls = (form: typeof sse): string[] => [write(form('anthropic', call, false), 70, 30), write(form('anthropic', call, false), 0, 100), write(form('anthropic', call, true), 100, 0)];
    for (const { text, cost } of [await streamed('anthropic', calls(sse)), await buffered('anthropic', calls(json)), await streamed('anthropic', [...calls(sse).slice(0, 2), calls(json)[2]!])]) {
      expect(reportsIn(text).at(-1)).toMatchObject({ cache_creation_input_tokens: 300, cache_creation: split(170, 130) });
      expect(cost).toBe(price(call, call, call));
    }
  });

  it('are left out if they say more than the whole', async () => {
    const { text } = await streamed('anthropic', [write(sse('anthropic', call, true), 100, 100)]);
    expect(reportsIn(text).at(-1)).toMatchObject({ cache_creation_input_tokens: 100 });
    expect(reportsIn(text).at(-1)).not.toHaveProperty('cache_creation');
  });
});

describe('an answer in JSON that is only returned after the stream began', () => {
  it('goes on with the blocks of a Messages stream, and closes one that broke off', async () => {
    const say = (index: number, text: string): string => event('content_block_start', { index, content_block: { type: 'text', text: '' } }) + event('content_block_delta', { index, delta: { type: 'text_delta', text } });
    const start = event('message_start', { message: { id: 'msg_1', role: 'assistant', content: [], usage: usageOf('anthropic', SMALL) } });
    const round = start + say(0, 'Let me look.') + event('content_block_stop', { index: 0 })
      + sse('anthropic', SMALL, false).replaceAll('"index":0', '"index":1').split(/(?<=\n\n)/).slice(1).join('');
    const content = [
      { type: 'thinking', thinking: 'Seeds.', signature: 'c2ln' },
      { type: 'text', text: ANSWER, citations: [{ type: 'char_location', cited_text: 'Seeds first.' }] },
      { type: 'tool_use', id: 'toolu_2', name: 'search', input: { query: 'seeds' } },
    ];
    const last = JSON.stringify({ id: 'msg_2', type: 'message', role: 'assistant', content, stop_reason: 'tool_use', usage: usageOf('anthropic', SMALL) });
    const expected = (first: number): Json[] => [
      { type: 'content_block_start', index: first, content_block: { type: 'thinking', thinking: '', signature: '' } },
      { type: 'content_block_delta', index: first, delta: { type: 'thinking_delta', thinking: 'Seeds.' } },
      { type: 'content_block_delta', index: first, delta: { type: 'signature_delta', signature: 'c2ln' } },
      { type: 'content_block_stop', index: first },
      { type: 'content_block_start', index: first + 1, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: first + 1, delta: { type: 'text_delta', text: ANSWER } },
      { type: 'content_block_delta', index: first + 1, delta: { type: 'citations_delta', citation: content[1]!.citations![0] } },
      { type: 'content_block_stop', index: first + 1 },
      { type: 'content_block_start', index: first + 2, content_block: { ...content[2], input: {} } },
      { type: 'content_block_delta', index: first + 2, delta: { type: 'input_json_delta', partial_json: '{"query":"seeds"}' } },
      { type: 'content_block_stop', index: first + 2 },
    ];
    const whole = await streamed('anthropic', [round, last]);
    expect(eventsIn(whole.text).slice(4, -2)).toEqual(expected(1));
    expect(eventsIn(whole.text).slice(-2)).toMatchObject([{ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { input_tokens: 2_000, output_tokens: 40 } }, { type: 'message_stop' }]);
    const broken = await streamed('anthropic', [{ body: start + say(0, 'Let me'), throws: true }, last]);
    expect(eventsIn(broken.text).slice(3, -2)).toEqual([{ type: 'content_block_stop', index: 0 }, ...expected(1)]);
    expect(broken.cost).toBe(price(SMALL));
  });

  it('keeps every choice of a chat apart, and a refusal apart from a text', async () => {
    const search = { id: 'call_2', type: 'function', function: { name: 'search', arguments: '{}' } };
    const last = JSON.stringify({ id: 'chat_2', object: 'chat.completion', model: 'chat-model', choices: [
      { index: 0, message: { role: 'assistant', content: null, refusal: 'No.' }, finish_reason: 'stop' },
      { index: 1, message: { role: 'assistant', content: ANSWER, tool_calls: [search] }, finish_reason: 'tool_calls' },
    ], usage: usageOf('openai', SMALL) });
    const { text } = await streamed('openai', [sse('openai', SMALL, false), last], { extra: { n: 2 } });
    const base = { id: 'chat_2', object: 'chat.completion.chunk', model: 'chat-model' };
    expect(eventsIn(text)).toMatchObject([
      { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: null, refusal: 'No.' }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { ...base, choices: [{ index: 1, delta: { role: 'assistant', content: ANSWER, tool_calls: [{ index: 0, ...search }] }, finish_reason: null }] },
      { ...base, choices: [{ index: 1, delta: {}, finish_reason: 'tool_calls' }] },
      { ...base, choices: [], usage: { completion_tokens: 20 } },
    ]);
  });

  /** Every item has to be in the last event as the buyer got it, at the same index, in an answer with the id it opened with. */
  const expectSameItems = (text: string): unknown[] => {
    const events = eventsIn(text);
    const { id, output } = events.at(-1)!.response as { id: unknown; output: unknown[] };
    const done = events.filter(({ type }) => type === 'response.output_item.done');
    expect(done.map(({ output_index }) => output_index)).toEqual(output.map((_item, index) => index));
    expect(done.map(({ item }) => item)).toEqual(output);
    expect(id).toBe((events.find(({ type }) => type === 'response.created')!.response as Json).id);
    return output;
  };

  it('goes on with the items of a Responses stream', async () => {
    const message = (id: string, part: Json): Json => ({ id, type: 'message', role: 'assistant', status: 'completed', content: [part] });
    const before = message('msg_1', { type: 'output_text', text: 'Let me look.' });
    const [start, ...rest] = sse('openai-responses', SMALL, false).split(/(?<=\n\n)/);
    const round = start! + event('response.output_item.added', { output_index: 0, item: before }) + event('response.output_item.done', { output_index: 0, item: before }) + rest.join('').replaceAll('"output_index":0', '"output_index":1');
    const refusal = message('msg_2', { type: 'refusal', refusal: 'No.' });
    const search = { id: 'fc_1', type: 'function_call', call_id: 'call_2', name: 'search', arguments: '{}', status: 'completed' };
    const reasoning = { id: 'rs_1', type: 'reasoning', summary: [] };
    const last = JSON.stringify({ id: 'resp_2', object: 'response', status: 'incomplete', output: [reasoning, refusal, search], usage: usageOf('openai-responses', SMALL) });
    const { text, cost } = await streamed('openai-responses', [round, last]);
    expect(eventsIn(text).slice(3)).toMatchObject([
      { type: 'response.output_item.added', output_index: 1, item: reasoning },
      { type: 'response.output_item.done', output_index: 1, item: reasoning },
      { type: 'response.output_item.added', output_index: 2, item: { id: 'msg_2', status: 'in_progress', content: [] } },
      { type: 'response.content_part.added', item_id: 'msg_2', output_index: 2, content_index: 0, part: { type: 'refusal', refusal: '' } },
      { type: 'response.refusal.delta', item_id: 'msg_2', output_index: 2, content_index: 0, delta: 'No.' },
      { type: 'response.refusal.done', item_id: 'msg_2', output_index: 2, content_index: 0, refusal: 'No.' },
      { type: 'response.content_part.done', item_id: 'msg_2', output_index: 2, content_index: 0, part: { type: 'refusal', refusal: 'No.' } },
      { type: 'response.output_item.done', output_index: 2, item: refusal },
      { type: 'response.output_item.added', output_index: 3, item: { id: 'fc_1', status: 'in_progress', arguments: '' } },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 3, delta: '{}' },
      { type: 'response.function_call_arguments.done', item_id: 'fc_1', output_index: 3, arguments: '{}' },
      { type: 'response.output_item.done', output_index: 3, item: search },
      { type: 'response.incomplete', response: { id: 'resp_1', output: [before, reasoning, refusal, search], usage: { output_tokens: 40 } } },
    ]);
    expectSameItems(text);
    expect(cost).toBe(price(SMALL, SMALL));
  });

  it('closes the items of a Responses stream that broke off, with what came of them', async () => {
    const item = { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] };
    const call = { id: 'fc_1', type: 'function_call', call_id: 'call_2', name: 'search', arguments: '', status: 'in_progress' };
    const broken = event('response.created', { response: { id: 'resp_1', status: 'in_progress', output: [] } })
      + event('response.output_item.added', { output_index: 0, item })
      + event('response.content_part.added', { output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } })
      + event('response.output_text.delta', { output_index: 0, content_index: 0, delta: 'Let ' }) + event('response.output_text.delta', { output_index: 0, content_index: 0, delta: 'me' })
      + event('response.output_item.added', { output_index: 1, item: call })
      + event('response.function_call_arguments.delta', { output_index: 1, delta: '{"query"' });
    const { text, cost } = await streamed('openai-responses', [{ body: broken, throws: true }, json('openai-responses', SMALL, true).replace('resp_1', 'resp_2')]);
    const items = expectSameItems(text);
    expect(items).toHaveLength(3);
    expect(items.slice(0, 2)).toEqual([{ ...item, status: 'incomplete', content: [{ type: 'output_text', text: 'Let me' }] }, { ...call, status: 'incomplete', arguments: '{"query"' }]);
    expect(JSON.stringify(items[2])).toContain(ANSWER);
    expect(cost).toBe(price(SMALL));
  });
});

describe('what the buyer counts for one request', () => {
  it.each(FORMATS)('starts no tool round that the output limit has no room for (%s)', async (format) => {
    // Four times the limit of 100 is paid for: three full rounds leave room for the answer only.
    const extra = { [format === 'openai-responses' ? 'max_output_tokens' : 'max_tokens']: 100 };
    const full: Call = { fresh: 10, output: 100 };
    for (const write of [json, sse]) {
      const calls = [1, 2, 3, 4].map((call) => write(format, full, call === 4));
      const { text, cost } = write === json ? await buffered(format, calls, extra) : await streamed(format, calls, { extra });
      expect(cost).toBe(price(full, full, full, full));
      expect(text).toContain(ANSWER);
    }
  });

  it.each([['numbers', 9_000_000, 9_000], ['strings', '9000000', '9000']])('bounds a report over several lines that shares its event with [DONE] (%s)', async (_name, prompt_tokens, completion_tokens) => {
    const extra = { max_tokens: 100 };
    const report = JSON.stringify({ prompt_tokens, completion_tokens });
    const answer = `${chunk({ choices: [{ index: 0, delta: { content: ANSWER }, finish_reason: 'stop' }] })}data: {"choices":[],"usage":\ndata: ${report}}\ndata: [DONE]\n\n`;
    const { text } = await streamed('openai', [sse('openai', SMALL, false), answer], { extra });
    // The same answer as events that are only returned, not streamed.
    const inner = upstream([json('openai', SMALL, false), answer]);
    const returned = decoder.decode((await runAgentLoop(inner, request('openai', extra), () => AGENT)).body);
    for (const body of [text, returned]) {
      const { usage } = usageForBilling(request('openai', extra).body, { statusCode: 200, body: encoder.encode(body) });
      expect(usage.outputTokens).toBe(400);
      expect(usage.inputTokens).toBeLessThan(2_100_000);
      expect(body).not.toContain('9000');
      expect(body.endsWith('}}\ndata: [DONE]\n\n')).toBe(true);
    }
  });

  it('sends a count over several lines next to [DONE] as zero if the round fails after it', async () => {
    const early = `data: {"choices":[],"usage":\ndata: {"prompt_tokens":"9000","completion_tokens":"90"}}\ndata: [DONE]\n\n`;
    const { text, cost } = await streamed('openai', [early + sse('openai', null, false).split(/(?<=\n\n)/)[0], sse('openai', SMALL, true)]);
    expect(cost).toBe(price(SMALL));
    expect(text).not.toContain('"9000"');
  });

  it('reports no more output than four times the limit, and no more input than the buyer accepts', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const calls = [sse('openai', { fresh: 9_000_000, output: 150 }, false), sse('openai', { fresh: 10, output: 900 }, true)];
      const inner = upstream(calls);
      const call = inner.handleRequestStream!;
      inner.handleRequestStream = (req, callbacks) => { vi.advanceTimersByTime(60_000); return call(req, callbacks); };
      const req = request('openai', { max_tokens: 100 });
      const { body } = await runAgentLoopStream(inner, req, () => AGENT, { onResponseStart: () => {}, onResponseChunk: () => {} });
      expect(usageForBilling(req.body, { statusCode: 200, body }).usage).toMatchObject({ inputTokens: 2_000_000 + req.body.length, outputTokens: 400 });
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * Runs a streamed request that the buyer cancels: `before` it starts, in model call `during` (after its events, or
 * `atText` once the first of the answer came), or while the agent's `tool` runs. `hasLeft` is false for a buyer who stays.
 * `arrived` is what the buyer counts for the bytes it had got by then.
 */
async function cancelled(format: Format, calls: (string | Upstream)[], { before, during, atText, inTool, hasLeft = true, extra, maxIterations }: { before?: boolean; during?: number; atText?: boolean; inTool?: boolean; hasLeft?: boolean; extra?: Json; maxIterations?: number }) {
  const buyer = new AbortController();
  const received: Uint8Array[] = [];
  let arrived = 0;
  const cancel = (): void => {
    if (!hasLeft || buyer.signal.aborted) return;
    arrived = estimateTokensFromBytesSampled(Buffer.concat(received));
    buyer.abort();
  };
  const req = request(format, extra);
  const inner = upstream(calls);
  const signals: unknown[] = [];
  const provider: Provider = {
    ...inner,
    handleRequestStream: async (callReq, callbacks) => {
      signals.push(callbacks.signal);
      try {
        return await inner.handleRequestStream!(callReq, callbacks);
      } finally {
        if (inner.requests.length === during) cancel();
      }
    },
    handleRequest: async (callReq) => {
      const response = await inner.handleRequest(callReq);
      if (inner.requests.length === during) cancel();
      return response;
    },
  };
  let toolRuns = 0;
  const tool = { ...knowledgeTool(KNOWLEDGE), execute: async () => {
    toolRuns += 1;
    if (inTool) cancel();
    return 'Seeds first.';
  } };
  if (before) cancel();
  const response = await runAgentLoopStream(provider, req, () => ({ ...AGENT, tools: [tool] }), {
    signal: buyer.signal,
    onResponseStart: () => {},
    onResponseChunk: ({ data }) => {
      received.push(data);
      if (atText && inner.requests.length === during && decoder.decode(data).includes(ANSWER)) cancel();
    },
  }, { maxIterations });
  if (received.length > 0) expect(decoder.decode(response.body), 'the seller prices other bytes than the buyer got').toBe(decoder.decode(Buffer.concat(received)));
  return { response, text: decoder.decode(response.body), cost: costOf(req, response), prompt: estimateTokensFromBytesSampled(req.body), arrived, calls: inner.requests.length, toolRuns, signals, signal: buyer.signal };
}

describe.each(FORMATS)('a streamed request that the buyer cancels (%s)', (format) => {
  const [round, answer] = [sse(format, SMALL, false), sse(format, SMALL, true)];
  const limit = format === 'openai-responses' ? 'max_output_tokens' : 'max_tokens';

  it('gives every model call the signal, and costs them all if the buyer stays', async () => {
    const { signals, signal, cost } = await cancelled(format, [round, round, answer], { hasLeft: false, during: 2, maxIterations: 2 });
    expect(signals).toEqual([signal, signal, signal]);
    expect(cost).toBe(price(SMALL, SMALL, SMALL));
  });

  it.each([
    ['before the first model call', { before: true }, 0, 0],
    ['before the only model call', { before: true, maxIterations: 0 }, 0, 0],
    ['in the first tool round', { during: 1 }, 1, 0],
    ['in the second tool round', { during: 2 }, 2, 1],
    ['while the tool runs', { inTool: true }, 1, 1],
    ['while the tool of the last round runs', { inTool: true, maxIterations: 1 }, 1, 1],
  ])('makes no further model call and costs nothing: %s', async (_name, when, calls, toolRuns) => {
    const result = await cancelled(format, [round, round, answer], when);
    expect(result).toMatchObject({ calls, toolRuns, cost: 0 });
    expect(result.text).not.toContain(NOT_DELIVERED);
    expect(result.response.statusCode).toBe(499);
  });

  it.each([
    ['the stream of a tool round', [{ body: '', throws: true }], { during: 1 }, 1],
    ['the stream after a tool round', [round, { body: '', throws: true }], { during: 2 }, 2],
    ['the stream of the last call', [round, { body: '', throws: true }], { during: 2, maxIterations: 1 }, 2],
  ])('does not repeat a call that failed: %s', async (_name, streams, when, calls) => {
    const result = await cancelled(format, [...streams, json(format, SMALL, true)], when);
    expect(result).toMatchObject({ calls, cost: 0 });
    expect(result.text).not.toContain(NOT_DELIVERED);
  });

  it.each([
    ['the only call', [], 1, undefined], ['the call after two tool rounds', [round, round], 3, undefined], ['the last call it may make', [round, round], 3, 2],
  ])('costs its prompt once and the output of every call, up to its output limit or what arrived: %s', async (_name, rounds, during, maxIterations) => {
    const long = { fresh: 9_000, cached: 50, output: 500 };
    const wrote = 500 + rounds.length * SMALL.output;
    for (const max of [100, 5_000]) {
      const { cost, prompt, arrived, text, calls } = await cancelled(format, [...rounds, sse(format, long, true)], { during, maxIterations, extra: { [limit]: max } });
      expect(prompt).toBeLessThan(50);
      expect(cost).toBe(price({ fresh: 0, cached: prompt, output: Math.min(wrote, Math.max(max, arrived)) }));
      expect(text).toContain(ANSWER);
      expect(calls).toBe(during);
    }
    // Without a limit it is what arrived, whatever the call wrote after that.
    const { cost, prompt, arrived } = await cancelled(format, [...rounds, sse(format, { ...long, cached: 0, output: 5_000 }, true)], { during, maxIterations });
    expect(arrived).toBeLessThan(5_000);
    expect(cost).toBe(price({ fresh: prompt, output: arrived }));
  });

  it('gets nothing more of the answer after the cancel, and no charge for it', async () => {
    const more = sse(format, { fresh: 9_000, output: 5_000 }, true).replace(ANSWER, 'Then water them.').split(/(?<=\n\n)/);
    const opening = format === 'openai' ? 0 : format === 'anthropic' ? 2 : 1;
    const [first] = sse(format, null, true).split(/(?<=\n\n)/).slice(opening);
    const body = [...more.slice(0, opening), first, ': keep-alive\n\n', ...more.slice(opening)].join('');
    const { cost, prompt, arrived, text } = await cancelled(format, [body], { during: 1, atText: true });
    expect(text).toContain(ANSWER);
    expect(text).not.toContain('keep-alive');
    expect(text.replace(/event: response\.completed[^]*/, '')).not.toContain('Then water them.');
    expect(arrived).toBeGreaterThan(0);
    expect(cost).toBe(price({ fresh: prompt, output: arrived }));
  });

  it.each([
    ['in JSON, after a tool round', [round, json(format, { fresh: 9_000, output: 500 }, true)], 2],
    ['as a whole stream, after a tool round', [round, { body: sse(format, { fresh: 9_000, output: 500 }, true), isReturned: true }], 2],
    ['in JSON, before any stream started', [json(format, { fresh: 9_000, output: 500 }, true)], 1],
    ['in JSON, by the retry of a stream that could not start', [{ body: '', throws: true }, json(format, { fresh: 9_000, output: 500 }, true)], 2],
  ])('costs nothing and gets no answer if that is only returned after the cancel: %s', async (_name, calls, during) => {
    const result = await cancelled(format, calls, { during, extra: { [limit]: 100 } });
    expect(result).toMatchObject({ cost: 0, response: { statusCode: 499 } });
    expect(result.text).not.toContain(ANSWER);
  });

  it('is no failure of the upstream if its last call only calls a tool of the agent or returns an error', async () => {
    for (const [last, statusCode] of [[round, 200], [json(format, SMALL, false), 499], [{ body: '{"error":{"message":"busy"}}', status: 503 }, 499]] as const) {
      const result = await cancelled(format, [round, last], { during: 2, maxIterations: 1 });
      expect(result).toMatchObject({ calls: 2, toolRuns: 1, cost: 0, response: { statusCode } });
      expect(result.text).not.toMatch(/"?error"?/);
    }
  });
});

describe('what a cancelled request reports', () => {
  it('keeps cache writes a part of the fresh input and reasoning a part of the output', async () => {
    const call = { fresh: 9_000, written: 8_000, output: 500 };
    const body = sse('anthropic', call, true)
      .replace('"cache_creation_input_tokens":', '"cache_creation":{"ephemeral_5m_input_tokens":8000,"ephemeral_1h_input_tokens":0},"cache_creation_input_tokens":')
      .replace('"usage":{"output_tokens":500', '"usage":{"output_tokens_details":{"thinking_tokens":400},"output_tokens":500');
    const { text, prompt, arrived } = await cancelled('anthropic', [body], { during: 1, extra: { max_tokens: 100 } });
    const output = Math.max(100, arrived);
    expect(output).toBeLessThan(400);
    expect(reportsIn(text).at(-1)).toEqual({ input_tokens: 0, cache_creation_input_tokens: prompt, cache_read_input_tokens: 0, output_tokens: output, output_tokens_details: { thinking_tokens: output } });
  });

  it('is nothing if the call goes on to call a tool, whatever came before that', async () => {
    const before = chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: 'Let me look.' } }] });
    const { text, cost, calls, response } = await cancelled('openai', [before + sse('openai', { fresh: 9_000, output: 500 }, false)], { during: 1, extra: { max_tokens: 100 } });
    expect(text).toBe(before);
    expect({ calls, cost, status: response.statusCode }).toEqual({ calls: 1, cost: 0, status: 499 });
  });

  it('is nothing if only the role of the answer came before the tool ran', async () => {
    const role = chunk({ choices: [{ index: 0, delta: { role: 'assistant' } }] });
    const { text, cost, toolRuns, response } = await cancelled('openai', [role + sse('openai', null, false)], { inTool: true });
    expect(text).toBe(role);
    expect({ toolRuns, cost, status: response.statusCode }).toEqual({ toolRuns: 1, cost: 0, status: 499 });
  });
});

describe.each(FORMATS)('what the buyer has locked for a request (%s)', (format) => {
  const limit = format === 'openai-responses' ? 'max_output_tokens' : 'max_tokens';
  // At the limit of 1,000 tokens an answer is $0.015 at the service's price, its prompt far less than a tenth of that.
  const round: Call = { fresh: 10, output: 1_000 };
  const ask = (usdc: string | undefined, extra: Json = { [limit]: 1_000 }): SerializedHttpRequest => ({
    ...request(format, extra), headers: { 'x-antseed-service': 'chat-model', 'x-request': 'kept', ...(usdc === undefined ? {} : { 'x-antseed-reserve-budget-usdc': usdc }) },
  });

  it.each([
    ['not for a tool round and an answer', '29000', 0],
    ['for one round and an answer', '35000', 1],
    ['for two rounds and an answer', '55000', 2],
    ['for more than the output limit allows', '1000000', 3],
    ['without a limit', undefined, 3],
  ])('bounds the tool rounds: enough %s', async (_name, usdc, rounds) => {
    for (const write of [json, sse]) {
      const inner = upstream([...Array<string>(rounds).fill(write(format, round, false)), write(format, round, true)]);
      // The price of the service counts, not that of the others.
      inner.pricing.services = { 'chat-model': inner.pricing.defaults };
      inner.pricing.defaults = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
      const req = ask(usdc);
      const response = write === json
        ? await runAgentLoop(inner, req, () => AGENT)
        : await runAgentLoopStream(inner, req, () => AGENT, { onResponseStart: () => {}, onResponseChunk: () => {} });
      expect(inner.requests).toHaveLength(rounds + 1);
      expect(decoder.decode(response.body)).toContain(ANSWER);
      const cost = costOf(req, response);
      expect(cost).toBe(price(...Array<Call>(rounds + 1).fill(round)));
      if (usdc !== undefined) expect(cost).toBeLessThanOrEqual(Number(usdc));
      // The model is not offered a tool that nobody would run, and the upstream is not told the amount.
      const last = inner.requests.at(-1)!;
      // Without a tool round the prompt has the persona, but doesn't speak of tools.
      expect(JSON.stringify(last)).toContain('You are an advisor.');
      expect(JSON.stringify(last).includes('You have internal tools prefixed with `antseed_`')).toBe(rounds > 0);
      if (format === 'anthropic' && rounds > 0) expect(last.tool_choice).toEqual({ type: 'none' });
      else expect(last.tools).toBeUndefined();
      for (const headers of inner.headers) expect(headers).toEqual({ 'x-antseed-service': 'chat-model', 'x-request': 'kept' });
    }
  });

  it.each([
    [3, 15, 32_000], [3, 15, 64_000], [5, 25, 32_000], [15, 75, undefined], [15, 75, 8_000],
  ])('allows a tool round on a first reserve of $1, at $%d and $%d per million tokens and a limit of %s', async (inputUsdPerMillion, outputUsdPerMillion, tokens) => {
    for (const write of [json, sse]) {
      const inner = upstream([write(format, round, false), write(format, round, true)]);
      inner.pricing.defaults = { inputUsdPerMillion, outputUsdPerMillion };
      const req = ask('1000000', tokens === undefined ? {} : { [limit]: tokens });
      const response = write === json
        ? await runAgentLoop(inner, req, () => AGENT)
        : await runAgentLoopStream(inner, req, () => AGENT, { onResponseStart: () => {}, onResponseChunk: () => {} });
      expect(inner.requests).toHaveLength(2);
      expect(JSON.stringify(inner.requests[0]!.tools)).toContain('antseed_load_knowledge');
      expect(JSON.stringify(inner.requests[0])).toContain('You have internal tools prefixed with `antseed_`');
      expect(decoder.decode(response.body)).toContain(ANSWER);
    }
  });

  /** The output limit of a request, for all of its answers. */
  const limitOf = (body: Json): number => Number(body.max_completion_tokens ?? body[limit]) * Number(body.n ?? 1);
  /** An upstream whose every call writes as much as it may, or `most`: a tool call while it is offered one, else the answer. */
  const greedy = (write: typeof json, most = 100_000, inputOf = (estimate: number, _call: number) => estimate) => {
    const requests: Json[] = [];
    const calls: Call[] = [];
    const inner = upstream([]);
    const next = (req: SerializedHttpRequest): Provider => {
      const body = JSON.parse(decoder.decode(req.body)) as Json;
      requests.push(body);
      const mayCall = body.tools !== undefined && (body.tool_choice as Json | undefined)?.type !== 'none';
      // The limit and how the answer is sent are no part of the prompt.
      const { [limit]: _limit, max_completion_tokens: _chatLimit, stream: _stream, ...prompt } = body;
      const call = { fresh: inputOf(estimateTokensFromBytesSampled(encoder.encode(JSON.stringify(prompt))), calls.length), output: Math.min(most, limitOf(body) || most) };
      calls.push(call);
      return upstream([write(format, call, !mayCall)]);
    };
    return { ...inner, requests, calls, handleRequest: async (req: SerializedHttpRequest) => next(req).handleRequest(req), handleRequestStream: (async (req, callbacks) => next(req).handleRequestStream!(req, callbacks)) as NonNullable<Provider['handleRequestStream']> };
  };
  const run = (inner: Provider, req: SerializedHttpRequest, write: typeof json, agent = AGENT) => (write === json
    ? runAgentLoop(inner, req, () => agent)
    : runAgentLoopStream(inner, req, () => agent, { onResponseStart: () => {}, onResponseChunk: () => {} }));

  it.each([['a limit of 7,000', { [limit]: 7_000 }, 7_000], ['a limit of 32,000', { [limit]: 32_000 }, 32_000], ['no limit', {}, Infinity]])('pays for calls that write all they may: %s', async (_name, extra, asked) => {
    for (const write of [json, sse]) {
      const inner = greedy(write);
      const req = ask('200000', extra);
      const response = await run(inner, req, write);
      expect(inner.requests.length).toBeGreaterThan(1);
      for (const body of inner.requests) expect(limitOf(body)).toBeLessThanOrEqual(asked);
      expect(decoder.decode(response.body)).toContain(ANSWER);
      expect(costOf(req, response)).toBeGreaterThan(150_000);
      expect(costOf(req, response)).toBeLessThanOrEqual(200_000);
    }
  });

  it.each([['a little', (estimate: number) => Math.floor(estimate * 1.08), false], ['far', (estimate: number, call: number) => estimate + 4_000 * call, true]])('never costs more than that if the upstream counts %s more input than estimated', async (_name, inputOf, isCut) => {
    const question = { role: 'user', content: 'What comes first? '.repeat(1_500) };
    for (const write of [json, sse]) {
      const inner = greedy(write, 100_000, inputOf);
      const req = ask('300000', { ...(format === 'openai-responses' ? { input: [question] } : { messages: [question] }) });
      const response = await run(inner, req, write);
      expect(inner.calls.length).toBeGreaterThan(1);
      expect(decoder.decode(response.body)).toContain(ANSWER);
      const cost = costOf(req, response);
      expect(cost).toBeLessThanOrEqual(300_000);
      expect(cost).toBeGreaterThan(290_000);
      // The margin covers a little more. Of far more, which no round before showed, the seller bears what the buyer has not locked, on the input.
      expect(price(...inner.calls) > cost).toBe(isCut);
      expect(usageForBilling(req.body, response).usage.outputTokens).toBe(inner.calls.reduce((sum, { output }) => sum + output, 0));
    }
  });

  it('never costs more than that in a single call that could have been a tool round, but what it did in one that could not', async () => {
    const answer: Call = { fresh: 25_000, output: 1_000 };
    for (const write of [json, sse]) {
      for (const [usdc, cost] of [['60000', 60_000], ['10000', price(answer)], ['0', price(answer)]] as const) {
        const req = ask(usdc);
        const response = await run(upstream([write(format, answer, true)]), req, write);
        expect(costOf(req, response)).toBe(cost);
      }
    }
  });

  it('starts no answer that nothing is left for, after a round that wrote more than it may', async () => {
    for (const write of [json, sse]) {
      const inner = upstream([write(format, { fresh: 10, output: 14_000 }, false)]);
      const response = await run(inner, ask('200000', { [limit]: 7_000 }), write);
      expect(inner.requests).toHaveLength(1);
      expect(response.statusCode).toBe(502);
    }
  });

  it('leaves the limit as it is for a request answered in one call, with no tools of the agent', async () => {
    for (const write of [json, sse]) {
      for (const [usdc, agent] of [['1000', AGENT], ['1000', { ...AGENT, tools: [] }], ['200000', { ...AGENT, tools: [] }]] as const) {
        const inner = upstream([write(format, round, true)]);
        await run(inner, ask(usdc, { [limit]: 32_000 }), write, { ...agent, tools: [...agent.tools] });
        expect(inner.requests[0]![limit]).toBe(32_000);
      }
    }
  });

  it('leaves out the results of a tool that it does not cover', async () => {
    const tool = { ...knowledgeTool(KNOWLEDGE), execute: async () => 'Seeds first. '.repeat(10_000) };
    const inner = upstream([json(format, round, false), json(format, round, true)]);
    const req = ask('40000');
    const response = await runAgentLoop(inner, req, () => ({ ...AGENT, tools: [tool] }));
    expect(JSON.stringify(inner.requests[1])).not.toContain('Seeds first. Seeds first.');
    expect(JSON.stringify(inner.requests[1])).toContain('too large');
    expect(decoder.decode(response.body)).toContain(ANSWER);
  });

  it('is not passed on if no agent answers', async () => {
    const inner = upstream([json(format, round, true), json(format, round, true)]);
    await runAgentLoop(inner, ask('1000000'), () => undefined);
    await runAgentLoopStream(inner, ask('1000000'), () => undefined, { onResponseStart: () => {}, onResponseChunk: () => {} });
    for (const headers of inner.headers) expect(headers).not.toHaveProperty('x-antseed-reserve-budget-usdc');
  });
});

describe('an output limit that what the buyer has locked pays for', () => {
  it('goes into the field the chat request uses, and is shared by its choices', () => {
    expect(withOutputLimit({ max_completion_tokens: 9_000 }, 'openai', 500)).toEqual({ max_completion_tokens: 500 });
    expect(withOutputLimit({ max_tokens: 100, max_completion_tokens: 9_000 }, 'openai', 500)).toEqual({ max_tokens: 100, max_completion_tokens: 500 });
    expect(withOutputLimit({}, 'openai', 500)).toEqual({ max_completion_tokens: 500 });
    expect(withOutputLimit({}, 'openai', 500, 'max_tokens')).toEqual({ max_tokens: 500 });
    expect(withOutputLimit({ max_completion_tokens: 9_000 }, 'openai', 500, 'max_tokens')).toEqual({ max_completion_tokens: 500 });
    expect(withOutputLimit({ max_tokens: null }, 'openai', 500)).toStrictEqual({ max_completion_tokens: 500 });
    expect(withOutputLimit({ max_completion_tokens: null }, 'openai', 500, 'max_tokens')).toStrictEqual({ max_tokens: 500 });
    for (const [format, field] of [['anthropic', 'max_tokens'], ['openai-responses', 'max_output_tokens']] as const) expect(withOutputLimit({}, format, 500)).toEqual({ [field]: 500 });
    const usage = new LoopUsage('openai', encoder.encode('{"n":4}'), { n: 4 }, { usdc: 200_000n, pricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 15 } });
    expect(usage.limited({ n: 4 }, true)).toEqual({ n: 4, max_completion_tokens: Math.floor((200_000 / 15 - 1_024) / 4) });
  });

  it.each([
    ['max_completion_tokens', 'max_tokens', undefined],
    ['max_tokens', 'max_completion_tokens', { chatOutputLimitField: 'max_tokens' as const }],
  ])('goes into %s for a chat without one, whose upstream refuses %s', async (field, refused, options) => {
    for (const write of [json, sse]) {
      const answers = upstream([write('openai', SMALL, false), write('openai', SMALL, true)]);
      const refusal = (req: SerializedHttpRequest): SerializedHttpResponse | undefined => (refused in (JSON.parse(decoder.decode(req.body)) as Json)
        ? { requestId: req.requestId, statusCode: 400, headers: { 'content-type': 'application/json' }, body: encoder.encode('{"error":{"message":"Unsupported parameter"}}') }
        : undefined);
      const inner: Provider = {
        ...answers,
        handleRequest: async (req) => refusal(req) ?? answers.handleRequest(req),
        handleRequestStream: async (req, callbacks) => refusal(req) ?? answers.handleRequestStream!(req, callbacks),
      };
      const req = { ...request('openai'), headers: { 'x-antseed-reserve-budget-usdc': '200000' } };
      const response = write === json
        ? await runAgentLoop(inner, req, () => AGENT, options)
        : await runAgentLoopStream(inner, req, () => AGENT, { onResponseStart: () => {}, onResponseChunk: () => {} }, options);
      expect(response.statusCode).toBe(200);
      expect(decoder.decode(response.body)).toContain(ANSWER);
      expect(answers.requests).toHaveLength(2);
      for (const body of answers.requests) expect(body[field]).toBeGreaterThan(1_000);
      expect(costOf(req, response)).toBe(price(SMALL, SMALL));
    }
  });

  /** Refuses a request with (one of) `refused` in it, or that `refused` says so of, in JSON or as a stream that opens with the error, else gives `calls`, one per call. */
  const strict = (refused: string | string[] | ((body: Json) => boolean), calls: string[], { isStreamed = false, status = 400, error = `Unsupported parameter: ${refused}` as string | ((body: Json) => string) } = {}) => {
    const answers = upstream(calls);
    const attempts: Json[] = [];
    const refusal = (req: SerializedHttpRequest): SerializedHttpResponse | undefined => {
      const body = JSON.parse(decoder.decode(req.body)) as Json;
      attempts.push(body);
      if (!(typeof refused === 'function' ? refused(body) : [refused].flat().some((field) => field in body))) return undefined;
      return { requestId: req.requestId, statusCode: status, headers: { 'content-type': isStreamed ? 'text/plain' : 'application/json' }, body: encoder.encode(JSON.stringify({ error: { message: typeof error === 'string' ? error : error(body) } })) };
    };
    const inner: Provider = {
      ...answers,
      handleRequest: async (req) => refusal(req) ?? answers.handleRequest(req),
      handleRequestStream: async (req, callbacks) => {
        const response = refusal(req);
        if (!response) return answers.handleRequestStream!(req, callbacks);
        callbacks.onResponseStart({ ...response, body: new Uint8Array(0) });
        callbacks.onResponseChunk({ requestId: req.requestId, data: response.body, done: true });
        return response;
      },
    };
    return { inner, attempts };
  };
  const paid = (extra: Json = {}, format: Format = 'openai'): SerializedHttpRequest => ({ ...request(format, extra), headers: { 'x-antseed-reserve-budget-usdc': '200000' } });
  /** Sends `req` as a seller's agent does, and gives the answer with what the buyer got of a stream. */
  const ask = async (provider: AntAgentProvider, req: SerializedHttpRequest, isStream: boolean) => {
    const starts: number[] = [];
    const received: Uint8Array[] = [];
    const response = isStream
      ? await provider.handleRequestStream!(req, { onResponseStart: ({ statusCode }) => { starts.push(statusCode); }, onResponseChunk: ({ data }) => { received.push(data); } })
      : await provider.handleRequest(req);
    return { response, starts, received: Buffer.concat(received).toString() };
  };
  const limitFields = (bodies: Json[]): string[] => bodies.map((body) => Object.keys(body).filter((key) => key.startsWith('max_')).join());

  it.each([['in JSON', false, false], ['as a stream', true, false], ['as a stream that opens with the error', true, true]])('moves to max_tokens for an upstream that refuses the other field, and stays there: %s', async (_name, isStream, isStreamed) => {
    const write = isStream ? sse : json;
    for (const status of [400, 422]) {
      const { inner, attempts } = strict('max_completion_tokens', [write('openai', SMALL, false), write('openai', SMALL, true), write('openai', SMALL, true)], { isStreamed, status });
      const provider = new AntAgentProvider(inner, AGENT.definition);
      const first = await ask(provider, paid(), isStream);
      expect(first.response.statusCode).toBe(200);
      expect(costOf(paid(), first.response)).toBe(price(SMALL, SMALL));
      if (isStream) {
        // Nothing of the refused call reached the buyer.
        expect(first.starts).toEqual([200]);
        expect(first.received).toContain(ANSWER);
        expect(first.received).not.toContain('Unsupported');
      }
      expect(limitFields(attempts)).toEqual(['max_completion_tokens', 'max_tokens', 'max_tokens']);
      expect(attempts[1]!.max_tokens).toBe(attempts[0]!.max_completion_tokens);
      expect((await ask(provider, paid(), isStream)).response.statusCode).toBe(200);
      expect(limitFields(attempts.slice(3))).toEqual(['max_tokens']);
    }
  });

  it.each([
    ['a field that the buyer set', { max_completion_tokens: 30_000 }, {}, undefined, 1],
    ['an error that is no refusal', {}, { status: 500 }, undefined, 1],
  ])('does not move for %s', async (_name, extra, refusal, options, calls) => {
    for (const isStream of [false, true]) {
      const { inner, attempts } = strict('max_completion_tokens', [], refusal);
      const { response } = await ask(new AntAgentProvider(inner, AGENT.definition, options), paid(extra), isStream);
      expect(response.statusCode).toBe((refusal as { status?: number }).status ?? 400);
      expect(attempts).toHaveLength(calls);
      expect(limitFields(attempts)).toEqual(['max_completion_tokens']);
    }
  });

  it('gives the first error, once, if the upstream takes neither field', async () => {
    for (const isStream of [false, true]) {
      const { inner, attempts } = strict('model', [], { isStreamed: true, error: 'max_completion_tokens is too large' });
      const provider = new AntAgentProvider(inner, AGENT.definition);
      const { response, starts, received } = await ask(provider, paid(), isStream);
      expect(response.statusCode).toBe(400);
      if (isStream) expect({ starts, errors: received.match(/too large/g) }).toEqual({ starts: [400], errors: ['too large'] });
      await ask(provider, paid(), isStream);
      expect(limitFields(attempts)).toEqual(['max_completion_tokens', 'max_tokens', '', 'max_completion_tokens', 'max_tokens', '']);
    }
  });

  it('makes one more call for an error about something else, and gives the first one if that is refused too', async () => {
    for (const format of ['openai', 'openai-responses'] as const) {
      const field = format === 'openai' ? 'max_completion_tokens' : 'max_output_tokens';
      for (const isStream of [false, true]) {
        const { inner, attempts } = strict('model', [], { isStreamed: true, error: (body) => (field in body ? 'The prompt is not valid' : 'Still not valid') });
        const provider = new AntAgentProvider(inner, AGENT.definition);
        const { response, starts, received } = await ask(provider, paid({}, format), isStream);
        expect(response.statusCode).toBe(400);
        expect(decoder.decode(response.body)).toContain('The prompt is not valid');
        if (isStream) expect({ starts, errors: received.match(/not valid/g), isSecondShown: received.includes('Still') }).toEqual({ starts: [400], errors: ['not valid'], isSecondShown: false });
        await ask(provider, paid({}, format), isStream);
        expect(limitFields(attempts)).toEqual([field, '', field, '']);
      }
    }
  });

  const tooLarge = (body: Json): string => `${limitFields([body])[0]} is too large`;
  /** Names no field. */
  const tooLong = (): string => "This model's maximum context length is 4097 tokens, however you requested 5360 tokens (1360 in your prompt; 4000 for the completion).";
  it.each([
    ['openai', 'both fields named', tooLarge, undefined, ['max_completion_tokens', 'max_tokens', '']],
    ['openai', 'the first field named', (body: Json) => ('max_completion_tokens' in body ? tooLarge(body) : tooLong()), undefined, ['max_completion_tokens', 'max_tokens', '']],
    ['openai', 'no field named', tooLong, undefined, ['max_completion_tokens', '']],
    ['openai', 'the fixed field named', tooLarge, { chatOutputLimitField: 'max_tokens' as const }, ['max_tokens', '']],
    ['openai', 'the fixed field not named', tooLong, { chatOutputLimitField: 'max_tokens' as const }, ['max_tokens', '']],
    ['openai-responses', 'the field named', tooLarge, undefined, ['max_output_tokens', '']],
    ['openai-responses', 'no field named', tooLong, undefined, ['max_output_tokens', '']],
  ] as const)('is left out if it is more than the model of the upstream can write, and the buyer still pays no more: %s, %s', async (format, _name, error, options, tried) => {
    // At $15 per million tokens the answer alone is $0.225 of the $0.20.
    const long: Call = { fresh: 100, output: 15_000 };
    for (const [isStream, isStreamed, status] of [[false, false, 400], [false, false, 422], [true, false, 400], [true, true, 400], [true, true, 422]] as const) {
      const write = isStream ? sse : json;
      const { inner, attempts } = strict(['max_completion_tokens', 'max_tokens', 'max_output_tokens'], [write(format, SMALL, false), write(format, long, true), write(format, long, true)], { isStreamed, status, error });
      const provider = new AntAgentProvider(inner, AGENT.definition, options);
      const { response, starts, received } = await ask(provider, paid({}, format), isStream);
      expect(response.statusCode).toBe(200);
      expect(decoder.decode(response.body)).toContain(ANSWER);
      if (isStream) expect({ starts, isErrorShown: /too large|maximum context/.test(received) }).toEqual({ starts: [200], isErrorShown: false });
      // The answer after the tool round gets none at once, so that it is not refused first.
      expect(limitFields(attempts)).toEqual([...tried, '']);
      const cost = costOf(paid({}, format), response);
      expect(cost).toBeLessThanOrEqual(200_000);
      expect(cost).toBeGreaterThan(199_000);
      // Nothing is remembered: the next request starts with the same field.
      expect((await ask(provider, paid({}, format), isStream)).response.statusCode).toBe(200);
      expect(limitFields(attempts.slice(tried.length + 1))).toEqual(tried);
    }
  });

  /** The chunk that most upstreams open a chat stream with: the buyer gets it before the agent's tool is called. */
  const OPENING = chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });
  const roundsOf = (format: Format, isStream: boolean, calls: Call[]): string[] => calls
    .map((call, index) => (isStream && format === 'openai' ? OPENING : '') + (isStream ? sse : json)(format, call, index === calls.length - 1));
  const WAYS = [['in JSON', false, false], ['as a stream', true, false], ['as a stream whose error opens as text', true, true]] as const;

  it.each((['openai-responses', 'openai'] as const).flatMap((format) => WAYS.map(([way, ...how]) => [format, way, ...how] as const)))('is left out from the tool round on whose prompt leaves no room for it: %s, %s', async (format, _way, isStream, isStreamed) => {
    const field = format === 'openai' ? 'max_completion_tokens' : 'max_output_tokens';
    for (const status of [400, 422]) {
      // The first call fits, and with the knowledge the agent loaded the prompt and the limit are too long.
      const { inner, attempts } = strict((body) => field in body && JSON.stringify(body).includes('Seeds first.'), roundsOf(format, isStream, [SMALL, SMALL, SMALL]), { isStreamed, status, error: tooLong });
      const { response, starts, received } = await ask(new AntAgentProvider(inner, AGENT.definition), paid({}, format), isStream);
      expect(response.statusCode).toBe(200);
      expect(limitFields(attempts)).toEqual([field, field, '', '']);
      expect(decoder.decode(response.body)).toContain(ANSWER);
      expect(costOf(paid({}, format), response)).toBe(price(SMALL, SMALL, SMALL));
      if (isStream) {
        expect(starts).toEqual([200]);
        expect(received).toBe(decoder.decode(response.body));
        expect(received).not.toMatch(/maximum context|could not be delivered/);
      }
    }
  });

  it.each(WAYS)('moves to max_tokens in a later tool round, if that is the first call with a limit: %s', async (_way, isStream, isStreamed) => {
    const { inner, attempts } = strict('max_completion_tokens', roundsOf('openai', isStream, [{ fresh: 100_000, output: 20 }, { fresh: 100_000, output: 20 }, SMALL]), { isStreamed });
    const provider = new AntAgentProvider({ ...inner, pricing: { defaults: { inputUsdPerMillion: 0.2, outputUsdPerMillion: 1 } } }, AGENT.definition);
    const { response, starts, received } = await ask(provider, paid(), isStream);
    expect(response.statusCode).toBe(200);
    expect(limitFields(attempts)).toEqual(['', 'max_completion_tokens', 'max_tokens', 'max_tokens']);
    expect(attempts[2]!.max_tokens).toBe(attempts[1]!.max_completion_tokens);
    expect(decoder.decode(response.body)).toContain(ANSWER);
    expect(reportsIn(decoder.decode(response.body)).at(-1)).toMatchObject({ completion_tokens: 60 });
    if (isStream) {
      expect(starts).toEqual([200]);
      expect(received).not.toMatch(/Unsupported|could not be delivered/);
    }
  });

  it.each([['refuses the limit', ['max_completion_tokens', 'max_tokens']], ['does not keep it', []]])('bounds what a chat answer without usage costs if the upstream %s', async (_name, refused) => {
    const text = 'seed '.repeat(16_000);
    for (const isStream of [false, true]) {
      const { inner } = strict(refused, [(isStream ? sse : json)('openai', null, true).replace(ANSWER, text)], { error: 'max_completion_tokens is too large' });
      const { response } = await ask(new AntAgentProvider(inner, AGENT.definition), paid(), isStream);
      expect(decoder.decode(response.body)).toContain(text);
      const cost = costOf(paid(), response);
      expect(cost).toBeLessThanOrEqual(200_000);
      expect(cost).toBeGreaterThan(199_000);
    }
  });

  it('keeps a limit that the buyer set for a Responses request, and gives the first error if none helps either', async () => {
    for (const isStream of [false, true]) {
      const { inner, attempts } = strict('model', [], { error: 'max_output_tokens is too large' });
      const provider = new AntAgentProvider(inner, AGENT.definition);
      expect((await ask(provider, paid({ max_output_tokens: 30_000 }, 'openai-responses'), isStream)).response.statusCode).toBe(400);
      expect(limitFields(attempts)).toEqual(['max_output_tokens']);
      const { response, starts } = await ask(provider, paid({}, 'openai-responses'), isStream);
      expect(response.statusCode).toBe(400);
      if (isStream) expect(starts.length).toBeLessThanOrEqual(1);
      expect(limitFields(attempts.slice(1))).toEqual(['max_output_tokens', '']);
    }
  });

  it.each([['in JSON', false], ['as text', true]])('makes no second call once the buyer cancelled, and passes on nothing of an error that opens %s', async (_name, isStreamed) => {
    const { inner, attempts } = strict('max_completion_tokens', [], { isStreamed });
    const cancel = new AbortController();
    const provider = new AntAgentProvider({ ...inner, handleRequestStream: async (req, callbacks) => {
      const response = await inner.handleRequestStream!(req, callbacks);
      cancel.abort();
      return response;
    } }, AGENT.definition);
    const starts: number[] = [];
    const response = await provider.handleRequestStream!(paid(), { signal: cancel.signal, onResponseStart: ({ statusCode }) => { starts.push(statusCode); }, onResponseChunk: () => {} });
    expect({ statusCode: response.statusCode, starts }).toEqual({ statusCode: 499, starts: [] });
    expect(attempts).toHaveLength(1);
  });

  it('is not set for a Messages request that forbids to call tools: no second model call can follow', async () => {
    for (const write of [json, sse]) {
      // One answer of 8,000 tokens is $0.12, which leaves too little for the least of another.
      const inner = upstream([write('anthropic', { fresh: 100, output: 8_000 }, true)]);
      const req = { ...request('anthropic', { max_tokens: 8_000, tool_choice: { type: 'none' } }), headers: { 'x-antseed-reserve-budget-usdc': '125000' } };
      const response = await (write === json
        ? runAgentLoop(inner, req, () => AGENT)
        : runAgentLoopStream(inner, req, () => AGENT, { onResponseStart: () => {}, onResponseChunk: () => {} }));
      expect(inner.requests).toMatchObject([{ max_tokens: 8_000, tool_choice: { type: 'none' } }]);
      expect(inner.requests[0]).not.toHaveProperty('tools');
      expect(JSON.stringify(inner.requests[0])).not.toContain('You have internal tools');
      expect(costOf(req, response)).toBeLessThanOrEqual(125_000);
    }
  });

  it('keeps the thinking of a Messages request below it', () => {
    const thinking = (budget_tokens: number) => ({ max_tokens: 32_000, thinking: { type: 'enabled', budget_tokens } });
    expect(withOutputLimit(thinking(4_000), 'anthropic', 5_000)).toEqual({ max_tokens: 5_000, thinking: { type: 'enabled', budget_tokens: 4_000 } });
    expect(withOutputLimit(thinking(16_000), 'anthropic', 5_000)).toEqual({ max_tokens: 5_000, thinking: { type: 'enabled', budget_tokens: 2_500 } });
    expect(withOutputLimit(thinking(16_000), 'anthropic', 1_500)).toEqual({ max_tokens: 1_500, thinking: { type: 'disabled' } });
  });
});

it.each(FORMATS)('runs the tool of a round whose events have no space after the colon (%s)', async (format) => {
  const tight = (text: string): string => text.replace(/^(data|event): /gm, '$1:');
  const inner = upstream([tight(sse(format, SMALL, false)), sse(format, SMALL, true)]);
  const req = request(format);
  const response = await runAgentLoopStream(inner, req, () => AGENT, { onResponseStart: () => {}, onResponseChunk: () => {} });
  expect(inner.requests).toHaveLength(2);
  expect(JSON.stringify(inner.requests[1])).toContain('Seeds first.');
  expect(decoder.decode(response.body)).toContain(ANSWER);
  expect(costOf(req, response)).toBe(price(SMALL, SMALL));
});

describe('a provider that passes the same JSON with the start, as a chunk and as the response', () => {
  it.each(FORMATS)('sends an error once (%s)', async (format) => {
    const error = '{"error":{"message":"No such model"}}';
    const received: string[] = [];
    const response = await runAgentLoopStream(upstream([{ body: error, status: 404, isRepeated: true }]), request(format), () => AGENT, {
      onResponseStart: ({ body }) => { received.push(decoder.decode(body)); },
      onResponseChunk: ({ data }) => { received.push(decoder.decode(data)); },
    });
    expect(response.statusCode).toBe(404);
    expect(received.join('')).toBe(error);
    expect(decoder.decode(response.body)).toBe(error);
  });

  it.each(FORMATS)('runs the tool it calls, and sends the answer once (%s)', async (format) => {
    const calls = CALLS.map((call, index) => ({ body: json(format, call, index === CALLS.length - 1), isRepeated: true }));
    const inner = upstream(calls);
    const req = request(format);
    const response = await runAgentLoopStream(inner, req, () => AGENT, { onResponseStart: () => {}, onResponseChunk: () => {} });
    expect(reportsIn(decoder.decode(response.body))).toEqual([TOTAL[format]]);
    expect(costOf(req, response)).toBe(price(...CALLS));
  });
});

describe('the numbers of the events written for a Responses answer', () => {
  const numbers = (text: string): unknown[] => eventsIn(text).map(({ sequence_number }) => sequence_number);

  it('go on from the events that came before', async () => {
    let at = 4;
    const round = sse('openai-responses', SMALL, false).replace(/^data: \{/gm, () => `data: {"sequence_number":${at++},`);
    const { text } = await streamed('openai-responses', [round, json('openai-responses', SMALL, true)]);
    const all = numbers(text);
    expect(all.length).toBeGreaterThan(5);
    expect(all).toEqual(all.map((_number, index) => 4 + index));
  });

  it('start at zero if none came before', async () => {
    const { text } = await streamed('openai-responses', [sse('openai-responses', SMALL, false), json('openai-responses', SMALL, true)]);
    const all = numbers(text).filter((number) => number !== undefined);
    expect(all.length).toBeGreaterThan(5);
    expect(all).toEqual(all.map((_number, index) => index));
    expect(numbers(text).at(-1)).toBe(all.length - 1);
  });
});
