/**
 * A stream that opens with a 200, reports usage and then fails: the buyer owes what the seller
 * bills for it, no more and no less. The real buyer stack (request handler, negotiator, payment
 * manager, sqlite store) against the real seller stack; only the chain is faked.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AntAgentProvider } from '../../ant-agent/src/provider.js';
import type { Provider, ProviderStreamCallbacks } from '../src/interfaces/seller-provider.js';
import { ANTSEED_STREAMING_RESPONSE_HEADER, type SerializedHttpRequest, type SerializedHttpResponse } from '../src/types/http.js';
import { setupBuyerSellerStack, type BuyerSellerStack } from './helpers/buyer-seller-stack.js';

const PRICE = { inputUsdPerMillion: 3, outputUsdPerMillion: 15 };
/** 20,000 input tokens and 1 output token (the opening `message_start`) at PRICE. */
const OPENING_COST = 60_015n;

const encoder = new TextEncoder();
const event = (name: string, data: Record<string, unknown>): string => `event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`;
const OPENING = [
  event('message_start', { message: { id: 'msg', type: 'message', role: 'assistant', model: 'chat-model', content: [], usage: { input_tokens: 20_000, output_tokens: 1 } } }),
  event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
  event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Let me look that up.' } }),
  event('content_block_stop', { index: 0 }),
];
const TOOL_CALL = [
  event('content_block_start', { index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'antseed_load_knowledge', input: {} } }),
  event('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '{"name":"playbook"}' } }),
  event('content_block_stop', { index: 1 }),
  event('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 40 } }),
  event('message_stop', {}),
];
const RATE_LIMITED = event('error', { error: { type: 'rate_limit_error', message: 'slow down' } });

type Stream = NonNullable<Provider['handleRequestStream']>;

/** One upstream call that streams `events` under `statusCode`; with `failure`, it throws instead of ending. */
function upstream(statusCode: number, events: string[], failure?: Error): Stream {
  return async (request: SerializedHttpRequest, callbacks: ProviderStreamCallbacks): Promise<SerializedHttpResponse> => {
    const start: SerializedHttpResponse = {
      requestId: request.requestId,
      statusCode,
      headers: { 'content-type': 'text/event-stream', [ANTSEED_STREAMING_RESPONSE_HEADER]: '1' },
      body: new Uint8Array(0),
    };
    callbacks.onResponseStart(start);
    for (const data of events) await callbacks.onResponseChunk({ requestId: request.requestId, data: encoder.encode(data), done: false });
    if (failure) throw failure;
    await callbacks.onResponseChunk({ requestId: request.requestId, data: new Uint8Array(0), done: true });
    return { ...start, body: encoder.encode(events.join('')) };
  };
}

/** One upstream call that only returns JSON, as a provider does with an error or without streaming. */
function returned(statusCode: number, body: unknown): Stream {
  return async (request) => ({ requestId: request.requestId, statusCode, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(body)) });
}
const cannotStart: Stream = async () => { throw new Error('connection refused'); };

/** An agent with one internal tool whose upstream answers each round with the next of `rounds`. */
function agentProvider(rounds: Stream[]): Provider {
  return new AntAgentProvider({
    name: 'venice',
    services: ['chat-model'],
    pricing: { defaults: PRICE },
    maxConcurrency: 1,
    getCapacity: () => ({ current: 0, max: 1 }),
    handleRequest: (request) => rounds.shift()!(request, { onResponseStart() {}, onResponseChunk() {} }),
    handleRequestStream: (request, callbacks) => rounds.shift()!(request, callbacks),
  }, {
    name: 'advisor', persona: 'You are an advisor.', guardrails: [],
    knowledge: [{ name: 'playbook', description: 'The playbook', content: 'Seeds first.' }],
  });
}
const agent = (rounds: Stream[]): Stream => agentProvider(rounds).handleRequestStream!;

const stacks: BuyerSellerStack[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const stack of stacks.splice(0)) stack.cleanup();
});

/** Sends one paid Anthropic stream per entry of `answers`, in order. */
async function serve(...answers: Stream[]) {
  const stack = setupBuyerSellerStack({
    sellerPricing: { defaults: PRICE },
    announced: {
      providerPricing: { venice: { defaults: PRICE, services: { 'chat-model': PRICE } } },
      providerServiceApiProtocols: { venice: { services: { 'chat-model': ['anthropic-messages'] } } },
    },
    usage: { promptTokens: 0, cachedTokens: 0, completionTokens: 0 },
    maxPerRequestUsdc: 300_000n,
    maxReserveAmountUsdc: 1_000_000n,
    provider: {
      serviceApiProtocols: { 'chat-model': ['anthropic-messages'] },
      handleRequestStream: (request, callbacks) => answers.shift()!(request, callbacks),
    },
  });
  stacks.push(stack);
  const bodies: string[] = [];
  for (let n = answers.length; n > 0; n -= 1) {
    const response = await stack.send({
      ...stack.chat(`stream-${n}`),
      path: '/v1/messages',
      body: encoder.encode(JSON.stringify({ model: 'chat-model', stream: true, max_tokens: 1_000, messages: [{ role: 'user', content: 'hi' }] })),
    });
    expect(response.statusCode).toBe(200);
    bodies.push(new TextDecoder().decode(response.body));
    await stack.settle();
  }
  return { stack, bodies };
}

/** Closes the channel: the seller accepts, and the buyer signed exactly `owed`. */
async function expectClosedAt(stack: BuyerSellerStack, owed: bigint): Promise<void> {
  const closed = await stack.close();
  expect(stack.totalSigned(), 'the buyer signed something else than the seller billed').toBe(owed);
  expect(closed).toMatchObject({ status: 'closed', finalAmount: owed.toString() });
}

describe('a stream that fails after it opened with a 200 and reported usage', () => {
  it('owes nothing when a later agent tool round gets a 429, and the channel still closes', async () => {
    const { stack, bodies } = await serve(agent([upstream(200, [...OPENING, ...TOOL_CALL]), upstream(429, [RATE_LIMITED])]));
    // An agent shows no count before its last call has ended.
    expect(bodies[0]).toContain('"input_tokens":0');
    expect(bodies[0]).not.toContain('"input_tokens":20000');
    expect(bodies[0]).toContain('rate_limit_error');
    expect(stack.sellerBilled()).toBe(0n);
    await expectClosedAt(stack, 0n);
  }, 30_000);

  it('owes nothing when the provider fails mid-stream, and the channel still closes', async () => {
    const { stack, bodies } = await serve(upstream(200, OPENING, new Error('connection reset')));
    expect(bodies[0]).toContain('"input_tokens":20000');
    expect(stack.sellerBilled()).toBe(0n);
    await expectClosedAt(stack, 0n);
  }, 30_000);

  it('still pays a failed stream the seller does bill, and only that one', async () => {
    const billed = upstream(200, [...OPENING, RATE_LIMITED]);
    const notBilled = agent([upstream(200, [...OPENING, ...TOOL_CALL]), upstream(429, [RATE_LIMITED])]);
    const { stack } = await serve(billed, notBilled);
    expect(stack.sellerBilled()).toBe(OPENING_COST);
    await expectClosedAt(stack, OPENING_COST);
  }, 30_000);
});

describe('the last model call of an agent seller', () => {
  /** What one call costs: 10,000 input and 40 output tokens at PRICE. Two stay under what the buyer accepts in the moment the test takes. */
  const CALL_COST = 30_600n;
  const START = OPENING.map((text) => text.replace('"input_tokens":20000', '"input_tokens":10000'));
  const ROUND = upstream(200, [...START, ...TOOL_CALL]);
  const nameOnly = (events: string[]): string[] => events.map((text) => text.replace(/^data: \{"type":"[^"]+",?/m, 'data: {'));
  const TOOL_ONLY = upstream(200, [START[0]!, ...TOOL_CALL.map((text) => text.replace('"index":1', '"index":0'))]);
  const ANSWER = { id: 'msg', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Seeds first.' }], stop_reason: 'end_turn', usage: { input_tokens: 10_000, output_tokens: 40 } };
  const ENDING = [event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 40 } }), event('message_stop', {})];

  it.each([
    ['is only returned as JSON: both calls', [ROUND, returned(200, ANSWER)], 2n * CALL_COST, '"text":"Seeds first."'],
    ['is only returned as JSON by the retry: both calls', [ROUND, cannotStart, returned(200, ANSWER)], 2n * CALL_COST, '"text":"Seeds first."'],
    ['is returned as no answer: nothing', [ROUND, returned(200, { ok: true })], 0n, 'The answer could not be delivered.'],
    ['ends in a closed event: both calls', [ROUND, upstream(200, [...START, ...ENDING])], 2n * CALL_COST, 'event: message_stop'],
    ['and the one before it only name their events: both calls', [upstream(200, nameOnly([...START, ...TOOL_CALL])), upstream(200, nameOnly([...START, ...ENDING]))], 2n * CALL_COST, 'event: message_stop'],
    ['ends in an event that is not closed: its own', [ROUND, upstream(200, [...START, ENDING[0]!, ENDING[1]!.trimEnd()])], CALL_COST, 'event: message_stop'],
    ['only calls the tool of the agent: nothing', Array<Stream>(6).fill(TOOL_ONLY), 0n, 'The answer could not be delivered.'],
  ])('costs the buyer what the seller bills when it %s', async (_name, rounds, owed, shown) => {
    const { stack, bodies } = await serve(agent([...rounds]));
    expect(bodies[0]).toContain(shown);
    expect(bodies[0]).not.toContain('antseed_load_knowledge');
    expect({ billed: stack.sellerBilled(), verified: stack.buyerVerified() }).toEqual({ billed: owed, verified: owed });
    await expectClosedAt(stack, owed);
  }, 10_000);
});

describe('an agent seller without an answer for a chat, at a price on input and output', () => {
  const USAGE = { prompt_tokens: 20_000, completion_tokens: 40 };
  const tool_calls = [{ index: 0, id: 'call_1', type: 'function', function: { name: 'antseed_load_knowledge', arguments: '{"name":"playbook"}' } }];
  const ROUND = upstream(200, [
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Let me look that up.' } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls }, finish_reason: 'tool_calls' }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [], usage: USAGE })}\n\n`,
    'data: [DONE]\n\n',
  ]);
  const TOOL_ONLY = returned(200, { choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls }, finish_reason: 'tool_calls' }], usage: USAGE });
  const LIMITED = returned(429, { error: { message: 'slow down' } });

  it.each([
    ['a later call only returns a 429', 'stream', [ROUND, LIMITED], 200],
    ['the retry of a later call only returns a 429', 'stream', [ROUND, cannotStart, LIMITED], 200],
    ['the retry of a later call only calls its tool', 'stream', [ROUND, cannotStart, TOOL_ONLY], 200],
    ['the retry of the first call only calls its tool', 'stream', [cannotStart, TOOL_ONLY], 502],
    ['the last call without a stream only calls its tool', 'JSON', [TOOL_ONLY, TOOL_ONLY, TOOL_ONLY, TOOL_ONLY], 502],
  ] as const)('the buyer gets an error at once and owes nothing when %s', async (_name, kind, rounds, statusCode) => {
    const provider = agentProvider([...rounds]);
    const stack = setupBuyerSellerStack({
      sellerPricing: { defaults: PRICE },
      announced: {
        providerPricing: { venice: { defaults: PRICE, services: { 'chat-model': PRICE } } },
        providerServiceApiProtocols: { venice: { services: { 'chat-model': ['openai-chat-completions'] } } },
      },
      usage: { promptTokens: 0, cachedTokens: 0, completionTokens: 0 },
      maxPerRequestUsdc: 300_000n,
      maxReserveAmountUsdc: 1_000_000n,
      provider: kind === 'stream' ? { handleRequestStream: provider.handleRequestStream! } : { handleRequest: (request) => provider.handleRequest(request) },
    });
    stacks.push(stack);
    const response = await stack.send({
      ...stack.chat('chat-1'),
      body: encoder.encode(JSON.stringify({ model: 'chat-model', stream: kind === 'stream', max_tokens: 40, messages: [{ role: 'user', content: 'hi' }] })),
    });
    const body = new TextDecoder().decode(response.body);
    expect(response.statusCode).toBe(statusCode);
    expect(body).toContain('The answer could not be delivered.');
    expect(body).not.toContain('antseed_load_knowledge');
    await stack.settle();
    expect({ billed: stack.sellerBilled(), verified: stack.buyerVerified() }).toEqual({ billed: 0n, verified: 0n });
    await expectClosedAt(stack, 0n);
  }, 10_000);
});
