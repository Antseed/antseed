import { describe, expect, it, vi } from 'vitest';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { decodeFrame } from '../src/p2p/message-protocol.js';
import { estimateTokensFromBytes, estimateTokensFromBytesSampled, estimateTokensFromText } from '../src/payments/pricing.js';
import { decodeHttpResponse, decodeHttpResponseChunk, encodeHttpRequest } from '../src/proxy/request-codec.js';
import { SellerRequestHandler } from '../src/seller-request-handler.js';
import { MessageType } from '../src/types/protocol.js';
import type { Provider, ProviderStreamCallbacks } from '../src/interfaces/seller-provider.js';
import type { SerializedHttpRequest } from '../src/types/http.js';
import { VerificationMux } from '../src/verification/index.js';

const encoder = new TextEncoder();
const BUYER = '22'.repeat(20);
const CHANNEL = '0x' + 'ab'.repeat(32);
/** $1 per million tokens: N tokens price to exactly N base units. */
const PRICE = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 };
const REQUEST_BODY = encoder.encode(JSON.stringify({ model: 'test-model', messages: [{ role: 'user', content: 'Tell me about seeds.' }], stream: true }));
const REQUEST_TOKENS = estimateTokensFromBytesSampled(REQUEST_BODY);

/** One SSE event of an OpenAI chat stream. */
const chunk = (fields: Record<string, unknown>): string => `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: 'test-model', ...fields })}\n\n`;
const textDelta = (content: string): string => chunk({ choices: [{ index: 0, delta: { content }, finish_reason: null }] });
const DONE = 'data: [DONE]\n\n';

/** A provider that streams `events`, as a relay does. */
function streamingProvider(events: string[], pricing = PRICE): Provider {
  return {
    name: 'p',
    services: ['test-model'],
    pricing: { defaults: pricing },
    maxConcurrency: 1,
    handleRequest: vi.fn(),
    handleRequestStream: vi.fn(async (request: SerializedHttpRequest, callbacks: ProviderStreamCallbacks) => {
      const headers = { 'content-type': 'text/event-stream' };
      callbacks.onResponseStart({ requestId: request.requestId, statusCode: 200, headers, body: new Uint8Array(0) });
      for (const event of events) callbacks.onResponseChunk({ requestId: request.requestId, data: encoder.encode(event), done: false });
      callbacks.onResponseChunk({ requestId: request.requestId, data: new Uint8Array(0), done: true });
      return { requestId: request.requestId, statusCode: 200, headers, body: encoder.encode(events.join('')) };
    }),
    getCapacity: () => ({ current: 0, max: 1 }),
  };
}

/** A provider that answers in one piece. */
function plainProvider(statusCode: number, body: unknown, pricing = PRICE): Provider {
  return {
    name: 'p',
    services: ['test-model'],
    pricing: { defaults: pricing },
    maxConcurrency: 1,
    handleRequest: vi.fn(async (request: SerializedHttpRequest) => ({
      requestId: request.requestId, statusCode, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(body)),
    })),
    getCapacity: () => ({ current: 0, max: 1 }),
  };
}

/** A buyer with an open channel, or none, and what the seller records and asks for on it. */
function paymentManager(session: boolean) {
  let spent = 0n;
  const manager = {
    hasSession: () => session,
    hasClosingChannel: () => false,
    getChannelByPeer: () => ({ sessionId: CHANNEL, authMax: '0' }),
    waitForPendingAuths: async () => {},
    // The buyer signs every charge: a second request is not held for payment.
    getAcceptedCumulative: () => spent,
    getCumulativeSpend: () => spent,
    getEffectiveReserveMax: () => 1_000_000_000n,
    getReserveMax: () => 1_000_000_000n,
    isChannelBlocked: () => false,
    beginBillableRequest: () => {},
    endBillableRequest: () => {},
    recordSpend: (_channel: string, amount: bigint) => { spent += amount; },
  };
  return { manager, spent: () => spent };
}

/** Serves one request on a paid channel and returns the answer, the spend recorded and the NeedAuth sent. */
async function serve(provider: Provider, { path = '/v1/chat/completions', body = REQUEST_BODY, contentType = 'application/json', session = true, emit = () => false, times = 1 }: { path?: string; body?: Uint8Array; contentType?: string; session?: boolean; emit?: (event: string, ...args: unknown[]) => boolean; times?: number } = {}) {
  const { manager, spent } = paymentManager(session);
  const handler = new SellerRequestHandler({
    identity: identityFromPrivateKeyHex('11'.repeat(32)),
    providers: [provider],
    sellerPaymentManager: manager as any,
    sessionTracker: null,
    channelsClient: {} as any,
    announcer: null,
    emit,
  });
  const conn = { send: vi.fn(), hasRemoteCapability: vi.fn(() => false) };
  const sendNeedAuth = vi.fn();
  const sendPaymentRequired = vi.fn();
  const { mux } = handler.handleConnection(conn as any, BUYER, { sendNeedAuth, sendPaymentRequired } as any, new VerificationMux(conn as any));
  for (let n = 1; n <= times; n++) {
    await mux.handleFrame({
      type: MessageType.HttpRequest,
      messageId: n,
      payload: encodeHttpRequest({ requestId: `req-${n}`, method: 'POST', path, headers: { 'content-type': contentType }, body }),
    });
  }
  const frame = conn.send.mock.calls.map(([raw]) => decodeFrame(raw)!.message).find((message) => message.type === MessageType.HttpResponse)!;
  const chunks = conn.send.mock.calls.map(([raw]) => decodeFrame(raw)!.message).filter((message) => message.type === MessageType.HttpResponseChunk).map((message) => new TextDecoder().decode(decodeHttpResponseChunk(message.payload).data));
  return { response: decodeHttpResponse(frame.payload), chunks, spent: spent(), needAuth: sendNeedAuth.mock.calls[0]?.[0] as Record<string, string> | undefined, paymentRequired: sendPaymentRequired.mock.calls.length };
}

import { computeCostUsdc } from '../src/payments/pricing.js';
import { usageForBilling } from '../src/index.js';

/** Measurement only: what the seller asks for each way a stream ends, and what the buyer prices the same bytes at. */
describe('what a stream costs by how it ended', () => {
  it('prints both sides', async () => {
    const half = [textDelta('Seeds store'), textDelta(' a young')];
    const stop = chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    const usage = chunk({ choices: [], usage: { prompt_tokens: 300, completion_tokens: 200, total_tokens: 500 } });
    const early = chunk({ choices: [{ index: 0, delta: { content: 'Seeds' }, finish_reason: null }], usage: { prompt_tokens: 300, completion_tokens: 200, total_tokens: 500 } });
    const error = `data: ${JSON.stringify({ error: { message: 'upstream failed' } })}\n\n`;
    const relayError = 'event: error\ndata: terminated\n\n';
    const emptyError = chunk({ choices: [{ index: 0, delta: { content: ' plant' }, finish_reason: null }], error: {} });
    const emptyReason = chunk({ choices: [{ index: 0, delta: { content: 'Seeds store' }, finish_reason: '' }] });
    const messageStart = `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { type: 'message', content: [], usage: { input_tokens: 300, output_tokens: 1 } } })}\n\n`;
    const messageText = `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Seeds store' } })}\n\n`;
    const cases: Array<[string, string[]]> = [
      ['whole, usage reported', [...half, stop, usage, DONE]],
      ['whole, no usage', [...half, stop, DONE]],
      ['1 half, closes, no usage', half],
      ['1 half, closes, usage already reported', [early]],
      ['2 half, JSON error, no usage', [...half, error]],
      ['2b half, relay error, no usage', [...half, relayError]],
      ['2 half, error, usage already reported', [early, error]],
      ['3 whole, usage, then error', [...half, stop, usage, DONE, error]],
      ['3 whole, no usage, then error', [...half, stop, DONE, error]],
      ['4 whole, "error": {}, usage', [...half, emptyError, stop, usage, DONE]],
      ['4 whole, "error": {}, no usage', [...half, emptyError, stop, DONE]],
      ['5 half, finish_reason "", closes, no usage', [emptyReason]],
      ['Messages half, closes (input in message_start)', [messageStart, messageText]],
      ['Messages half, relay error', [messageStart, messageText, relayError]],
    ];
    for (const [name, events] of cases) {
      const { spent, needAuth } = await serve(streamingProvider(events));
      const priced = usageForBilling(REQUEST_BODY, { statusCode: 200, body: encoder.encode(events.join('')) });
      const buyer = computeCostUsdc(priced.usage.freshInputTokens, priced.usage.outputTokens, PRICE, priced.usage.cachedInputTokens);
      console.log(`${name} | seller asks ${needAuth?.lastRequestCost ?? '-'} (in ${needAuth?.inputTokens} out ${needAuth?.outputTokens}) | buyer prices ${buyer}${priced.estimated ? ' (estimate)' : ''}`);
      expect(spent).toBe(buyer);
    }
  });
});
