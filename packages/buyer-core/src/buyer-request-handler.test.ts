import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BuyerRequestHandler, type BuyerRequestHandlerConfig, isRequestFreeByPrice, isRouteFreeByPrice, requestSentPricing, selectBillingRoute, stripPeerControlledResponseHeaders, videoJobEndedWithoutVideo } from './buyer-request-handler.js';
import { ANTSEED_STREAMING_RESPONSE_HEADER, VIDEO_DOWNLOAD_STREAM_HEADER, VIDEO_DOWNLOAD_STREAM_VERSION, VIDEO_TOO_LARGE_CODE } from '@antseed/protocol/http';
import { ConnectionState, toPeerId } from '@antseed/protocol';
import type { BuyerPeerView, ResponseAuthContext, StoredResponseAuth } from './interfaces.js';
import { createResponseAuthPayload, hashRequest } from './response-auth.js';
import { WORKER_E2E_CAPABILITY, WORKER_PROOF_CAPABILITY, WORKER_REASSIGN_CODE, WORKER_UNAVAILABLE_STATUS, workerE2EProviderCapability, type WorkerE2EClient } from './worker-e2e.js';
import { Wallet } from 'ethers';
import { ZERO_METADATA } from '@antseed/protocol/signatures';
import { createStreamingAdapter } from '@antseed/api-adapter';
import { BuyerPaymentManager } from './buyer-payment-manager.js';
import { BuyerPaymentNegotiator } from './buyer-payment-negotiator.js';
import { checkImageAnswer } from './image-answer.js';
import { computeFinalUnitBilling } from './unit-billing.js';
import { BoundedChunkBuffer } from './stream-buffer.js';
import { faultCodeOf } from './errors.js';
import type { ProxyMux } from './proxy-mux.js';
import { CHANNEL_RESERVE_IN_FLIGHT_CODE, CONNECTION_CAPABILITY_RESPONSE_AUTH_V1 } from '@antseed/protocol/messages';
import type { SerializedHttpRequest, SerializedHttpResponse, SerializedHttpResponseChunk } from '@antseed/protocol/http';

const VIDEO_MODEL = {
  version: 1 as const,
  components: [{ unit: 'video_generations' as const, priceUsd: 4.2 }],
};

function makePeer(): BuyerPeerView {
  return {
    peerId: toPeerId('5'.repeat(40)),
    providers: ['venice'],
    providerServiceApiProtocols: { venice: { services: { 'video-model': ['venice-video'] } } },
    providerServiceUnitBillingModels: { venice: { services: { 'video-model': { 'venice-video': VIDEO_MODEL } } } },
  };
}

function makeRequest(headers: Record<string, string> = {}): SerializedHttpRequest {
  return {
    requestId: 'video-request',
    method: 'POST',
    path: '/api/v1/video/queue',
    headers: { 'content-type': 'application/json', ...headers },
    body: Buffer.from(JSON.stringify({ model: 'video-model', prompt: 'cat', duration: '5s' })),
  };
}

function response(statusCode: number, body: unknown): SerializedHttpResponse {
  return {
    requestId: 'video-request',
    statusCode,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify(body)),
  };
}

const PAYMENT_REQUIRED = response(402, {
  error: 'payment_required',
  code: 'one_off_channel_required',
  minBudgetPerRequest: '10000',
  suggestedAmount: '1000000',
  oneOffPlan: {
    openingReserveAmount: '1000000',
    requiredCumulativeAmount: '650000',
    requestCost: '4200000',
  },
});
const ACCEPTED = response(200, { queue_id: 'new-job' });

type ProxyAnswer = Parameters<ProxyMux['sendProxyRequest']>[1];

/** A payment manager that only records its calls. */
const makeBpm = () => ({ clearRequestBilling: vi.fn(), disputeChannel: vi.fn(), holdRequestBilling: vi.fn(), releaseRequestBilling: vi.fn(), markRequestCovered: vi.fn(), releaseRequestCoverage: vi.fn(), beginPaidRequest: vi.fn(), endPaidRequest: vi.fn(), trackVideoRetrieve: vi.fn(() => true), videoJobDuration: vi.fn(() => undefined), videoDeliveryUnsaved: vi.fn(() => false), recordVideoDelivered: vi.fn(), recordVideoFailed: vi.fn(), getActiveSession: vi.fn(() => null), getResponseAuthChannelId: vi.fn(() => null), isOpeningReservePending: vi.fn(() => false), isWorkerSeller: vi.fn(() => false) });

function makeHandler(responses: SerializedHttpResponse[], freeTierDelegationsHeader?: () => string | null, channelBinding: string | null = null, config: BuyerRequestHandlerConfig = {}) {
  const queue = [...responses];
  const sendProxyRequest = vi.fn((_request: SerializedHttpRequest, onResponse: ProxyAnswer) => {
    onResponse(queue.shift() ?? responses.at(-1)!, { streamingStart: false });
  });
  const handle402 = vi.fn(async () => ({ action: 'retry' as const }));
  const negotiator = {
    getOrCreatePaymentMux: vi.fn(() => ({})),
    trackRequestBillingContext: vi.fn(),
    trackFreeUsageRequestService: vi.fn(),
    prepareFreeUsageOpen: vi.fn(async () => {}),
    estimateCostFromResponse: vi.fn(),
    bpm: makeBpm(),
    handle402,
    applyExternalSpendingAuth: vi.fn(async () => {}),
  };
  const connection = { state: ConnectionState.Connected, send: vi.fn(), on: vi.fn(), off: vi.fn(), channelBinding };
  const handler = new BuyerRequestHandler(config, {
    localPeerId: toPeerId('4'.repeat(40)),
    negotiator: negotiator as never,
    verificationStorage: null,
    verificationSampler: null,
    getConnection: async () => connection as never,
    getMux: () => ({ sendProxyRequest, cancelProxyRequest: vi.fn(), activeRequestCount: () => 2 } as never),
    getVerificationMux: () => ({ waitForResponseAuth: vi.fn(() => new Promise(() => {})) } as never),
    registerPaymentMux: vi.fn(),
    ...(freeTierDelegationsHeader ? { freeTierDelegationsHeader } : {}),
  });
  return { handler, handle402, sendProxyRequest, negotiator, connection };
}

const chatPeer = (pricing = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }): BuyerPeerView => ({
  peerId: toPeerId('5'.repeat(40)),
  providers: ['openai'],
  providerPricing: { openai: { defaults: pricing } },
} as BuyerPeerView);
const chatRequest = (requestId = 'chat-request'): SerializedHttpRequest => ({
  requestId,
  method: 'POST',
  path: '/v1/chat/completions',
  headers: { 'content-type': 'application/json' },
  body: Buffer.from(JSON.stringify({ model: 'k3', messages: [] })),
});

describe('BuyerRequestHandler reserve retries after a slow channel open', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('starts the retry budget at the first reserve 429, not before the 402 that opened the channel', async () => {
    vi.useFakeTimers();
    const reserveInFlight: SerializedHttpResponse = {
      requestId: 'chat-request',
      statusCode: 429,
      headers: { 'content-type': 'application/json', 'retry-after': '1' },
      body: Buffer.from(JSON.stringify({ error: { code: CHANNEL_RESERVE_IN_FLIGHT_CODE, message: 'retry shortly' } })),
    };
    const answered = response(200, { choices: [] });
    const { handler, handle402, sendProxyRequest } = makeHandler(
      [response(402, { error: 'payment_required', minBudgetPerRequest: '10000', suggestedAmount: '1000000' }), reserveInFlight, answered],
      undefined,
      null,
      { requestTimeoutMs: 20_000 },
    );
    // Opening the channel takes longer than the whole request timeout.
    handle402.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve({ action: 'retry' as const }), 30_000)));
    const answer = handler.sendRequest(chatPeer(), chatRequest());
    await vi.advanceTimersByTimeAsync(35_000);
    expect((await answer).statusCode).toBe(200);
    expect(sendProxyRequest).toHaveBeenCalledTimes(3);
  });
});

describe('BuyerRequestHandler TEE connection binding', () => {
  it('sends on the connection a TEE attestation was bound to', async () => {
    const { handler, sendProxyRequest } = makeHandler([response(200, {})], undefined, 'c'.repeat(64));
    expect((await handler.sendRequest(makePeer(), makeRequest(), undefined, { channelBinding: 'c'.repeat(64) })).statusCode).toBe(200);
    expect(sendProxyRequest).toHaveBeenCalledOnce();
  });

  it('refuses before sending when the connection is not the attested one', async () => {
    for (const binding of ['d'.repeat(64), null]) {
      const { handler, sendProxyRequest } = makeHandler([response(200, {})], undefined, binding);
      const err = await handler.sendRequest(makePeer(), makeRequest(), undefined, { channelBinding: 'c'.repeat(64) }).catch((e: unknown) => e);
      expect(faultCodeOf(err)).toBe('buyer-tee-connection-changed');
      expect(sendProxyRequest).not.toHaveBeenCalled();
    }
  });
});

describe('BuyerRequestHandler payment negotiation', () => {
  it.each([400, 409, 500, 503])('returns a non-payment response without negotiation (%s)', async (statusCode) => {
    const { handler, handle402, sendProxyRequest } = makeHandler([response(statusCode, { error: 'rejected' })]);

    expect((await handler.sendRequest(makePeer(), makeRequest())).statusCode).toBe(statusCode);
    expect(handle402).not.toHaveBeenCalled();
    expect(sendProxyRequest).toHaveBeenCalledOnce();
  });

  it('handles one payment-required response and retries the request once', async () => {
    const { handler, handle402, sendProxyRequest } = makeHandler([PAYMENT_REQUIRED, ACCEPTED]);

    expect((await handler.sendRequest(makePeer(), makeRequest())).statusCode).toBe(200);
    expect(handle402).toHaveBeenCalledOnce();
    expect(sendProxyRequest).toHaveBeenCalledTimes(2);
  });

  it('surfaces a repeated payment requirement after the single retry', async () => {
    const { handler, handle402, sendProxyRequest } = makeHandler([PAYMENT_REQUIRED, PAYMENT_REQUIRED]);

    expect((await handler.sendRequest(makePeer(), makeRequest())).statusCode).toBe(402);
    expect(handle402).toHaveBeenCalledOnce();
    expect(sendProxyRequest).toHaveBeenCalledTimes(2);
  });

  it('prices the response it received before the attempt ends, and prices nothing for a 402 it retries', async () => {
    const { handler, negotiator } = makeHandler([PAYMENT_REQUIRED, ACCEPTED]);
    const peer = makePeer();
    const request = makeRequest();
    const steps: string[] = [];
    negotiator.bpm.beginPaidRequest.mockImplementation(() => { steps.push('begin'); });
    negotiator.bpm.endPaidRequest.mockImplementation((_peer: string, requestId: string) => { steps.push(`end ${requestId}`); });
    negotiator.estimateCostFromResponse.mockImplementation((_peer: unknown, answer: SerializedHttpResponse) => { steps.push(`price ${answer.statusCode}`); });

    await handler.sendRequest(peer, request);
    // The seller's NeedAuth for the request is judged against the priced
    // response, so pricing comes before the attempt is reported as ended.
    expect(steps).toEqual(['begin', `end ${request.requestId}`, 'begin', 'price 200', `end ${request.requestId}`]);
  });

  it('bounds what the seller may bill only for an attempt the caller gave up, not one the seller can end itself', async () => {
    for (const ending of ['caller abort', 'abort with an error', 'timeout', 'closed connection'] as const) {
      const { negotiator } = makeHandler([]);
      const estimateCostFromPartialResponse = vi.fn();
      let reportState: (state: ConnectionState) => void = () => {};
      const connection = {
        state: ConnectionState.Connected, send: vi.fn(), off: vi.fn(), channelBinding: null,
        on: vi.fn((_event: string, listener: (state: ConnectionState) => void) => { reportState = listener; }),
      };
      // The seller never answers.
      const handler = new BuyerRequestHandler({ requestTimeoutMs: ending === 'timeout' ? 20 : 60_000 }, {
        localPeerId: toPeerId('4'.repeat(40)),
        negotiator: { ...negotiator, estimateCostFromPartialResponse } as never,
        verificationStorage: null,
        verificationSampler: null,
        getConnection: async () => connection as never,
        getMux: () => ({ sendProxyRequest: vi.fn(), cancelProxyRequest: vi.fn(), activeRequestCount: () => 1 } as never),
        getVerificationMux: () => ({}) as never,
        registerPaymentMux: vi.fn(),
      });
      const abort = new AbortController();
      const request = makeRequest();
      const pending = handler.sendRequest(makePeer(), request, undefined, { signal: abort.signal });
      setTimeout(() => {
        if (ending === 'caller abort') abort.abort();
        if (ending === 'abort with an error') abort.abort(new Error('no answer within 4s'));
        if (ending === 'closed connection') reportState(ConnectionState.Closed);
      }, 5);
      await expect(pending).rejects.toThrow();
      expect(estimateCostFromPartialResponse, ending).toHaveBeenCalledTimes(ending === 'caller abort' ? 1 : 0);
      // Sent, then ended with no answer.
      expect(negotiator.bpm.endPaidRequest, ending).toHaveBeenCalledWith(makePeer().peerId, request.requestId, false, true);
    }
  });

  it('bounds nothing for an attempt the caller gave up before it was sent', async () => {
    const { negotiator } = makeHandler([]);
    const estimateCostFromPartialResponse = vi.fn();
    const sendProxyRequest = vi.fn();
    const handler = new BuyerRequestHandler({}, {
      localPeerId: toPeerId('4'.repeat(40)),
      negotiator: { ...negotiator, estimateCostFromPartialResponse } as never,
      verificationStorage: null,
      verificationSampler: null,
      getConnection: async () => ({ state: ConnectionState.Connected, send: vi.fn(), on: vi.fn(), off: vi.fn(), channelBinding: null }) as never,
      getMux: () => ({ sendProxyRequest, cancelProxyRequest: vi.fn(), activeRequestCount: () => 1 } as never),
      getVerificationMux: () => ({}) as never,
      registerPaymentMux: vi.fn(),
    });
    const abort = new AbortController();
    abort.abort();
    await expect(handler.sendRequest(makePeer(), makeRequest(), undefined, { signal: abort.signal })).rejects.toThrow(/aborted/);
    // The seller never saw it, so it has nothing to bill, and a video create's fee is not reported.
    expect(sendProxyRequest).not.toHaveBeenCalled();
    expect(estimateCostFromPartialResponse).not.toHaveBeenCalled();
    expect(negotiator.bpm.endPaidRequest).toHaveBeenCalledWith(makePeer().peerId, expect.any(String), false, false);
  });

  const catchUp = (required: string, accepted: string) => response(402, {
    error: 'payment_required',
    minBudgetPerRequest: '10000',
    suggestedAmount: '1000000',
    requiredCumulativeAmount: required,
    currentAcceptedCumulative: accepted,
    reserveMaxAmount: '1000000',
  });

  it('keeps catching up while the seller catch-up gap shrinks', async () => {
    const { handler, handle402, sendProxyRequest } = makeHandler([
      catchUp('500000', '100000'), catchUp('500000', '400000'), ACCEPTED,
    ]);

    expect((await handler.sendRequest(makePeer(), makeRequest())).statusCode).toBe(200);
    expect(handle402).toHaveBeenCalledTimes(2);
    expect(sendProxyRequest).toHaveBeenCalledTimes(3);
  });

  it('returns a buyer error instead of the seller 402 when catch-up stays short', async () => {
    const { handler, handle402, sendProxyRequest } = makeHandler([
      catchUp('500000', '100000'), catchUp('500000', '300000'), catchUp('500000', '450000'),
    ]);

    const result = await handler.sendRequest(makePeer(), makeRequest());
    // Retryable: the channel is fine and the next attempt usually succeeds.
    expect(result.statusCode).toBe(503);
    expect(result.headers['retry-after']).toBe('2');
    const body = Buffer.from(result.body).toString();
    expect(JSON.parse(body)).toMatchObject({ error: { type: 'payment_negotiation_failed' } });
    expect(body).not.toContain('requiredCumulativeAmount');
    expect(handle402).toHaveBeenCalledTimes(2);
    expect(sendProxyRequest).toHaveBeenCalledTimes(3);
  });

  it('returns the buyer error without repeating a catch-up that made no progress', async () => {
    const { handler, handle402, sendProxyRequest } = makeHandler([
      catchUp('500000', '100000'), catchUp('600000', '100000'),
    ]);

    const result = await handler.sendRequest(makePeer(), makeRequest());
    expect(result.statusCode).toBe(503);
    expect(Buffer.from(result.body).toString()).not.toContain('requiredCumulativeAmount');
    expect(handle402).toHaveBeenCalledOnce();
    expect(sendProxyRequest).toHaveBeenCalledTimes(2);
  });

  it('pays a 402 that repeats the amounts of one about another channel, for which nothing was paid', async () => {
    const { handler, handle402, sendProxyRequest } = makeHandler([
      catchUp('500000', '100000'), catchUp('500000', '100000'), ACCEPTED,
    ]);
    handle402.mockResolvedValueOnce({ action: 'retry', otherChannel: true } as never);

    expect((await handler.sendRequest(makePeer(), makeRequest())).statusCode).toBe(200);
    expect(handle402).toHaveBeenCalledTimes(2);
    expect(sendProxyRequest).toHaveBeenCalledTimes(3);
  });

  it('gives up on a seller that keeps answering about another channel', async () => {
    const { handler, handle402, sendProxyRequest } = makeHandler([catchUp('500000', '100000')]);
    handle402.mockResolvedValue({ action: 'retry', otherChannel: true } as never);

    expect((await handler.sendRequest(makePeer(), makeRequest())).statusCode).toBe(503);
    expect(handle402).toHaveBeenCalledTimes(2);
    expect(sendProxyRequest).toHaveBeenCalledTimes(3);
  });

  it('keeps catching up while the seller accepts more, even when other requests widen the gap', async () => {
    const { handler, handle402, sendProxyRequest } = makeHandler([
      catchUp('500000', '100000'), catchUp('700000', '250000'), ACCEPTED,
    ]);

    const result = await handler.sendRequest(makePeer(), makeRequest());
    expect(result.statusCode).toBe(200);
    expect(handle402).toHaveBeenCalledTimes(2);
    expect(sendProxyRequest).toHaveBeenCalledTimes(3);
  });

  it('does not negotiate for a client-provided spending authorization', async () => {
    const { handler, handle402 } = makeHandler([PAYMENT_REQUIRED]);

    expect((await handler.sendRequest(makePeer(), makeRequest({ 'x-antseed-spending-auth': 'client-signed' }))).statusCode).toBe(402);
    expect(handle402).not.toHaveBeenCalled();
  });
});

describe('BuyerRequestHandler free allowance on a priced service', () => {

  it('expects no charge for a response the seller covered from the allowance', async () => {
    const covered = { ...response(200, { ok: true }), headers: { 'content-type': 'application/json', 'X-Antseed-Free-Tier': 'covered' } };
    const { handler, negotiator } = makeHandler([covered]);
    expect((await handler.sendRequest(chatPeer(), chatRequest())).statusCode).toBe(200);
    expect(negotiator.estimateCostFromResponse).not.toHaveBeenCalled();
    expect(negotiator.bpm.releaseRequestCoverage).toHaveBeenCalledWith(chatPeer().peerId, 'chat-request');
    expect(negotiator.bpm.releaseRequestCoverage.mock.invocationCallOrder[0])
      .toBeLessThan(negotiator.bpm.markRequestCovered.mock.invocationCallOrder[0]!);
    expect(negotiator.bpm.markRequestCovered).toHaveBeenCalledWith(chatPeer().peerId, 'chat-request');
  });

  it('expects the listed price for any other paid response', async () => {
    const { handler, negotiator } = makeHandler([response(200, { ok: true })]);
    await handler.sendRequest(chatPeer(), chatRequest());
    expect(negotiator.estimateCostFromResponse).toHaveBeenCalledOnce();
  });
});

describe('BuyerRequestHandler payment demand on a route chosen as free', () => {
  const peer = (extra: Partial<BuyerPeerView> = {}): BuyerPeerView => ({
    peerId: toPeerId('5'.repeat(40)),
    providers: ['openai'],
    ...extra,
  } as BuyerPeerView);
  const request = (path: string, body: unknown): SerializedHttpRequest => ({
    requestId: 'route-price-request',
    method: 'POST',
    path,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify(body)),
  });
  const chat = () => request('/v1/chat/completions', { model: 'k3', messages: [] });
  const sellerWantsPayment = response(402, { error: 'payment_required', minBudgetPerRequest: '10000', suggestedAmount: '1000000', inputUsdPerMillion: 3, outputUsdPerMillion: 15 });
  const ZERO = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
  const PER_IMAGE = { version: 1 as const, components: [{ unit: 'output_images' as const, priceUsd: 0.04 }] };

  it('refuses a payment demand on a route announced as free, without negotiating', async () => {
    for (const freePeer of [
      peer({ providerPricing: { openai: { defaults: ZERO } } }),
      peer({ providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { k3: ZERO } } } }),
      peer({ defaultInputUsdPerMillion: 0, defaultOutputUsdPerMillion: 0 }),
    ]) {
      const { handler, handle402, sendProxyRequest } = makeHandler([sellerWantsPayment, response(200, { ok: true })]);
      // A path no standard adapter reshapes, so the buyer's own body comes back as written.
      const answer = await handler.sendRequest(freePeer, request('/custom/generate', { model: 'k3' }));
      expect(answer.statusCode).toBe(409);
      expect(JSON.parse(Buffer.from(answer.body).toString())).toMatchObject({ error: 'payment_negotiation_failed', reason: 'price_mismatch' });
      // Nothing is negotiated (so nothing is opened or signed) and the request is not sent again.
      expect(handle402).not.toHaveBeenCalled();
      expect(sendProxyRequest).toHaveBeenCalledOnce();
    }
  });

  it('shapes the refusal like any other peer fault for a model API', async () => {
    const { handler } = makeHandler([sellerWantsPayment]);
    const answer = await handler.sendRequest(peer({ providerPricing: { openai: { defaults: ZERO } } }), chat());
    expect(answer.statusCode).toBe(409);
    expect(JSON.parse(Buffer.from(answer.body).toString()).error).toMatchObject({
      type: 'payment_negotiation_failed',
      antseed_fault: 'peer',
      peer_status: 409,
    });
  });

  it('still negotiates on a paid route: token prices, a cached-input price alone, or a per-image price with zero token prices', async () => {
    const images = {
      providerServiceApiProtocols: { openai: { services: { 'image-model': ['openai-images'] } } },
      providerServiceUnitBillingModels: { openai: { services: { 'image-model': { 'openai-images': PER_IMAGE } } } },
    } as Partial<BuyerPeerView>;
    const imageRequest = request('/v1/images/generations', { model: 'image-model', prompt: 'a cube', n: 1 });
    for (const [paidPeer, paidRequest] of [
      [peer({ providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } }), chat()],
      [peer({ providerPricing: { openai: { defaults: { ...ZERO, cachedInputUsdPerMillion: 0.75 } } } }), chat()],
      [peer({ defaultInputUsdPerMillion: 1, defaultOutputUsdPerMillion: 2 }), chat()],
      // Zero token prices, paid per image.
      [peer({ providerPricing: { openai: { defaults: ZERO } }, ...images }), imageRequest],
      // No token price at all, paid per image.
      [peer(images), imageRequest],
    ] as const) {
      const { handler, handle402, sendProxyRequest } = makeHandler([sellerWantsPayment, response(200, { ok: true })]);
      expect((await handler.sendRequest(paidPeer, paidRequest)).statusCode).toBe(200);
      expect(handle402).toHaveBeenCalledOnce();
      expect(sendProxyRequest).toHaveBeenCalledTimes(2);
    }
  });

  it('still negotiates a payment demand on a retrieve of a paid video job', async () => {
    const { handler, handle402, sendProxyRequest } = makeHandler([PAYMENT_REQUIRED, ACCEPTED]);
    const retrieve: SerializedHttpRequest = {
      ...makeRequest({ 'x-antseed-service': 'video-model' }),
      path: '/api/v1/video/retrieve',
      body: Buffer.from(JSON.stringify({ model: 'video-model', queue_id: 'job' })),
    };
    expect((await handler.sendRequest(makePeer(), retrieve)).statusCode).toBe(200);
    expect(handle402).toHaveBeenCalledOnce();
    expect(sendProxyRequest).toHaveBeenCalledTimes(2);
  });
});

describe('BuyerRequestHandler free-tier delegations', () => {
  it('sends the node’s own delegations and drops any copy a client set', async () => {
    const { handler, sendProxyRequest } = makeHandler([ACCEPTED], () => 'node-delegations');
    await handler.sendRequest(makePeer(), makeRequest({ 'X-Antseed-Free-Tier-Delegations': 'client-copy' }));
    const sent = sendProxyRequest.mock.calls[0]![0].headers;
    expect(Object.entries(sent).filter(([name]) => name.toLowerCase() === 'x-antseed-free-tier-delegations'))
      .toEqual([['x-antseed-free-tier-delegations', 'node-delegations']]);
  });

  it('sends no delegations header when the node has none', async () => {
    const { handler, sendProxyRequest } = makeHandler([ACCEPTED], () => null);
    await handler.sendRequest(makePeer(), makeRequest({ 'x-antseed-free-tier-delegations': 'client-copy' }));
    expect(Object.keys(sendProxyRequest.mock.calls[0]![0].headers)).not.toContain('x-antseed-free-tier-delegations');
  });
});

describe('BuyerRequestHandler provider binding', () => {
  it('names the provider it bills the request under', async () => {
    const { handler, sendProxyRequest } = makeHandler([ACCEPTED]);
    await handler.sendRequest(makePeer(), makeRequest());
    expect(sendProxyRequest.mock.calls[0]![0].headers['x-antseed-provider']).toBe('venice');
  });

  it('keeps a provider the client named', async () => {
    const { handler, sendProxyRequest } = makeHandler([ACCEPTED]);
    await handler.sendRequest(makePeer(), makeRequest({ 'X-Antseed-Provider': 'venice' }));
    const sent = sendProxyRequest.mock.calls[0]![0].headers;
    expect(Object.entries(sent).filter(([name]) => name.toLowerCase() === 'x-antseed-provider')).toEqual([['X-Antseed-Provider', 'venice']]);
  });
});

describe('BuyerRequestHandler response receipts', () => {
  it('attributes a receipt to the peer the request went to, not the peer the receipt names', async () => {
    const request = makeRequest({ 'x-antseed-provider': 'venice' });
    const other = toPeerId('6'.repeat(40));
    const receipt = {
      version: 1 as const,
      requestId: request.requestId,
      buyerPeerId: '4'.repeat(40),
      sellerPeerId: other,
      advertisedService: 'other-model',
      provider: 'venice',
      statusCode: 200,
      requestHash: hashRequest(request),
      responseHash: 'f'.repeat(64),
      responseStartedAt: 1,
      responseCompletedAt: 2,
      signature: '00',
    };
    const inserted: Array<{ record: StoredResponseAuth; context?: ResponseAuthContext }> = [];
    const connection = { state: ConnectionState.Connected, send: vi.fn(), on: vi.fn(), off: vi.fn() };
    const handler = new BuyerRequestHandler({}, {
      localPeerId: toPeerId('4'.repeat(40)),
      negotiator: { getOrCreatePaymentMux: vi.fn(() => ({})), trackRequestBillingContext: vi.fn(), estimateCostFromResponse: vi.fn(), bpm: makeBpm() } as never,
      verificationStorage: { insertResponseAuth: (record, context) => { inserted.push({ record, context }); } },
      verificationSampler: null,
      getConnection: async () => connection as never,
      getMux: () => ({
        sendProxyRequest: (_req: SerializedHttpRequest, onResponse: (value: SerializedHttpResponse, metadata: { streamingStart: boolean }) => void) =>
          onResponse(ACCEPTED, { streamingStart: false }),
        cancelProxyRequest: vi.fn(),
      } as never),
      getVerificationMux: () => ({ waitForResponseAuth: vi.fn(async () => receipt) } as never),
      registerPaymentMux: vi.fn(),
    });

    const peer = { ...makePeer(), capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1] };
    await handler.sendRequest(peer, request);
    await vi.waitFor(() => expect(inserted).toHaveLength(1));

    expect(inserted[0]!.record.verified).toBe(false);
    expect(inserted[0]!.record.verificationError).toBe('response_hash_mismatch');
    // The stored receipt keeps what the seller claimed; the context says who actually answered.
    expect(inserted[0]!.record.sellerPeerId).toBe(other);
    expect(inserted[0]!.context).toEqual({ sellerPeerId: peer.peerId, requestedService: 'video-model' });
  });
});

describe('stripPeerControlledResponseHeaders', () => {
  it('drops a seller copy of every buyer-only header, in any letter case', () => {
    const response = {
      requestId: 'r',
      statusCode: 200,
      headers: { 'content-type': 'application/json', 'X-Antseed-Video-Price-Usdc': '1', 'x-antseed-video-job-retired': '1', 'X-Antseed-Video-Delivered': '1', 'X-AntSeed-Fault-Attribution': 'buyer' },
      body: new Uint8Array(),
    };
    expect(stripPeerControlledResponseHeaders(response).headers).toEqual({ 'content-type': 'application/json' });
  });
});

describe('selectBillingRoute', () => {
  const chatRequest = (): SerializedHttpRequest => ({
    requestId: 'chat', method: 'POST', path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ model: 'video-model', messages: [] })),
  });

  it('prefers a provider whose self health check passes', () => {
    const peer: BuyerPeerView = {
      peerId: toPeerId('5'.repeat(40)),
      providers: ['a', 'b'],
      providerPricing: {
        a: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { 'video-model': {} } },
        b: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { 'video-model': {} } },
      },
      providerServiceHealth: { a: { services: { 'video-model': { status: 'failing' } } } },
    };
    expect(selectBillingRoute(peer, chatRequest(), 'video-model')?.provider).toBe('b');
  });

  it('keeps video requests on the first provider serving the protocol, so retrieves reach the job', () => {
    const peer = makePeer();
    peer.providers = ['venice', 'backup'];
    peer.providerServiceApiProtocols = { ...peer.providerServiceApiProtocols, backup: { services: { 'video-model': ['venice-video'] } } };
    peer.providerServiceUnitBillingModels = { ...peer.providerServiceUnitBillingModels, backup: { services: { 'video-model': { 'venice-video': VIDEO_MODEL } } } };
    peer.providerServiceHealth = { venice: { services: { 'video-model': { status: 'failing', reason: 'out_of_credit' } } } };
    const retrieve: SerializedHttpRequest = {
      ...makeRequest({ 'x-antseed-service': 'video-model' }),
      path: '/api/v1/video/retrieve',
      body: Buffer.from(JSON.stringify({ model: 'video-model', queue_id: 'job' })),
    };
    expect(selectBillingRoute(peer, makeRequest(), 'video-model')?.provider).toBe('venice');
    expect(selectBillingRoute(peer, retrieve, 'video-model')?.provider).toBe('venice');
  });

  it('keeps a failing video provider over a healthy one that cannot serve the video protocol', () => {
    const peer = makePeer();
    peer.providers = ['venice', 'chat'];
    peer.providerServiceApiProtocols = { ...peer.providerServiceApiProtocols, chat: { services: { 'video-model': ['openai-chat-completions'] } } };
    peer.providerServiceHealth = { venice: { services: { 'video-model': { status: 'failing', reason: 'timeout' } } } };
    const route = selectBillingRoute(peer, makeRequest(), 'video-model');
    expect(route?.provider).toBe('venice');
    expect(route?.unitModel).toEqual(VIDEO_MODEL);
  });

});

describe('isRouteFreeByPrice and isRequestFreeByPrice', () => {
  it('checks token pricing and protocol-scoped unit models independent of protocol order', () => {
    const peer: BuyerPeerView = {
      peerId: toPeerId('7'.repeat(40)),
      providers: ['openai'],
      providerPricing: {
        openai: {
          defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
          services: {
            'img-paid': { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
            'org/img-paid': { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
          },
        },
      },
      providerServiceApiProtocols: {
        openai: {
          services: {
            'multi-svc': ['openai-audio-speech', 'openai-chat-completions'],
            'speech-no-unit': ['openai-audio-speech'],
            'img-paid': ['openai-images'],
            'org/img-paid': ['openai-images'],
          },
        },
      },
      providerServiceUnitBillingModels: {
        openai: {
          services: {
            'multi-svc': { 'openai-audio-speech': { version: 1, components: [{ unit: 'input_characters', priceUsd: 0.00003 }] } },
            'img-paid': { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0.04 }] } },
            'org/img-paid': { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0 }] } },
          },
        },
      },
    };

    expect(isRouteFreeByPrice(peer, 'openai', 'multi-svc', 'openai-chat-completions')).toBe(true);
    expect(isRouteFreeByPrice(peer, 'openai', 'multi-svc', 'openai-audio-speech')).toBe(false);
    expect(isRouteFreeByPrice(peer, 'openai', 'speech-no-unit', 'openai-audio-speech')).toBe(true);

    // Multipart edit naming the paid alias stays classified as paid even if a free alias exists.
    const boundary = '----antseed';
    const multipartBody = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\nimg-paid\r\n--${boundary}--\r\n`,
      'utf8',
    );
    expect(isRequestFreeByPrice(peer, {
      requestId: 'mp-1',
      method: 'POST',
      path: '/v1/images/edits',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'x-antseed-provider': 'openai' },
      body: multipartBody,
    })).toBe(false);

    // Service-only JSON naming the paid alias stays classified as paid.
    expect(isRequestFreeByPrice(peer, {
      requestId: 'svc-1',
      method: 'POST',
      path: '/v1/images/generations',
      headers: { 'content-type': 'application/json', 'x-antseed-provider': 'openai' },
      body: Buffer.from(JSON.stringify({ service: 'img-paid', prompt: 'An ant' })),
    })).toBe(false);

    // External spending authorization is never free-by-price, even when the route itself is free.
    expect(isRequestFreeByPrice(peer, {
      requestId: 'ext-auth-1',
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        'content-type': 'application/json',
        'x-antseed-provider': 'openai',
        'x-antseed-spending-auth': 'signed-auth-payload',
      },
      body: Buffer.from(JSON.stringify({ model: 'multi-svc', messages: [] })),
    })).toBe(false);

    // Missing token pricing on an image route is NOT free (buyer-core enters paid negotiation).
    const unknownTokenImagePeer: BuyerPeerView = {
      peerId: toPeerId('8'.repeat(40)),
      providers: ['openai'],
      providerServiceApiProtocols: { openai: { services: { 'img-free': ['openai-images'] } } },
      providerServiceUnitBillingModels: {
        openai: { services: { 'img-free': { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0 }] } } } },
      },
    };
    expect(isRouteFreeByPrice(unknownTokenImagePeer, 'openai', 'img-free', 'openai-images')).toBe(false);
  });

  it('prefers the exact advertised provider key and resolves case-insensitive lookups against providers advertising the service', () => {
    const peer: BuyerPeerView = {
      peerId: toPeerId('9'.repeat(40)),
      providers: ['OpenAI', 'openai'],
      providerPricing: {
        OpenAI: { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 5 } },
        openai: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
      },
      providerServiceApiProtocols: {
        OpenAI: { services: { 'paid-model': ['openai-chat-completions'] } },
        openai: { services: { 'free-model': ['openai-chat-completions'] } },
      },
    };
    expect(isRouteFreeByPrice(peer, 'openai', 'free-model', 'openai-chat-completions')).toBe(true);
    expect(isRouteFreeByPrice(peer, 'OPENAI', 'free-model', 'openai-chat-completions')).toBe(true);
    expect(isRouteFreeByPrice(peer, 'OpenAI', 'paid-model', 'openai-chat-completions')).toBe(false);
  });

  it('requires an advertised unit billing model for free native-video routes', () => {
    const peer: BuyerPeerView = {
      peerId: toPeerId('a'.repeat(40)),
      providers: ['venice'],
      providerPricing: { venice: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } },
      providerServiceApiProtocols: {
        venice: { services: { 'video-no-unit': ['venice-video'], 'video-free': ['venice-video'] } },
      },
      providerServiceUnitBillingModels: {
        venice: {
          services: {
            'video-free': { 'venice-video': { version: 1, components: [{ unit: 'video_generations', priceUsd: 0 }] } },
          },
        },
      },
    };
    expect(isRouteFreeByPrice(peer, 'venice', 'video-no-unit', 'venice-video')).toBe(false);
    expect(isRouteFreeByPrice(peer, 'venice', 'video-free', 'venice-video')).toBe(true);
  });
});

describe('BuyerRequestHandler seller timing', () => {
  // Time moves only when a test moves it, so each start time is exact.
  beforeEach(() => { vi.useFakeTimers({ now: 10_000 }); });
  afterEach(() => { vi.useRealTimers(); });

  const ok = response(200, { ok: true });
  const sellerWantsPayment = response(402, { error: 'payment_required', minBudgetPerRequest: '10000', suggestedAmount: '1000000' });
  /** Answers after `ms`, as a seller that takes that long. */
  const after = (ms: number, value: SerializedHttpResponse) => (_request: SerializedHttpRequest, onResponse: ProxyAnswer) => {
    setTimeout(() => onResponse(value, { streamingStart: false }), ms);
  };

  async function send(handler: BuyerRequestHandler, peer: BuyerPeerView, request: SerializedHttpRequest, starts: Array<number | null>) {
    const sent = handler.sendRequest(peer, request, undefined, { onSellerStart: (at) => starts.push(at) });
    await vi.advanceTimersByTimeAsync(30_000);
    return sent;
  }

  it('times a request that opens a channel from the attempt the seller answered, not from the 402 before it', async () => {
    const { handler, handle402, sendProxyRequest } = makeHandler([]);
    sendProxyRequest
      .mockImplementationOnce(after(50, sellerWantsPayment))
      .mockImplementationOnce(after(1_000, ok));
    // Opening the channel: sign the reserve, then wait for the seller to lock it on-chain.
    handle402.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve({ action: 'retry' }), 6_000)));
    const starts: Array<number | null> = [];

    expect((await send(handler, chatPeer(), chatRequest(), starts)).statusCode).toBe(200);

    // Sent at 10 000; the 402 came back at 10 050 and the opening took 6 s.
    expect(starts).toEqual([10_000, 16_050]);
  });

  it('times a request the buyer owes nothing for from its send', async () => {
    const { handler, sendProxyRequest } = makeHandler([]);
    sendProxyRequest.mockImplementation(after(1_000, ok));
    const starts: Array<number | null> = [];

    await send(handler, chatPeer(), chatRequest(), starts);
    expect(starts).toEqual([10_000]);
  });

  it('does not time a request sent while the opening reserve is still pending, and times the next one', async () => {
    const { handler, negotiator, sendProxyRequest } = makeHandler([]);
    sendProxyRequest.mockImplementation(after(1_000, ok));
    negotiator.bpm.isOpeningReservePending.mockReturnValueOnce(true);
    const starts: Array<number | null> = [];

    await send(handler, chatPeer(), chatRequest('first'), starts);
    const secondSentAt = Date.now();
    await send(handler, chatPeer(), chatRequest('second'), starts);

    expect(starts).toEqual([null, secondSentAt]);
    expect(negotiator.bpm.isOpeningReservePending).toHaveBeenCalledWith(chatPeer().peerId);
  });

  it('times a free seller from when the request went out, whatever the buyer owes others', async () => {
    const free = chatPeer({ inputUsdPerMillion: 0, outputUsdPerMillion: 0 });
    const { handler, negotiator, sendProxyRequest } = makeHandler([]);
    sendProxyRequest.mockImplementation(after(1_000, ok));
    negotiator.bpm.isOpeningReservePending.mockReturnValue(true);
    // Setting up the free-usage channel before the request is not the seller's time either.
    negotiator.prepareFreeUsageOpen.mockImplementation(() => new Promise<void>((resolve) => setTimeout(resolve, 2_000)));
    const starts: Array<number | null> = [];

    expect((await send(handler, free, chatRequest(), starts)).statusCode).toBe(200);
    expect(starts).toEqual([12_000]);
  });

  it('tells the caller when it starts negotiating a 402, before the retry, and not for a plain answer', async () => {
    const { handler, handle402, sendProxyRequest } = makeHandler([]);
    sendProxyRequest
      .mockImplementationOnce(after(50, sellerWantsPayment))
      .mockImplementationOnce(after(1_000, ok));
    handle402.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve({ action: 'retry' }), 6_000)));
    const events: string[] = [];
    const sent = handler.sendRequest(chatPeer(), chatRequest(), undefined, {
      onSellerStart: (at) => events.push(`send ${at}`),
      onPaymentWait: () => events.push(`payment ${Date.now()}`),
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await sent).statusCode).toBe(200);
    expect(events).toEqual(['send 10000', 'payment 10050', 'send 16050']);

    const plain = makeHandler([]);
    plain.sendProxyRequest.mockImplementation(after(1_000, ok));
    const onPaymentWait = vi.fn();
    const answered = plain.handler.sendRequest(chatPeer(), chatRequest('plain'), undefined, { onPaymentWait });
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await answered).statusCode).toBe(200);
    expect(onPaymentWait).not.toHaveBeenCalled();
  });

  it('negotiates nothing when the payment-wait callback aborts the request', async () => {
    const { handler, handle402, sendProxyRequest } = makeHandler([]);
    sendProxyRequest.mockImplementation(after(50, sellerWantsPayment));
    const controller = new AbortController();
    const failed = handler.sendRequest(chatPeer(), chatRequest(), undefined, {
      signal: controller.signal,
      onPaymentWait: () => controller.abort(),
    }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(String(await failed)).toMatch(/aborted/);
    expect(handle402).not.toHaveBeenCalled();
    expect(sendProxyRequest).toHaveBeenCalledOnce();
  });

  it('still sends a request when reading the payment state for its timing throws, and does not time it', async () => {
    const { handler, negotiator, sendProxyRequest } = makeHandler([]);
    sendProxyRequest.mockImplementation(after(1_000, ok));
    negotiator.bpm.isOpeningReservePending.mockImplementation(() => { throw new Error('store read failed'); });
    const starts: Array<number | null> = [];

    expect((await send(handler, chatPeer(), chatRequest(), starts)).statusCode).toBe(200);
    expect(sendProxyRequest).toHaveBeenCalledOnce();
    expect(starts).toEqual([null]);
  });

  it('sends nothing when the timing callback aborts the request', async () => {
    const { handler, sendProxyRequest, connection } = makeHandler([]);
    sendProxyRequest.mockImplementation(after(1_000, ok));
    const controller = new AbortController();

    const err = await handler.sendRequest(chatPeer(), chatRequest(), undefined, {
      signal: controller.signal,
      onSellerStart: () => controller.abort(),
    }).catch((e: unknown) => e);

    expect(String(err)).toMatch(/aborted/);
    expect(sendProxyRequest).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(connection.off).toHaveBeenCalledWith('stateChange', expect.any(Function));
  });

  it('rejects with the error of a timing callback that throws, sends nothing and leaves no timer or listener', async () => {
    const { handler, sendProxyRequest, connection } = makeHandler([]);
    sendProxyRequest.mockImplementation(after(1_000, ok));
    const controller = new AbortController();
    const removeListener = vi.spyOn(controller.signal, 'removeEventListener');

    const err = await handler.sendRequest(chatPeer(), chatRequest(), undefined, {
      signal: controller.signal,
      onSellerStart: () => { throw new Error('timing callback failed'); },
    }).catch((e: unknown) => e);

    expect((err as Error).message).toBe('timing callback failed');
    expect(sendProxyRequest).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(connection.off).toHaveBeenCalledWith('stateChange', expect.any(Function));
  });
});

describe('video download limits and permanent video_too_large retirement', () => {
  const retrieveRequest = (): SerializedHttpRequest => ({
    requestId: 'retrieve-1',
    method: 'POST',
    path: '/api/v1/video/retrieve',
    headers: {
      'content-type': 'application/json',
      'x-antseed-service': 'video-model',
      'x-antseed-provider': 'venice',
      [VIDEO_DOWNLOAD_STREAM_HEADER]: VIDEO_DOWNLOAD_STREAM_VERSION,
    },
    body: Buffer.from(JSON.stringify({ model: 'video-model', queue_id: 'job-1' })),
  });

  it('calls recordVideoFailed on permanent seller-side 413 video_too_large, but not when only buyer limit was lower', async () => {
    const permanent = response(413, {
      error: { code: VIDEO_TOO_LARGE_CODE, message: 'exceeds seller limit', bytes: 600_000_000, max_bytes: 536_870_912, seller_max_bytes: 536_870_912 },
      retryable: false,
    });
    expect(videoJobEndedWithoutVideo(permanent)).toBe(true);

    const permanentRun = makeHandler([permanent]);
    const res1 = await permanentRun.handler.sendRequest(makePeer(), retrieveRequest());
    expect(res1.statusCode).toBe(413);
    expect(permanentRun.negotiator.bpm.recordVideoFailed).toHaveBeenCalledWith(makePeer().peerId, 'venice-video', 'job-1');

    const buyerLimited = response(413, {
      error: { code: VIDEO_TOO_LARGE_CODE, message: 'exceeds buyer limit', bytes: 100_000_000, max_bytes: 67_108_864, seller_max_bytes: 536_870_912 },
      retryable: false,
    });
    expect(videoJobEndedWithoutVideo(buyerLimited)).toBe(false);

    const buyerLimitedRun = makeHandler([buyerLimited]);
    const res2 = await buyerLimitedRun.handler.sendRequest(makePeer(), retrieveRequest());
    expect(res2.statusCode).toBe(413);
    expect(buyerLimitedRun.negotiator.bpm.recordVideoFailed).not.toHaveBeenCalled();
  });

  it('threads maxVideoDownloadBytes into createStreamingResponseHash on video downloads', async () => {
    const cancelProxyRequest = vi.fn();
    const sendProxyRequest = vi.fn((_request: SerializedHttpRequest, onResponse: ProxyAnswer) => {
      onResponse({
        requestId: 'retrieve-1',
        statusCode: 200,
        headers: {
          'content-type': 'video/mp4',
          'content-length': '2048',
          'x-antseed-streaming': '1',
          [VIDEO_DOWNLOAD_STREAM_HEADER]: VIDEO_DOWNLOAD_STREAM_VERSION,
        },
        body: new Uint8Array(0),
      }, { streamingStart: true });
    });
    const connection = { state: ConnectionState.Connected, send: vi.fn(), on: vi.fn(), off: vi.fn(), channelBinding: null };
    const handler = new BuyerRequestHandler({ maxVideoDownloadBytes: 1024 }, {
      localPeerId: toPeerId('4'.repeat(40)),
      negotiator: null,
      verificationStorage: null,
      verificationSampler: null,
      getConnection: async () => connection as never,
      getMux: () => ({ sendProxyRequest, cancelProxyRequest, activeRequestCount: () => 1 } as never),
      getVerificationMux: () => ({ waitForResponseAuth: vi.fn(() => new Promise(() => {})) } as never),
      registerPaymentMux: vi.fn(),
    });

    const onResponseStart = vi.fn();
    await expect(handler.sendRequest(makePeer(), retrieveRequest(), {
      onResponseStart,
      onResponseChunk: () => {},
    })).rejects.toThrow('Invalid video content length');
    expect(onResponseStart).not.toHaveBeenCalled();
    expect(cancelProxyRequest).toHaveBeenCalledWith('retrieve-1');
  });

  it('preserves the callbacks object as `this` for method-style video download callbacks', async () => {
    const cancelProxyRequest = vi.fn();
    const part1 = new Uint8Array([0x00, 0x00, 0x00, 0x18]);
    const part2 = new Uint8Array([0x66, 0x74, 0x79, 0x70]);
    const sendProxyRequest = vi.fn((
      request: SerializedHttpRequest,
      onResponse: ProxyAnswer,
      onChunk: Parameters<ProxyMux['sendProxyRequest']>[2],
    ) => {
      onResponse({
        requestId: request.requestId,
        statusCode: 200,
        headers: {
          'content-type': 'video/mp4',
          'content-length': String(part1.length + part2.length),
          [ANTSEED_STREAMING_RESPONSE_HEADER]: '1',
          [VIDEO_DOWNLOAD_STREAM_HEADER]: VIDEO_DOWNLOAD_STREAM_VERSION,
        },
        body: new Uint8Array(0),
      }, { streamingStart: true });
      void (async () => {
        await onChunk({ requestId: request.requestId, data: part1, done: false });
        await onChunk({ requestId: request.requestId, data: part2, done: true });
      })();
    });
    const connection = { state: ConnectionState.Connected, send: vi.fn(), on: vi.fn(), off: vi.fn(), channelBinding: null };
    const handler = new BuyerRequestHandler({}, {
      localPeerId: toPeerId('4'.repeat(40)),
      negotiator: null,
      verificationStorage: null,
      verificationSampler: null,
      getConnection: async () => connection as never,
      getMux: () => ({ sendProxyRequest, cancelProxyRequest, activeRequestCount: () => 1 } as never),
      getVerificationMux: () => ({ waitForResponseAuth: vi.fn(() => new Promise(() => {})) } as never),
      registerPaymentMux: vi.fn(),
    });

    const callbacks = {
      startReceivers: [] as unknown[],
      chunkReceivers: [] as unknown[],
      received: [] as Uint8Array[],
      onResponseStart() {
        this.startReceivers.push(this);
      },
      async onResponseChunk(chunk: SerializedHttpResponseChunk) {
        this.chunkReceivers.push(this);
        this.received.push(chunk.data);
      },
    };

    const res = await handler.sendRequest(makePeer(), retrieveRequest(), callbacks);
    expect(res.statusCode).toBe(200);
    expect(res.streamedBody?.byteLength).toBe(part1.length + part2.length);
    expect(callbacks.startReceivers).toEqual([callbacks]);
    expect(callbacks.chunkReceivers).toEqual([callbacks, callbacks]);
    expect(callbacks.received).toEqual([part1, part2]);
    expect(cancelProxyRequest).not.toHaveBeenCalled();
  });
});

describe('BuyerRequestHandler streaming buffer accumulation and limits', () => {
  const encoder = new TextEncoder();

  function makeStreamingHarness(options: {
    maxStreamBufferBytes?: number;
    verificationStorage?: { insertResponseAuth: (record: StoredResponseAuth, context?: ResponseAuthContext) => void } | null;
    waitForResponseAuth?: () => Promise<StoredResponseAuth>;
    workerE2E?: WorkerE2EClient | null;
    negotiator?: unknown;
  }) {
    let onResponse: ProxyAnswer | null = null;
    let onChunk: ((chunk: SerializedHttpResponseChunk) => void | Promise<void>) | null = null;
    let resolveRegistered: (() => void) | null = null;
    const registered = new Promise<void>((resolve) => { resolveRegistered = resolve; });
    const cancelProxyRequest = vi.fn();
    const sendProxyRequest = vi.fn((
      _request: SerializedHttpRequest,
      responseHandler: ProxyAnswer,
      chunkHandler: (chunk: SerializedHttpResponseChunk) => void | Promise<void>,
    ) => {
      onResponse = responseHandler;
      onChunk = chunkHandler;
      resolveRegistered?.();
    });
    const connection = { state: ConnectionState.Connected, send: vi.fn(), on: vi.fn(), off: vi.fn(), channelBinding: null };
    const waitForResponseAuth = options.waitForResponseAuth ?? vi.fn(() => new Promise<never>(() => {}));
    const handler = new BuyerRequestHandler(
      { maxStreamBufferBytes: options.maxStreamBufferBytes, maxStreamDurationMs: 60_000 },
      {
        localPeerId: toPeerId('4'.repeat(40)),
        negotiator: (options.negotiator ?? null) as never,
        verificationStorage: options.verificationStorage ?? null,
        verificationSampler: null,
        getConnection: async () => connection as never,
        getMux: () => ({ sendProxyRequest, cancelProxyRequest, activeRequestCount: () => 1 } as never),
        getVerificationMux: () => ({ waitForResponseAuth } as never),
        registerPaymentMux: vi.fn(),
        ...(options.workerE2E ? { workerE2E: options.workerE2E } : {}),
      },
    );
    const emitStart = (
      requestId: string,
      statusCode = 200,
      headers: Record<string, string> = { 'content-type': 'text/event-stream' },
      body: Uint8Array = new Uint8Array(0),
    ) => {
      onResponse!({
        requestId,
        statusCode,
        headers: {
          [ANTSEED_STREAMING_RESPONSE_HEADER]: '1',
          ...headers,
        },
        body,
      }, { streamingStart: true });
    };
    const emitChunk = (chunk: SerializedHttpResponseChunk) => onChunk!(chunk);
    return { handler, cancelProxyRequest, waitUntilRegistered: () => registered, emitStart, emitChunk };
  }

  it.each([
    { label: 'SSE', headers: { 'content-type': 'text/event-stream' } },
    { label: 'typeless SSE', headers: {} },
    { label: 'JSON', headers: { 'content-type': 'application/json' } },
    { label: 'binary image', headers: { 'content-type': 'image/png' } },
  ])('fails closed on buffered (non-callback) $label streams exceeding maxStreamBufferBytes', async ({ headers }) => {
    const { handler, cancelProxyRequest, waitUntilRegistered, emitStart, emitChunk } = makeStreamingHarness({
      maxStreamBufferBytes: 128,
    });
    const req = chatRequest('buffered-overflow');
    const pending = handler.sendRequest(chatPeer({ inputUsdPerMillion: 0, outputUsdPerMillion: 0 }), req);
    await waitUntilRegistered();

    emitStart(req.requestId, 200, headers);
    await emitChunk({ requestId: req.requestId, data: new Uint8Array(100), done: false });
    await emitChunk({ requestId: req.requestId, data: new Uint8Array(29), done: true });

    const err = await pending.catch((e: unknown) => e);
    expect(faultCodeOf(err)).toBe('buyer-stream-limit');
    expect(cancelProxyRequest).toHaveBeenCalledWith(req.requestId);
  });

  it('fails closed on HTTP >= 400 error streams exceeding maxStreamBufferBytes even when onResponseChunk is set', async () => {
    const { handler, cancelProxyRequest, waitUntilRegistered, emitStart, emitChunk } = makeStreamingHarness({
      maxStreamBufferBytes: 128,
    });
    const req = chatRequest('error-stream-overflow');
    const onStart = vi.fn();
    const onChunk = vi.fn();
    const pending = handler.sendRequest(chatPeer({ inputUsdPerMillion: 0, outputUsdPerMillion: 0 }), req, {
      onResponseStart: onStart,
      onResponseChunk: onChunk,
    });
    await waitUntilRegistered();

    emitStart(req.requestId, 500, { 'content-type': 'application/json' });
    await emitChunk({ requestId: req.requestId, data: new Uint8Array(100), done: false });
    await emitChunk({ requestId: req.requestId, data: new Uint8Array(29), done: true });

    expect(faultCodeOf(await pending.catch((e: unknown) => e))).toBe('buyer-stream-limit');
    expect(cancelProxyRequest).toHaveBeenCalledWith(req.requestId);
    expect(onStart).not.toHaveBeenCalled();
    expect(onChunk).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'oversized-start',
      statusCode: 200,
      startBody: Uint8Array.from({ length: 101 }, (_, i) => (i + 1) & 0xff),
      chunks: [{ data: new Uint8Array(0), done: true }],
      expectedFault: 'buyer-stream-limit',
      expectedBody: null,
      expectStartCalled: false,
    },
    {
      name: 'exact-start',
      statusCode: 200,
      startBody: Uint8Array.from({ length: 100 }, (_, i) => (i + 1) & 0xff),
      chunks: [{ data: new Uint8Array(0), done: true }],
      expectedFault: null,
      expectedBody: Uint8Array.from({ length: 100 }, (_, i) => (i + 1) & 0xff),
      expectStartCalled: true,
    },
    {
      name: 'exact-start-plus-chunk',
      statusCode: 200,
      startBody: Uint8Array.from({ length: 50 }, (_, i) => (i + 1) & 0xff),
      chunks: [{ data: Uint8Array.from({ length: 50 }, (_, i) => (i + 51) & 0xff), done: true }],
      expectedFault: null,
      expectedBody: Uint8Array.from({ length: 100 }, (_, i) => (i + 1) & 0xff),
      expectStartCalled: true,
    },
    {
      name: 'start-plus-chunk-overflow',
      statusCode: 200,
      startBody: new Uint8Array(60),
      chunks: [{ data: new Uint8Array(40), done: false }, { data: new Uint8Array(1), done: true }],
      expectedFault: 'buyer-stream-limit',
      expectedBody: null,
      expectStartCalled: true,
    },
  ])('enforces streamStartResponse.body budget and preserves opening bytes on buffered streams ($name)', async ({ name, statusCode, startBody, chunks, expectedFault, expectedBody, expectStartCalled }) => {
    const { handler, cancelProxyRequest, waitUntilRegistered, emitStart, emitChunk } = makeStreamingHarness({
      maxStreamBufferBytes: 100,
    });
    const onStart = vi.fn();
    const req = chatRequest(name);
    // Passing onResponseStart without onResponseChunk keeps buffered-stream enforcement active
    // while still notifying start-only callers once an accepted start frame passes validation.
    const pending = handler.sendRequest(chatPeer({ inputUsdPerMillion: 0, outputUsdPerMillion: 0 }), req, {
      onResponseStart: onStart,
    });
    await waitUntilRegistered();
    emitStart(req.requestId, statusCode, { 'content-type': 'text/event-stream' }, startBody);
    expect(onStart).toHaveBeenCalledTimes(expectStartCalled ? 1 : 0);
    if (expectStartCalled) {
      expect(onStart).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode, body: startBody }),
        { streaming: true },
      );
    }
    for (const part of chunks) {
      await emitChunk({ requestId: req.requestId, data: part.data, done: part.done });
    }
    if (expectedFault) {
      expect(faultCodeOf(await pending.catch((e: unknown) => e))).toBe(expectedFault);
      expect(cancelProxyRequest).toHaveBeenCalledWith(req.requestId);
    } else {
      const res = await pending;
      expect(res.statusCode).toBe(statusCode);
      expect(res.body).toEqual(expectedBody);
      expect(cancelProxyRequest).not.toHaveBeenCalled();
    }
    expect(onStart).toHaveBeenCalledTimes(expectStartCalled ? 1 : 0);
  });

  it('preserves opening-frame bytes on buffered HTTP >= 400 error streams even when stream callbacks are set', async () => {
    const { handler, cancelProxyRequest, waitUntilRegistered, emitStart, emitChunk } = makeStreamingHarness({
      maxStreamBufferBytes: 100,
    });
    const startPart = encoder.encode('{"error":{"message":"start-prefix-');
    const chunkPart = encoder.encode('chunk-suffix"}}');
    const onStart = vi.fn();
    const onChunk = vi.fn();
    const req = chatRequest('error-stream-start-plus-chunk');
    const pending = handler.sendRequest(chatPeer({ inputUsdPerMillion: 0, outputUsdPerMillion: 0 }), req, {
      onResponseStart: onStart,
      onResponseChunk: onChunk,
    });
    await waitUntilRegistered();
    emitStart(req.requestId, 500, { 'content-type': 'application/json' }, startPart);
    await emitChunk({ requestId: req.requestId, data: chunkPart, done: true });

    const res = await pending;
    expect(res.statusCode).toBe(500);
    const decoded = JSON.parse(new TextDecoder().decode(res.body)) as { error?: { peer_message?: string } };
    expect(decoded.error?.peer_message).toBe('start-prefix-chunk-suffix');
    expect(cancelProxyRequest).not.toHaveBeenCalled();
    expect(onStart).not.toHaveBeenCalled();
    expect(onChunk).not.toHaveBeenCalled();
  });

  it('keeps opening-frame and chunk body split for live callback consumers', async () => {
    const { handler, cancelProxyRequest, waitUntilRegistered, emitStart, emitChunk } = makeStreamingHarness({
      maxStreamBufferBytes: 100,
    });
    const startBody = Uint8Array.from({ length: 50 }, (_, i) => (i + 1) & 0xff);
    const chunkBody = Uint8Array.from({ length: 50 }, (_, i) => (i + 51) & 0xff);
    const seenStart: Uint8Array[] = [];
    const seenChunks: Uint8Array[] = [];
    const req = chatRequest('live-callback-split');
    const pending = handler.sendRequest(chatPeer({ inputUsdPerMillion: 0, outputUsdPerMillion: 0 }), req, {
      onResponseStart: (start) => { seenStart.push(start.body); },
      onResponseChunk: (chunk) => { seenChunks.push(chunk.data); },
    });
    await waitUntilRegistered();
    emitStart(req.requestId, 200, { 'content-type': 'text/event-stream' }, startBody);
    await emitChunk({ requestId: req.requestId, data: chunkBody, done: true });

    const res = await pending;
    expect(res.statusCode).toBe(200);
    expect(seenStart).toEqual([startBody]);
    expect(seenChunks).toEqual([chunkBody]);
    expect(res.body).toEqual(chunkBody);
    expect(cancelProxyRequest).not.toHaveBeenCalled();
  });

  it('meters a paid live stream from its opening bytes and chunks, and still returns only the chunks', async () => {
    const { negotiator } = makeHandler([]);
    const { handler, waitUntilRegistered, emitStart, emitChunk } = makeStreamingHarness({ negotiator });
    const encoder = new TextEncoder();
    // Anthropic reports input and cache usage in message_start, output usage in a later message_delta.
    const startBody = encoder.encode(
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1000,"cache_read_input_tokens":4000,"output_tokens":1}}}\n\n',
    );
    const chunkBody = encoder.encode(
      'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":20}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
    );
    const wholeStream = Buffer.concat([startBody, chunkBody]).toString('utf8');
    const req = chatRequest('live-paid-metering');
    // The caller may reuse or transfer the opening bytes it got: metering must not read its copy.
    const pending = handler.sendRequest(chatPeer(), req, { onResponseStart: (start) => { start.body.fill(0); }, onResponseChunk: () => {} });
    await waitUntilRegistered();
    emitStart(req.requestId, 200, { 'content-type': 'text/event-stream' }, startBody);
    await emitChunk({ requestId: req.requestId, data: chunkBody, done: true });

    const res = await pending;
    expect(res.body).toEqual(chunkBody);
    expect(negotiator.estimateCostFromResponse).toHaveBeenCalledOnce();
    const metered = negotiator.estimateCostFromResponse.mock.calls[0]![1] as SerializedHttpResponse;
    expect(Buffer.from(metered.body).toString('utf8')).toBe(wholeStream);
  });

  const makeSealedWorkerPeer = (): BuyerPeerView => {
    const sellerWallet = new Wallet(`0x${'22'.repeat(32)}`);
    return {
      peerId: toPeerId(sellerWallet.address.slice(2).toLowerCase()),
      providers: ['colony-pool'],
      providerPricing: { 'colony-pool': { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } },
      capabilities: [WORKER_E2E_CAPABILITY, WORKER_PROOF_CAPABILITY, workerE2EProviderCapability('colony-pool')],
    };
  };

  const makeSealedWorkerE2E = (pushStream: () => Uint8Array): WorkerE2EClient => ({
    failover: false,
    forget: vi.fn(),
    seal: async (_p, request) => ({
      recipients: ['0x' + '9'.repeat(40)],
      recipientKeys: [{ worker: '0x' + '9'.repeat(40), key: '0'.repeat(64) }],
      worker: '0x' + '9'.repeat(40),
      request,
      openBody: (body) => body,
      pushStream,
      verified: true,
      usageConsistent: true,
      usage: { inputTokens: 0n, cachedInputTokens: 0n, outputTokens: 0n },
    }),
  });

  it.each([
    {
      name: 'decrypted plaintext expansion',
      expandedBytes: 600,
      chunks: [{ bytes: 32, done: false }, { bytes: 0, done: true }],
      expectedForwarded: 0,
    },
    {
      name: 'wire bytes without plaintext output',
      expandedBytes: 0,
      chunks: [{ bytes: 200, done: false }, { bytes: 60, done: true }],
      expectedForwarded: 1,
    },
  ])('bounds sealed worker streams on $name even in callback mode', async ({ name, expandedBytes, chunks, expectedForwarded }) => {
    const { handler, cancelProxyRequest, waitUntilRegistered, emitStart, emitChunk } = makeStreamingHarness({
      maxStreamBufferBytes: 256,
      workerE2E: makeSealedWorkerE2E(() => new Uint8Array(expandedBytes)),
    });
    const forwarded: Uint8Array[] = [];
    const req = chatRequest(`sealed-${name}`);
    const pending = handler.sendRequest(makeSealedWorkerPeer(), req, {
      onResponseStart: () => {},
      onResponseChunk: (chunk) => { forwarded.push(chunk.data); },
    });
    await waitUntilRegistered();
    emitStart(req.requestId);
    for (const part of chunks) {
      await emitChunk({ requestId: req.requestId, data: new Uint8Array(part.bytes), done: part.done });
    }
    expect(faultCodeOf(await pending.catch((e: unknown) => e))).toBe('buyer-stream-limit');
    expect(cancelProxyRequest).toHaveBeenCalledWith(req.requestId);
    expect(forwarded).toHaveLength(expectedForwarded);
  });

  it('rejects a duplicate streamingStart frame instead of resetting the stream buffer counter', async () => {
    const { handler, cancelProxyRequest, waitUntilRegistered, emitStart, emitChunk } = makeStreamingHarness({
      maxStreamBufferBytes: 100,
    });
    const req = chatRequest('dup-start');
    const pending = handler.sendRequest(chatPeer({ inputUsdPerMillion: 0, outputUsdPerMillion: 0 }), req);
    await waitUntilRegistered();

    emitStart(req.requestId);
    await emitChunk({ requestId: req.requestId, data: new Uint8Array(80), done: false });
    emitStart(req.requestId);
    await emitChunk({ requestId: req.requestId, data: new Uint8Array(80), done: true });

    expect(faultCodeOf(await pending.catch((e: unknown) => e))).toBe('peer-protocol-violation');
    expect(cancelProxyRequest).toHaveBeenCalledWith(req.requestId);
  });

  it('emits workerStreamFailedEvent when a forwarded sealed stream receives a duplicate streamingStart', async () => {
    const { handler, cancelProxyRequest, waitUntilRegistered, emitStart, emitChunk } = makeStreamingHarness({
      maxStreamBufferBytes: 256,
      workerE2E: makeSealedWorkerE2E(() => encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n')),
    });
    const forwarded: string[] = [];
    const decoder = new TextDecoder();
    const req = chatRequest('sealed-dup-start');
    const pending = handler.sendRequest(makeSealedWorkerPeer(), req, {
      onResponseStart: () => {},
      onResponseChunk: (chunk) => { forwarded.push(decoder.decode(chunk.data)); },
    });
    await waitUntilRegistered();

    emitStart(req.requestId);
    await emitChunk({ requestId: req.requestId, data: new Uint8Array(16), done: false });
    emitStart(req.requestId);

    expect(faultCodeOf(await pending.catch((e: unknown) => e))).toBe('peer-protocol-violation');
    expect(cancelProxyRequest).toHaveBeenCalledWith(req.requestId);
    const combined = forwarded.join('');
    expect(combined).toContain('"content":"hi"');
    expect(combined).toContain('event: error');
    expect(combined).toContain('Duplicate stream start');
  });

  it.each([
    { label: 'undefined', value: undefined },
    { label: 'NaN', value: Number.NaN },
    { label: '+Infinity', value: Number.POSITIVE_INFINITY },
    { label: '-Infinity', value: Number.NEGATIVE_INFINITY },
  ])('falls back to the 16 MiB default cap when maxStreamBufferBytes is $label', async ({ label, value }) => {
    const ok = makeStreamingHarness({ maxStreamBufferBytes: value });
    const reqOk = chatRequest(`nonfinite-ok-${label}`);
    const pOk = ok.handler.sendRequest(chatPeer({ inputUsdPerMillion: 0, outputUsdPerMillion: 0 }), reqOk);
    await ok.waitUntilRegistered();
    ok.emitStart(reqOk.requestId);
    await ok.emitChunk({ requestId: reqOk.requestId, data: new Uint8Array([1, 2, 3]), done: true });
    expect([...(await pOk).body]).toEqual([1, 2, 3]);

    const over = makeStreamingHarness({ maxStreamBufferBytes: value });
    const reqOver = chatRequest(`nonfinite-over-${label}`);
    const pOver = over.handler.sendRequest(chatPeer({ inputUsdPerMillion: 0, outputUsdPerMillion: 0 }), reqOver);
    await over.waitUntilRegistered();
    over.emitStart(reqOver.requestId, 200, { 'content-type': 'text/event-stream' }, new Uint8Array(16 * 1024 * 1024 + 1));
    expect(faultCodeOf(await pOver.catch((e: unknown) => e))).toBe('buyer-stream-limit');
    expect(over.cancelProxyRequest).toHaveBeenCalledWith(reqOver.requestId);
  });

  it.each([0, 0.5, -10])('clamps explicit finite maxStreamBufferBytes (%s) below 1 to the 1-byte floor', async (cap) => {
    const ok = makeStreamingHarness({ maxStreamBufferBytes: cap });
    const reqOk = chatRequest(`floor-ok-${cap}`);
    const pOk = ok.handler.sendRequest(chatPeer({ inputUsdPerMillion: 0, outputUsdPerMillion: 0 }), reqOk);
    await ok.waitUntilRegistered();
    ok.emitStart(reqOk.requestId);
    await ok.emitChunk({ requestId: reqOk.requestId, data: new Uint8Array([42]), done: true });
    expect([...(await pOk).body]).toEqual([42]);

    const over = makeStreamingHarness({ maxStreamBufferBytes: cap });
    const reqOver = chatRequest(`floor-over-${cap}`);
    const pOver = over.handler.sendRequest(chatPeer({ inputUsdPerMillion: 0, outputUsdPerMillion: 0 }), reqOver);
    await over.waitUntilRegistered();
    over.emitStart(reqOver.requestId);
    await over.emitChunk({ requestId: reqOver.requestId, data: new Uint8Array([42, 43]), done: true });
    expect(faultCodeOf(await pOver.catch((e: unknown) => e))).toBe('buyer-stream-limit');
    expect(over.cancelProxyRequest).toHaveBeenCalledWith(reqOver.requestId);
  });

  it.each([
    { label: 'typed SSE', headers: { 'content-type': 'text/event-stream' } },
    { label: 'typeless SSE (omitted Content-Type)', headers: {} },
  ])('preserves full response body and verified ResponseAuth on unsealed callback $label streams exceeding maxStreamBufferBytes', async ({ label, headers }) => {
    const sellerWallet = new Wallet(`0x${'33'.repeat(32)}`);
    const sellerPeerId = toPeerId(sellerWallet.address.slice(2).toLowerCase());
    const buyerPeerId = toPeerId('4'.repeat(40));
    const peer: BuyerPeerView = {
      peerId: sellerPeerId,
      providers: ['openai'],
      providerPricing: { openai: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } },
      capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1],
    };
    const req = chatRequest(`callback-large-${label}`);
    const sseBody = encoder.encode(
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'x'.repeat(2048) } }], usage: { prompt_tokens: 10, completion_tokens: 512 } })}\n\ndata: [DONE]\n\n`,
    );
    const receipt = createResponseAuthPayload({
      request: { ...req, headers: { ...req.headers, 'x-antseed-provider': 'openai' } },
      response: { requestId: req.requestId, statusCode: 200, headers, body: sseBody },
      buyerPeerId,
      sellerPeerId,
      advertisedService: 'k3',
      provider: 'openai',
      responseStartedAt: 1,
      responseCompletedAt: 2,
    }, sellerWallet);

    const inserted: StoredResponseAuth[] = [];
    const forwarded: Uint8Array[] = [];
    // Cap is deliberately much smaller than sseBody to verify callback mode does not truncate or break receipts.
    const { handler, waitUntilRegistered, emitStart, emitChunk } = makeStreamingHarness({
      maxStreamBufferBytes: 128,
      verificationStorage: { insertResponseAuth: (record) => { inserted.push(record); } },
      waitForResponseAuth: vi.fn(async () => ({ ...receipt, receivedAt: 0, verified: false, verificationError: null })),
    });

    const pending = handler.sendRequest(peer, req, {
      onResponseStart: () => {},
      onResponseChunk: (chunk) => { forwarded.push(chunk.data); },
    });
    await waitUntilRegistered();

    emitStart(req.requestId, 200, headers);
    // Stream in small fragments across multiple chunks.
    for (let i = 0; i < sseBody.length; i += 64) {
      const end = Math.min(sseBody.length, i + 64);
      await emitChunk({ requestId: req.requestId, data: sseBody.subarray(i, end), done: end === sseBody.length });
    }

    const res = await pending;
    expect(res.body).toEqual(sseBody);
    expect(forwarded.reduce((sum, part) => sum + part.length, 0)).toBe(sseBody.length);
    await vi.waitFor(() => expect(inserted).toHaveLength(1));
    expect(inserted[0]!.verified).toBe(true);
    expect(inserted[0]!.verificationError).toBeNull();
  });

  it.each([
    {
      label: '4095+1 tight remaining budget',
      requestId: 'remaining-budget-4095-plus-1',
      startBytes: 4095,
      probeChunk: new Uint8Array([7]),
      finalChunk: new Uint8Array([8]),
      expectedMaxBytes: 1,
      expectedAllocated: 1,
      expectedSlabCount: 1,
      expectedFault: 'buyer-stream-limit' as const,
    },
    {
      label: '4096+0 exact zero remaining budget',
      requestId: 'remaining-budget-4096-plus-0',
      startBytes: 4096,
      probeChunk: new Uint8Array(0),
      finalChunk: new Uint8Array(0),
      expectedMaxBytes: 0,
      expectedAllocated: 0,
      expectedSlabCount: 0,
      expectedFault: null,
    },
    {
      label: '4096+1 overflow on zero remaining budget',
      requestId: 'remaining-budget-4096-plus-1',
      startBytes: 4096,
      probeChunk: new Uint8Array([1]),
      finalChunk: null,
      expectedMaxBytes: 0,
      expectedAllocated: 0,
      expectedSlabCount: 0,
      expectedFault: 'buyer-stream-limit' as const,
    },
  ])('sizes stream slabs to the remaining budget after the opening body ($label)', async ({
    requestId,
    startBytes,
    probeChunk,
    finalChunk,
    expectedMaxBytes,
    expectedAllocated,
    expectedSlabCount,
    expectedFault,
  }) => {
    const origTryAppend = BoundedChunkBuffer.prototype.tryAppend;
    const observed: BoundedChunkBuffer[] = [];
    const spy = vi.spyOn(BoundedChunkBuffer.prototype, 'tryAppend').mockImplementation(function (this: BoundedChunkBuffer, chunk: Uint8Array) {
      if (!observed.includes(this)) observed.push(this);
      return origTryAppend.call(this, chunk);
    });
    try {
      const startBody = Uint8Array.from({ length: startBytes }, (_, i) => i & 0xff);
      const { handler, cancelProxyRequest, waitUntilRegistered, emitStart, emitChunk } = makeStreamingHarness({
        maxStreamBufferBytes: 4096,
      });
      const req = chatRequest(requestId);
      const pending = handler.sendRequest(chatPeer({ inputUsdPerMillion: 0, outputUsdPerMillion: 0 }), req);
      await waitUntilRegistered();
      emitStart(req.requestId, 200, { 'content-type': 'text/event-stream' }, startBody);
      await emitChunk({ requestId: req.requestId, data: probeChunk, done: finalChunk === null });

      expect(observed).toHaveLength(1);
      const buf = observed[0]!;
      expect(buf.maxBytes).toBe(expectedMaxBytes);
      expect(buf.allocatedBytes).toBe(expectedAllocated);
      expect(buf.slabCount).toBe(expectedSlabCount);
      expect(startBytes + buf.allocatedBytes).toBeLessThanOrEqual(4096);

      if (finalChunk !== null) {
        await emitChunk({ requestId: req.requestId, data: finalChunk, done: true });
      }
      if (expectedFault) {
        expect(faultCodeOf(await pending.catch((e: unknown) => e))).toBe(expectedFault);
        expect(cancelProxyRequest).toHaveBeenCalledWith(req.requestId);
      } else {
        const res = await pending;
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual(startBody);
        expect(cancelProxyRequest).not.toHaveBeenCalled();
      }
    } finally {
      spy.mockRestore();
    }
  });

  it('holds event-name-only Responses terminal frames on sealed streams so later wire overflow delivers failStream error', async () => {
    const plaintextChunks = [
      encoder.encode('event: response.output_text.delta\ndata: {"delta":"partial"}\n\n'),
      encoder.encode('event: response.completed\ndata: {"response":{"id":"resp_1","status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"partial"}]}]}}\n\n'),
    ];
    let idx = 0;
    const { handler, cancelProxyRequest, waitUntilRegistered, emitStart, emitChunk } = makeStreamingHarness({
      maxStreamBufferBytes: 256,
      workerE2E: makeSealedWorkerE2E(() => plaintextChunks[idx++] ?? new Uint8Array(0)),
    });
    const adapter = createStreamingAdapter({ from: 'openai-responses', to: 'anthropic-messages', fallbackModel: 'k3' })!;
    const decoder = new TextDecoder();
    let translated = '';
    const req = chatRequest('sealed-responses-event-name-only');
    const pending = handler.sendRequest(makeSealedWorkerPeer(), req, {
      onResponseStart: () => {},
      onResponseChunk: (chunk) => {
        for (const out of adapter.adaptChunk(chunk)) translated += decoder.decode(out.data);
      },
    });
    await waitUntilRegistered();
    emitStart(req.requestId);
    await emitChunk({ requestId: req.requestId, data: new Uint8Array(16), done: false });
    await emitChunk({ requestId: req.requestId, data: new Uint8Array(16), done: false });
    await emitChunk({ requestId: req.requestId, data: new Uint8Array(300), done: false });

    expect(faultCodeOf(await pending.catch((e: unknown) => e))).toBe('buyer-stream-limit');
    expect(cancelProxyRequest).toHaveBeenCalledWith(req.requestId);
    expect(adapter.outcome()).toBeNull();
    expect(translated).toContain('partial');
    expect(translated).not.toContain('message_stop');

    const failChunks = adapter.failStream(req.requestId, 'Response exceeded local stream buffer limit', 'buyer_stream_limit');
    const failText = failChunks.map((c) => decoder.decode(c.data)).join('');
    expect(failText).toContain('event: error');
    expect(failText).toContain('local stream buffer limit');
  });

  it('verifies ResponseAuth against opening bytes plus chunks on unsealed live streams while preserving callback/return split', async () => {
    const sellerWallet = new Wallet(`0x${'44'.repeat(32)}`);
    const sellerPeerId = toPeerId(sellerWallet.address.slice(2).toLowerCase());
    const buyerPeerId = toPeerId('4'.repeat(40));
    const peer: BuyerPeerView = {
      peerId: sellerPeerId,
      providers: ['openai'],
      providerPricing: { openai: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } },
      capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1],
    };
    const req = chatRequest('live-opening-body-response-auth');
    const headers = { 'content-type': 'text/event-stream' };
    const openingBytes = encoder.encode('data: {"choices":[{"delta":{"content":"hello "}}]}\n\n');
    const chunk1 = encoder.encode('data: {"choices":[{"delta":{"content":"world"}}]}\n\n');
    const chunk2 = encoder.encode('data: [DONE]\n\n');
    const fullBody = Buffer.concat([openingBytes, chunk1, chunk2]);
    const chunkOnlyBody = Buffer.concat([chunk1, chunk2]);

    const receipt = createResponseAuthPayload({
      request: { ...req, headers: { ...req.headers, 'x-antseed-provider': 'openai' } },
      response: { requestId: req.requestId, statusCode: 200, headers, body: fullBody },
      buyerPeerId,
      sellerPeerId,
      advertisedService: 'k3',
      provider: 'openai',
      responseStartedAt: 1,
      responseCompletedAt: 2,
    }, sellerWallet);

    const inserted: StoredResponseAuth[] = [];
    const startedBodies: Uint8Array[] = [];
    const forwardedChunks: Uint8Array[] = [];
    const { handler, waitUntilRegistered, emitStart, emitChunk } = makeStreamingHarness({
      verificationStorage: { insertResponseAuth: (record) => { inserted.push(record); } },
      waitForResponseAuth: vi.fn(async () => ({ ...receipt, receivedAt: 0, verified: false, verificationError: null })),
    });

    const pending = handler.sendRequest(peer, req, {
      onResponseStart: (start) => { startedBodies.push(start.body); },
      onResponseChunk: (chunk) => { forwardedChunks.push(chunk.data); },
    });
    await waitUntilRegistered();

    emitStart(req.requestId, 200, headers, openingBytes);
    await emitChunk({ requestId: req.requestId, data: chunk1, done: false });
    await emitChunk({ requestId: req.requestId, data: chunk2, done: true });

    const res = await pending;
    expect(startedBodies).toEqual([openingBytes]);
    expect(Buffer.concat(forwardedChunks)).toEqual(chunkOnlyBody);
    expect(Buffer.from(res.body)).toEqual(chunkOnlyBody);
    await vi.waitFor(() => expect(inserted).toHaveLength(1));
    expect(inserted[0]!.verified).toBe(true);
    expect(inserted[0]!.verificationError).toBeNull();
  });

  it('verifies ResponseAuth against opening bytes when an unsealed live stream finishes with an empty final chunk', async () => {
    const sellerWallet = new Wallet(`0x${'55'.repeat(32)}`);
    const sellerPeerId = toPeerId(sellerWallet.address.slice(2).toLowerCase());
    const buyerPeerId = toPeerId('4'.repeat(40));
    const peer: BuyerPeerView = {
      peerId: sellerPeerId,
      providers: ['openai'],
      providerPricing: { openai: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } },
      capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1],
    };
    const req = chatRequest('live-start-only-response-auth');
    const headers = { 'content-type': 'text/event-stream' };
    const openingBytes = encoder.encode('data: {"choices":[{"delta":{"content":"only-opening"}}]}\n\ndata: [DONE]\n\n');

    const receipt = createResponseAuthPayload({
      request: { ...req, headers: { ...req.headers, 'x-antseed-provider': 'openai' } },
      response: { requestId: req.requestId, statusCode: 200, headers, body: openingBytes },
      buyerPeerId,
      sellerPeerId,
      advertisedService: 'k3',
      provider: 'openai',
      responseStartedAt: 1,
      responseCompletedAt: 2,
    }, sellerWallet);

    const inserted: StoredResponseAuth[] = [];
    const startedBodies: Uint8Array[] = [];
    const { handler, waitUntilRegistered, emitStart, emitChunk } = makeStreamingHarness({
      verificationStorage: { insertResponseAuth: (record) => { inserted.push(record); } },
      waitForResponseAuth: vi.fn(async () => ({ ...receipt, receivedAt: 0, verified: false, verificationError: null })),
    });

    const pending = handler.sendRequest(peer, req, {
      onResponseStart: (start) => { startedBodies.push(start.body); },
      onResponseChunk: () => {},
    });
    await waitUntilRegistered();

    emitStart(req.requestId, 200, headers, openingBytes);
    await emitChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });

    const res = await pending;
    expect(startedBodies).toEqual([openingBytes]);
    expect(res.body.length).toBe(0);
    await vi.waitFor(() => expect(inserted).toHaveLength(1));
    expect(inserted[0]!.verified).toBe(true);
    expect(inserted[0]!.verificationError).toBeNull();
  });
});

describe('BuyerRequestHandler HTTP errors sent as an event stream', () => {
  const encode = (text: string) => new TextEncoder().encode(text);
  const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
  const errors = {
    context_length_exceeded: { status: 400, error: { message: 'This model\'s maximum context length is 128000 tokens.', type: 'invalid_request_error', param: 'messages', code: 'context_length_exceeded' } },
    model_not_found: { status: 404, error: { message: 'The model k3 does not exist.', type: 'invalid_request_error', code: 'model_not_found' } },
  };
  type Delivery = { name: string; whole: boolean; start: string; chunks: string[] };
  const deliveries = (stream: string): Delivery[] => {
    const middle = Math.floor(stream.length / 2);
    return [
      { name: 'whole', whole: true, start: stream, chunks: [] },
      { name: 'chunked', whole: false, start: '', chunks: [stream.slice(0, middle), stream.slice(middle)] },
      { name: 'begun in the start frame', whole: false, start: stream.slice(0, middle), chunks: [stream.slice(middle)] },
    ];
  };

  function sellerAnswering(statusCode: number, delivery: Delivery, config: { maxStreamBufferBytes?: number } = {}) {
    const sendProxyRequest = vi.fn((
      request: SerializedHttpRequest,
      onResponse: ProxyAnswer,
      onChunk: Parameters<ProxyMux['sendProxyRequest']>[2],
    ) => {
      onResponse({
        requestId: request.requestId,
        statusCode,
        headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
        body: encode(delivery.start),
      }, { streamingStart: !delivery.whole });
      if (delivery.whole) return;
      for (const chunk of delivery.chunks) void onChunk({ requestId: request.requestId, data: encode(chunk), done: false });
      void onChunk({ requestId: request.requestId, data: new Uint8Array(), done: true });
    });
    const handler = new BuyerRequestHandler(config, {
      localPeerId: toPeerId('4'.repeat(40)),
      negotiator: null,
      verificationStorage: null,
      verificationSampler: null,
      getConnection: async () => ({ state: ConnectionState.Open, send: vi.fn(), on: vi.fn(), off: vi.fn(), channelBinding: null }) as never,
      getMux: () => ({ sendProxyRequest, cancelProxyRequest: vi.fn(), activeRequestCount: () => 1 } as never),
      getVerificationMux: () => ({ waitForResponseAuth: vi.fn(() => new Promise(() => {})) } as never),
      registerPaymentMux: vi.fn(),
    });
    // What a receipt is checked against: the seller's own bytes.
    const receipts: SerializedHttpResponse[] = [];
    const recordResponseAuth = (handler as unknown as { _recordResponseAuth: (...args: unknown[]) => void })._recordResponseAuth.bind(handler);
    (handler as unknown as { _recordResponseAuth: (...args: unknown[]) => void })._recordResponseAuth = (...args: unknown[]) => {
      receipts.push(args[2] as SerializedHttpResponse);
      recordResponseAuth(...args);
    };
    return { handler, receipts };
  }

  for (const [code, { status, error }] of Object.entries(errors)) {
    const stream = `event: error\ndata: ${JSON.stringify({ error })}\n\n`;
    for (const delivery of deliveries(stream)) {
      it(`returns a ${status} ${code} stream ${delivery.name} as the seller's JSON error`, async () => {
        const { handler, receipts } = sellerAnswering(status, delivery);
        const onResponseStart = vi.fn();
        const onResponseChunk = vi.fn();

        const response = await handler.sendRequest(chatPeer(), chatRequest(), { onResponseStart, onResponseChunk });

        expect(response.statusCode).toBe(status);
        expect(response.headers['content-type']).toBe('application/json');
        expect(response.headers['cache-control']).toBeUndefined();
        expect(response.headers['x-antseed-fault-attribution']).toBe('peer');
        const body = JSON.parse(decode(response.body)) as { error: Record<string, unknown> };
        expect(body.error.code).toBe(code);
        if (code === 'context_length_exceeded') {
          // The client's to fix: passed on as the seller sent it.
          expect(body.error).toEqual(error);
        } else {
          // The seller's fault, with its own words kept, not "No additional details".
          expect(body.error.peer_message).toBe(error.message);
          expect(body.error.antseed_fault).toBe('peer');
        }
        expect(onResponseChunk).not.toHaveBeenCalled();
        if (delivery.whole) {
          expect(JSON.parse(decode((onResponseStart.mock.calls[0]![0] as SerializedHttpResponse).body))).toEqual(body);
        } else {
          expect(onResponseStart).not.toHaveBeenCalled();
        }
        // The receipt reads the bytes as they arrived, untouched: a stream's chunks, without its start frame.
        expect(receipts).toHaveLength(1);
        expect(decode(receipts[0]!.body)).toBe(delivery.whole ? stream : delivery.chunks.join(''));
        expect(receipts[0]!.headers['content-type']).toBe('text/event-stream');
      });
    }
  }

  /** The client's copy of an error the seller streamed in `chunks`. */
  const streamedError = async (statusCode: number, chunks: string[]) => {
    const { handler } = sellerAnswering(statusCode, { name: 'chunked', whole: false, start: '', chunks });
    const response = await handler.sendRequest(chatPeer(), chatRequest(), {});
    expect(response.headers['content-type']).toBe('application/json');
    return { response, error: (JSON.parse(decode(response.body)) as { error: Record<string, unknown> }).error };
  };

  it('keeps a flat code in an error event the client\'s to act on', async () => {
    const { error } = await streamedError(400, ['event: error\ndata: {"code":"context_length_exceeded",', '"message":"too long"}\n\n']);
    expect(error).toEqual({ code: 'context_length_exceeded', message: 'too long', type: 'api_error' });
  });

  it('tells a seller\'s error by the details beside it', async () => {
    const { error } = await streamedError(400, [`event: error\ndata: ${JSON.stringify({ error: { message: 'Bad' }, details: { size: { _errors: ['too big'] } } })}\n\n`]);
    expect(error.antseed_fault).toBe('peer');
    expect(error.peer_message).toBe('Bad: size: too big');
  });

  it('rebuilds a seller\'s failing self health check sent as an event stream', async () => {
    const failingSince = Date.UTC(2026, 9, 30, 2, 38);
    const sellerError = {
      type: 'seller_self_health_failing', code: 'seller_self_health_failing', upstream_status: 429,
      message: 'seller prose that is not shown as the lead', service: 'gpt-6-sol',
      service_health: { status: 'failing', reason: 'timeout', consecutiveFailures: 3, failingSince, injected: 'x' },
    };
    const { response, error } = await streamedError(503, [`event: error\ndata: ${JSON.stringify({ error: sellerError })}\n\n`]);
    expect(response.statusCode).toBe(503);
    expect(error.code).toBe('seller_self_health_failing');
    expect(error.service_health).toEqual({ status: 'failing', reason: 'timeout', consecutiveFailures: 3, failingSince });
    expect(error.upstream_status).toBe(429);
    expect((error.message as string).split('\n')[0]).toBe(
      'The seller\'s self health check for "gpt-6-sol" has been failing since 2026-10-30 02:38 UTC (the upstream timed out, 3 failed checks in a row).',
    );
  });

  it('blames the seller for an untyped error stream to a Messages request, not the client', async () => {
    const messagesRequest: SerializedHttpRequest = {
      requestId: 'messages-request',
      method: 'POST',
      path: '/v1/messages',
      headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
      body: Buffer.from(JSON.stringify({ model: 'k3', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] })),
    };
    const frames = [
      `event: error\ndata: ${JSON.stringify({ type: 'error', error: { message: 'The upstream failed.' } })}\n\n`,
      'event: error\ndata: The upstream failed.\n\n',
    ];
    for (const [index, frame] of frames.entries()) {
      for (const statusCode of [400, 408]) {
        const { handler } = sellerAnswering(statusCode, { name: 'chunked', whole: false, start: '', chunks: [frame] });
        const response = await handler.sendRequest(chatPeer(), messagesRequest, {});
        const body = JSON.parse(decode(response.body)) as { type: string; error: Record<string, unknown> };
        const label = `frame ${index}, status ${statusCode}`;
        expect(response.statusCode, label).toBe(statusCode);
        expect(body.type, label).toBe('error');
        expect(body.error.type, label).toBe('api_error');
        expect(body.error.antseed_fault, label).toBe('peer');
        expect(body.error.peer_message, label).toBe('The upstream failed.');
      }
    }
  });

  it('counts a split error\'s start frame toward the buffer limit, up to the limit exactly', async () => {
    const { error } = errors.context_length_exceeded;
    const stream = `event: error\ndata: ${JSON.stringify({ error })}\n\n`;
    const split = deliveries(stream).find((delivery) => delivery.name === 'begun in the start frame')!;
    const whole = new TextEncoder().encode(stream).length;

    const atLimit = await sellerAnswering(400, split, { maxStreamBufferBytes: whole }).handler.sendRequest(chatPeer(), chatRequest(), {});
    expect((JSON.parse(decode(atLimit.body)) as { error: unknown }).error).toEqual(error);

    for (const maxStreamBufferBytes of [whole - 1, new TextEncoder().encode(split.start).length - 1]) {
      const { handler, receipts } = sellerAnswering(400, split, { maxStreamBufferBytes });
      const failure = await handler.sendRequest(chatPeer(), chatRequest(), {}).catch((caught: unknown) => caught);
      expect(faultCodeOf(failure), `limit ${maxStreamBufferBytes}`).toBe('buyer-stream-limit');
      expect(receipts).toHaveLength(0);
    }
  });
});

describe('requestSentPricing', () => {
  const peerId = toPeerId('ab'.repeat(20));
  const one = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
  const five = { inputUsdPerMillion: 5, outputUsdPerMillion: 1, cachedInputUsdPerMillion: 0.5 };
  const chat = (provider?: string): SerializedHttpRequest => ({
    requestId: 'r', method: 'POST', path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json', ...(provider ? { 'x-antseed-provider': provider } : {}) },
    body: new TextEncoder().encode(JSON.stringify({ model: 'test-model', messages: [] })),
  });

  it('takes the price the buyer holds for the peer without the providers it serves', () => {
    expect(requestSentPricing({ peerId, providerPricing: { openai: { defaults: one } } }, chat())).toEqual(one);
    expect(requestSentPricing({ peerId, providers: [], providerPricing: { openai: { defaults: one } } }, chat('openai'))).toEqual(one);
  });

  it('takes the named provider\'s price in any letter case', () => {
    const peer: BuyerPeerView = { peerId, providers: ['other', 'openai'], providerPricing: { other: { defaults: five }, OpenAI: { defaults: one } } };
    expect(requestSentPricing(peer, chat('openai'))).toEqual(one);
  });

  it('takes the highest price of each kind when several providers apply and none is named', () => {
    expect(requestSentPricing({ peerId, providerPricing: { a: { defaults: one }, b: { defaults: five } } }, chat()))
      .toEqual({ inputUsdPerMillion: 5, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 1 });
  });

  it('takes a price announced for the service before any provider\'s defaults', () => {
    const pricing = { other: { defaults: one }, venice: { defaults: one, services: { 'test-model': five } } };
    // The named provider does not offer the model, or the view names no providers: venice serves it.
    expect(requestSentPricing({ peerId, providers: ['other', 'venice'], providerPricing: pricing }, chat('other'))).toEqual(five);
    expect(requestSentPricing({ peerId, providerPricing: pricing }, chat('other'))).toEqual(five);
    expect(requestSentPricing({ peerId, providerPricing: pricing, defaultInputUsdPerMillion: 1, defaultOutputUsdPerMillion: 2 }, chat())).toEqual(five);
  });

  it('takes the price of each provider that offers the service, by its defaults when it has no price for it', () => {
    const offers = (...providers: string[]) => Object.fromEntries(providers.map((provider) => [provider, { services: { 'test-model': ['openai-chat-completions'] } }]));
    // The named provider does not offer the model; venice serves it, priced by its defaults.
    expect(requestSentPricing({
      peerId, providers: ['other', 'venice'], providerPricing: { other: { defaults: one }, venice: { defaults: five } },
      providerServiceApiProtocols: offers('venice'),
    }, chat('other'))).toEqual(five);
    // The named provider offers the model by its defaults: the request is routed to it at that price.
    expect(requestSentPricing({
      peerId, providers: ['other', 'venice'], providerPricing: { other: { defaults: one }, venice: { defaults: one, services: { 'test-model': five } } },
      providerServiceApiProtocols: offers('other'),
    }, chat('other'))).toEqual(one);
    // A view that says no provider offers the model: the named provider's defaults.
    expect(requestSentPricing({
      peerId, providers: ['other', 'venice'], providerPricing: { other: { defaults: one }, venice: { defaults: five } },
    }, chat('other'))).toEqual(one);
  });

  it('holds no price for a peer that announces none', () => {
    expect(requestSentPricing({ peerId }, chat())).toBeNull();
    expect(requestSentPricing({ peerId, providers: [] }, chat('openai'))).toBeNull();
  });
});

describe('BuyerRequestHandler images of another size than asked for', () => {
  const png = (width: number, height: number): string => {
    const bytes = Buffer.alloc(33);
    Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(bytes);
    bytes.writeUInt32BE(width, 16);
    bytes.writeUInt32BE(height, 20);
    return bytes.toString('base64');
  };
  const imageModel = { version: 1 as const, components: [{ unit: 'output_images' as const, priceUsd: 0.04 }] };
  const imagePeer: BuyerPeerView = {
    peerId: toPeerId('5'.repeat(40)),
    providers: ['openai'],
    providerServiceApiProtocols: { openai: { services: { image: ['openai-images'] } } },
    providerServiceUnitBillingModels: { openai: { services: { image: { 'openai-images': imageModel } } } },
  };
  const imageRequest = (size?: string): SerializedHttpRequest => ({
    requestId: 'image-request', method: 'POST', path: '/v1/images/generations', headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ model: 'image', prompt: 'A tree', ...(size ? { size } : {}) })),
  });
  const smaller = response(200, { data: [{ b64_json: png(1280, 720) }] });

  it('answers with an error that names both sizes, and still meters what the seller sent', async () => {
    const { handler, negotiator } = makeHandler([smaller]);
    const answer = await handler.sendRequest(imagePeer, imageRequest('1536x1024'));
    expect(answer.statusCode).toBe(502);
    const { error } = JSON.parse(new TextDecoder().decode(answer.body)) as { error: { code: string; param: string; message: string } };
    expect(error).toMatchObject({ code: 'image_size_mismatch', param: 'size' });
    expect(error.message).toContain('Upstream returned image size 1280x720, which does not match requested size 1536x1024.');
    // The negotiator gets the seller's own answer: it records that nothing is owed for it.
    expect(negotiator.estimateCostFromResponse).toHaveBeenCalledOnce();
    expect((negotiator.estimateCostFromResponse.mock.calls[0] as unknown[])[1]).toMatchObject({ statusCode: 200, body: smaller.body });
  });

  it('passes on an answer that holds an image of the requested size, or one for a request without a size', async () => {
    const mixed = response(200, { data: [{ b64_json: png(1536, 1024) }, { b64_json: png(1280, 720) }] });
    for (const [size, answer] of [['1536x1024', mixed], ['1280x720', smaller], ['auto', smaller], [undefined, smaller]] as const) {
      const { handler } = makeHandler([answer]);
      const received = await handler.sendRequest(imagePeer, imageRequest(size));
      expect(received.statusCode, String(size)).toBe(200);
      expect(received.body).toEqual(answer.body);
    }
  });

  /** A stream of one image event, sent as an opening frame with `opening` bytes of it, then the rest. */
  const imageEvents = (width: number, height: number): Uint8Array => Buffer.from(
    `data: ${JSON.stringify({ type: 'image_generation.completed', b64_json: png(width, height), usage: { input_tokens: 50, output_tokens: 4160 } })}\n\n`,
  );
  const answerStream = (onResponse: ProxyAnswer, onChunk: (chunk: SerializedHttpResponseChunk) => void, body: Uint8Array, opening = 0, beforeEnd: (keepAlive: () => void) => void = () => {}): void => {
    onResponse({
      requestId: 'image-request', statusCode: 200, body: body.slice(0, opening),
      headers: { 'content-type': 'text/event-stream', [ANTSEED_STREAMING_RESPONSE_HEADER]: '1' },
    }, { streamingStart: true });
    onChunk({ requestId: 'image-request', data: body.slice(opening), done: false });
    beforeEnd(() => onChunk({ requestId: 'image-request', data: Buffer.from(': keep-alive\n\n'), done: false }));
    onChunk({ requestId: 'image-request', data: new Uint8Array(0), done: true });
  };

  it('answers a request for a sized image with an error when the image is not standard base64', async () => {
    const { handler } = makeHandler([response(200, { data: [{ b64_json: `%69${png(1536, 1024).slice(1)}` }] })]);
    const answer = await handler.sendRequest(imagePeer, imageRequest('1536x1024'));
    expect(answer.statusCode).toBe(502);
    const { error } = JSON.parse(new TextDecoder().decode(answer.body)) as { error: { code: string; message: string } };
    expect(error.code).toBe('image_size_mismatch');
    expect(error.message).toContain('Upstream returned an image that is not standard base64, so its size can\'t be checked against requested size 1536x1024.');
  });

  it.each([['whole', null], ['streamed', 0], ['streamed from its opening frame on', 20], ['streamed in its opening frame', Infinity]] as const)('reads the images of an answer once for its price, its health and its caller: %s', async (_name, opening) => {
    const whole = response(200, { data: [{ b64_json: png(1536, 1024) }, { b64_json: png(1280, 720) }] });
    const { handler, negotiator, sendProxyRequest } = makeHandler([whole]);
    if (opening !== null) {
      sendProxyRequest.mockImplementation(((_request: SerializedHttpRequest, onResponse: ProxyAnswer, onChunk: (chunk: SerializedHttpResponseChunk) => void) =>
        answerStream(onResponse, onChunk, imageEvents(1280, 720), opening)) as never);
    }
    const context = { sellerPeerId: imagePeer.peerId, provider: 'openai', service: 'image', serviceApiProtocol: 'openai-images' as const, attributes: {} };
    const priced: bigint[] = [];
    negotiator.estimateCostFromResponse.mockImplementation(((...args: Parameters<BuyerPaymentNegotiator['estimateCostFromResponse']>) => {
      priced.push(computeFinalUnitBilling(imageModel, context, args[1], { kind: 'image', image: { size: '1536x1024' } }, args[7]).costUsdc);
    }) as never);
    const onImageSizeMismatch = vi.fn();
    const parse = vi.spyOn(JSON, 'parse');
    const parsesOfImage = (): number => parse.mock.calls.filter(([text]) => String(text).includes(png(1280, 720))).length;
    try {
      checkImageAnswer(opening === null ? whole.body : imageEvents(1280, 720), '1536x1024');
      const parsesOfOneRead = parsesOfImage();
      expect(parsesOfOneRead).toBeGreaterThan(0);
      parse.mockClear();
      const answer = await handler.sendRequest(imagePeer, imageRequest('1536x1024'), { onResponseStart: vi.fn(), onResponseChunk: vi.fn() }, { onImageSizeMismatch });
      expect(answer.statusCode).toBe(200);
      expect(parsesOfImage()).toBe(parsesOfOneRead);
    } finally {
      parse.mockRestore();
    }
    expect(priced).toEqual([opening === null ? 40_000n : 0n]);
    expect(onImageSizeMismatch.mock.calls).toEqual([[{ requested: { width: 1536, height: 1024 }, returned: [{ width: 1280, height: 720 }], everyImage: opening !== null }]]);
  });

  it('tells its caller of no wrong image when there is none, or an error took the place of the answer', async () => {
    for (const [answer, size] of [[smaller, '1536x1024'], [smaller, '1280x720'], [smaller, 'auto']] as const) {
      const onImageSizeMismatch = vi.fn();
      await makeHandler([answer]).handler.sendRequest(imagePeer, imageRequest(size), undefined, { onImageSizeMismatch });
      expect(onImageSizeMismatch).not.toHaveBeenCalled();
    }
  });

  it('replaces a wrong answer until the caller got bytes of it', async () => {
    const run = async (callbacks: object | undefined, opening = 0): Promise<number> => {
      const { handler, sendProxyRequest } = makeHandler([]);
      sendProxyRequest.mockImplementation(((_request: SerializedHttpRequest, onResponse: ProxyAnswer, onChunk: (chunk: SerializedHttpResponseChunk) => void) =>
        answerStream(onResponse, onChunk, imageEvents(1280, 720), opening)) as never);
      return (await handler.sendRequest(imagePeer, imageRequest('1536x1024'), callbacks as never)).statusCode;
    };
    expect(await run(undefined)).toBe(502);
    expect(await run({})).toBe(502);
    expect(await run({ onResponseStart: vi.fn() })).toBe(502);
    // Opening bytes, or chunks, are with the caller.
    expect(await run({ onResponseStart: vi.fn() }, 20)).toBe(200);
    expect(await run({ onResponseStart: vi.fn(), onResponseChunk: vi.fn() })).toBe(200);
  });

  it.each<[string, SerializedHttpResponse]>([
    ['a reserve 429', response(429, { error: { code: CHANNEL_RESERVE_IN_FLIGHT_CODE, message: 'retry shortly' } })],
    ['another 429', response(429, { error: { message: 'slow down' } })],
    ['a 402', response(402, { error: 'payment_required', minBudgetPerRequest: '10000', suggestedAmount: '1000000' })],
  ])('ends a request whose stream the caller was shown when %s follows, and sends it no second time', async (_name, refusal) => {
    for (const opening of ['', ':\n\n']) {
      const { handler, handle402, sendProxyRequest } = makeHandler([]);
      const answers = [() => refusal, () => smaller];
      sendProxyRequest.mockImplementation(((_request: SerializedHttpRequest, onResponse: ProxyAnswer) => {
        if (answers.length === 2) {
          onResponse({
            requestId: 'image-request', statusCode: 200, body: Buffer.from(opening),
            headers: { 'content-type': 'text/event-stream', [ANTSEED_STREAMING_RESPONSE_HEADER]: '1' },
          }, { streamingStart: true });
        }
        onResponse(answers.shift()!(), { streamingStart: false });
      }) as never);
      const starts: Array<[number, boolean]> = [];
      const outcome = await handler.sendRequest(imagePeer, imageRequest('1536x1024'), {
        onResponseStart: (start, { streaming }) => { starts.push([start.statusCode, streaming]); }, onResponseChunk: vi.fn(),
      }).then(({ statusCode }) => statusCode, faultCodeOf);
      expect(outcome).toBe('peer-protocol-violation');
      expect(starts).toEqual([[200, true]]);
      expect(sendProxyRequest).toHaveBeenCalledOnce();
      expect(handle402).not.toHaveBeenCalled();
    }
  });

  it('still retries a refusal after a stream the caller was not shown', async () => {
    const { handler, sendProxyRequest } = makeHandler([]);
    const right = response(200, { data: [{ b64_json: png(1536, 1024) }] });
    sendProxyRequest.mockImplementationOnce(((_request: SerializedHttpRequest, onResponse: ProxyAnswer) => {
      onResponse({
        requestId: 'image-request', statusCode: 200, body: new Uint8Array(0),
        headers: { 'content-type': 'text/event-stream', [ANTSEED_STREAMING_RESPONSE_HEADER]: '1' },
      }, { streamingStart: true });
      onResponse(response(402, { error: 'payment_required', minBudgetPerRequest: '10000', suggestedAmount: '1000000' }), { streamingStart: false });
    }) as never).mockImplementationOnce(((_request: SerializedHttpRequest, onResponse: ProxyAnswer) => onResponse(right, { streamingStart: false })) as never);
    const onResponseStart = vi.fn();
    expect((await handler.sendRequest(imagePeer, imageRequest('1536x1024'), { onResponseStart })).statusCode).toBe(200);
    expect(onResponseStart.mock.calls.map(([start]) => start.statusCode)).toEqual([402, 200]);
  });

  describe('streamed to a caller with one callback', () => {
    const run = async (body: Uint8Array, opening: number, callbacks: object, request = imageRequest('1536x1024')) => {
      const { handler, negotiator, sendProxyRequest } = makeHandler([]);
      sendProxyRequest.mockImplementation(((_request: SerializedHttpRequest, onResponse: ProxyAnswer, onChunk: (chunk: SerializedHttpResponseChunk) => void) =>
        answerStream(onResponse, onChunk, body, opening)) as never);
      const answer = await handler.sendRequest(imagePeer, request, callbacks as never);
      const [, metered] = negotiator.estimateCostFromResponse.mock.calls[0] as unknown as [unknown, SerializedHttpResponse];
      expect(metered.statusCode).toBe(200);
      expect(Buffer.from(metered.body).equals(body)).toBe(true);
      return answer;
    };

    it('that takes chunks: judges the opening frame no callback showed it, and returns it', async () => {
      const wrong = imageEvents(1280, 720);
      const right = imageEvents(1536, 1024);
      for (const opening of [wrong.length, 0]) {
        const chunks: Uint8Array[] = [];
        const answer = await run(wrong, opening, { onResponseChunk: ({ data }: SerializedHttpResponseChunk) => { chunks.push(data); } });
        // Only chunks that held bytes of it stop it from being replaced.
        expect(answer.statusCode, String(opening)).toBe(opening === 0 ? 200 : 502);
        expect(Buffer.concat(chunks).length).toBe(wrong.length - opening);
      }
      const answer = await run(right, right.length, { onResponseChunk: vi.fn() });
      expect(answer.statusCode).toBe(200);
      expect(Buffer.from(answer.body).equals(right)).toBe(true);
    });

    it('that takes the start: shows it the status the answer ends with', async () => {
      for (const [width, height, status] of [[1280, 720, 502], [1536, 1024, 200]] as const) {
        const onResponseStart = vi.fn();
        const answer = await run(imageEvents(width, height), 0, { onResponseStart });
        expect(answer.statusCode).toBe(status);
        expect(onResponseStart.mock.calls.map(([start, meta]) => [start.statusCode, start.body, meta])).toEqual([[status, answer.body, { streaming: false }]]);
      }
      // With no size to miss, the start is shown as it comes.
      const onResponseStart = vi.fn();
      expect((await run(imageEvents(1280, 720), 0, { onResponseStart }, imageRequest('auto'))).statusCode).toBe(200);
      expect(onResponseStart.mock.calls.map(([start, meta]) => [start.statusCode, meta])).toEqual([[200, { streaming: true }]]);
    });
  });

  it('shows the callbacks the error in place of a whole wrong answer, and meters the answer itself', async () => {
    const { handler, negotiator } = makeHandler([smaller]);
    const calls: string[] = [];
    negotiator.estimateCostFromResponse.mockImplementation(() => { calls.push('priced'); });
    const onResponseStart = vi.fn((start: SerializedHttpResponse) => { calls.push(`start ${start.statusCode}`); });
    const answer = await handler.sendRequest(imagePeer, imageRequest('1536x1024'), { onResponseStart });
    expect(answer.statusCode).toBe(502);
    expect(calls).toEqual(['start 502', 'priced']);
    expect(onResponseStart.mock.calls[0]![0].body).toEqual(answer.body);
    expect((negotiator.estimateCostFromResponse.mock.calls[0] as unknown[])[1]).toMatchObject({ statusCode: 200, body: smaller.body });
  });

  describe('with the real payment code', () => {
    const tokenPrice = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 };
    const pricedPeer: BuyerPeerView = { ...imagePeer, providerPricing: { openai: { defaults: tokenPrice } } } as BuyerPeerView;
    const PAST_CACHE_MS = 20 * 60_000;
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    function realPayments(config: ConstructorParameters<typeof BuyerRequestHandler>[0] = {}, workerE2E?: WorkerE2EClient) {
      const wallet = Wallet.createRandom();
      const identity = { peerId: toPeerId(wallet.address.slice(2).toLowerCase()), wallet };
      const store = { getActiveChannelByPeerAndBuyer: (): unknown => null, getActiveChannelsByBuyer: () => [], getChannel: () => null, upsertChannel: vi.fn() };
      const bpm = new BuyerPaymentManager(identity, {
        rpcUrl: 'http://127.0.0.1:8545', depositsContractAddress: `0x${'dd'.repeat(20)}`, channelsContractAddress: `0x${'cc'.repeat(20)}`,
        usdcAddress: `0x${'ee'.repeat(20)}`, identityRegistryAddress: `0x${'ff'.repeat(20)}`, chainId: 31337,
        defaultAuthDurationSecs: 3600, maxPerRequestUsdc: 1_000_000n, maxReserveAmountUsdc: 10_000_000n, dataDir: '/nonexistent',
      }, store as never);
      const negotiator = new BuyerPaymentNegotiator(identity as never, bpm, null, null, null, {} as never, { emit: vi.fn() } as never);
      const recorded = vi.spyOn(bpm, 'recordDeliveredResponse');
      const sendProxyRequest = vi.fn<ProxyMux['sendProxyRequest']>();
      const connection = { state: ConnectionState.Connected, send: vi.fn(), on: vi.fn(), off: vi.fn() };
      const handler = new BuyerRequestHandler(config, {
        ...(workerE2E ? { workerE2E } : {}),
        localPeerId: identity.peerId, negotiator, verificationStorage: null, verificationSampler: null,
        getConnection: async () => connection as never,
        getMux: () => ({ sendProxyRequest, cancelProxyRequest: vi.fn(), activeRequestCount: () => 1 } as never),
        getVerificationMux: () => ({ waitForResponseAuth: vi.fn(() => new Promise(() => {})) } as never),
        registerPaymentMux: vi.fn(),
      });
      const flood = (): void => {
        for (let i = 0; i < 600; i += 1) {
          bpm.trackRequestBillingContext(`other-${i}`, { sellerPeerId: imagePeer.peerId, provider: 'openai', service: 'image', serviceApiProtocol: 'openai-images', attributes: {} });
        }
      };
      return { handler, negotiator, bpm, store, connection, recorded, sendProxyRequest, flood };
    }

    it.each<[string, (flood: () => void, keepAlive: () => void) => void]>([
      ['outlives the billing cache', (_flood, keepAlive) => {
        for (let elapsed = 0; elapsed < PAST_CACHE_MS; elapsed += 30_000) {
          vi.advanceTimersByTime(30_000);
          keepAlive();
        }
      }],
      ['runs while 600 others start', (flood) => flood()],
    ])('refuses a wrong image, and pays a right one in full, when its stream %s', async (_name, meanwhile) => {
      for (const [width, height, expected] of [
        [1280, 720, { costUsdc: 0n, refused: 'all' }],
        [1536, 1024, { costUsdc: 44_210n }],
      ] as const) {
        const { handler, recorded, sendProxyRequest, flood } = realPayments();
        sendProxyRequest.mockImplementation((_request, onResponse, onChunk) =>
          answerStream(onResponse, onChunk as never, imageEvents(width, height), 0, (keepAlive) => meanwhile(flood, keepAlive)));
        const answer = await handler.sendRequest(pricedPeer, imageRequest('1536x1024'), { onResponseStart: vi.fn(), onResponseChunk: vi.fn() });
        expect(answer.statusCode).toBe(200);
        expect(recorded).toHaveBeenCalledOnce();
        expect(recorded.mock.calls[0]![2]).toMatchObject(expected);
        expect(recorded.mock.calls[0]![2].refused).toBe('refused' in expected ? 'all' : undefined);
      }
    });

    it.each<[string, Array<[number, number]>, object]>([
      ['a right image', [[1536, 1024]], { costUsdc: 44_210n, usage: { unitUsage: { units: { output_images: 1 } } } }],
      ['a right and a wrong image', [[1536, 1024], [1280, 720]], { costUsdc: 44_210n, imageCostUsdc: 40_000n, refused: 'some', usage: { unitUsage: { units: { output_images: 1 } } } }],
      ['a wrong image', [[1280, 720]], { costUsdc: 0n, refused: 'all' }],
    ])('prices %s in full after a 402 that replaced the channel', async (_name, sizes, expected) => {
      const { handler, negotiator, bpm, recorded, sendProxyRequest } = realPayments();
      const answers = [response(402, { error: 'payment_required', minBudgetPerRequest: '10000', suggestedAmount: '1000000' }), response(200, {
        data: sizes.map(([width, height]) => ({ b64_json: png(width, height) })), usage: { input_tokens: 50, output_tokens: 4160 },
      })];
      sendProxyRequest.mockImplementation((_request, onResponse) => onResponse(answers.shift()!, { streamingStart: false }));
      vi.spyOn(negotiator, 'handle402').mockImplementation(async () => {
        bpm.retireSession(pricedPeer.peerId, 'ghost');
        return { action: 'retry' } as never;
      });
      const request = imageRequest('1536x1024');
      await handler.sendRequest(pricedPeer, { ...request, body: Buffer.from(JSON.stringify({ model: 'image', prompt: 'A tree', size: '1536x1024', n: sizes.length })) });
      expect(recorded.mock.calls.at(-1)![2]).toMatchObject(expected);
    });

    it('judges the answer of a retry by itself, not by what the attempt before it streamed', async () => {
      const worker = `0x${'9'.repeat(40)}`;
      const { handler, sendProxyRequest } = realPayments({}, {
        failover: false,
        reassign: true,
        forget: vi.fn(),
        seal: async (_peer, request, _service, _assign, _channelId, options) => ({
          recipients: options!.chooseRecipients!([worker], 1), recipientKeys: [{ worker, key: '0'.repeat(64) }], worker, request,
          openBody: (body) => body, pushStream: (data) => data, verified: true, usageConsistent: true,
          usage: { inputTokens: 0n, cachedInputTokens: 0n, outputTokens: 0n },
        }),
      });
      sendProxyRequest.mockImplementationOnce((_request, onResponse, onChunk) => {
        onResponse({
          requestId: 'image-request', statusCode: 200, body: new Uint8Array(0),
          headers: { 'content-type': 'text/event-stream', [ANTSEED_STREAMING_RESPONSE_HEADER]: '1' },
        }, { streamingStart: true });
        (onChunk as (chunk: SerializedHttpResponseChunk) => void)({ requestId: 'image-request', data: Buffer.from(': keep-alive\n\n'), done: false });
        onResponse(response(WORKER_UNAVAILABLE_STATUS, { error: { code: WORKER_REASSIGN_CODE } }), { streamingStart: false });
      }).mockImplementationOnce((_request, onResponse) => onResponse(smaller, { streamingStart: false }));
      const statuses: number[] = [];
      const answer = await handler.sendRequest(
        { ...pricedPeer, capabilities: [WORKER_E2E_CAPABILITY, WORKER_PROOF_CAPABILITY, workerE2EProviderCapability('openai')] },
        imageRequest('1536x1024'),
        { onResponseStart: (start) => { statuses.push(start.statusCode); }, onResponseChunk: vi.fn() },
      );
      expect(sendProxyRequest).toHaveBeenCalledTimes(2);
      expect(statuses.at(-1)).toBe(502);
      expect(answer.statusCode).toBe(502);
    });

    it('ends an aborted request, and frees what it held, when its refusal cannot be stored', async () => {
      const { handler, bpm, store, sendProxyRequest } = realPayments();
      sendProxyRequest.mockImplementation((_request, onResponse, onChunk) => {
        onResponse({
          requestId: 'image-request', statusCode: 200, body: new Uint8Array(0),
          headers: { 'content-type': 'text/event-stream', [ANTSEED_STREAMING_RESPONSE_HEADER]: '1' },
        }, { streamingStart: true });
        (onChunk as (chunk: SerializedHttpResponseChunk) => void)({ requestId: 'image-request', data: imageEvents(1280, 720), done: false });
      });
      const abort = new AbortController();
      const outcome = handler.sendRequest(pricedPeer, imageRequest('1536x1024'), { onResponseStart: vi.fn(), onResponseChunk: vi.fn() }, { signal: abort.signal })
        .then(() => 'answered', (error: Error) => error.message);
      await vi.advanceTimersByTimeAsync(0);
      expect(sendProxyRequest).toHaveBeenCalledOnce();
      store.getActiveChannelByPeerAndBuyer = () => ({ sessionId: 'channel', authMax: '0', workerCreditDue: null });
      store.upsertChannel.mockImplementation(() => { throw new Error('disk full'); });
      abort.abort();
      expect(await Promise.race([outcome, vi.advanceTimersByTimeAsync(1_000).then(() => 'still running')])).toBe('disk full');
      expect(store.upsertChannel).toHaveBeenCalledOnce();
      // No longer held: it expires like any other.
      expect(bpm.getRequestBilling('image-request')).toBeDefined();
      vi.advanceTimersByTime(PAST_CACHE_MS);
      expect(bpm.getRequestBilling('image-request')).toBeUndefined();
    });

    describe('on a paid channel', () => {
      /** Send the request on an open channel. */
      async function openChannelAfter(
        answer: (onResponse: ProxyAnswer, onChunk: (chunk: SerializedHttpResponseChunk) => void, closeConnection: () => void) => void,
        { callbacks, size = '1536x1024', config, signal, workerE2E }: {
          callbacks?: object; size?: string; config?: Parameters<typeof realPayments>[0]; signal?: AbortSignal; workerE2E?: WorkerE2EClient;
        } = {},
      ) {
        const { handler, negotiator, bpm, store, connection, sendProxyRequest } = realPayments(config, workerE2E);
        vi.spyOn(negotiator, 'handle402').mockImplementation(async (response) => ({ action: 'return', response }));
        const closeConnection = (): void => {
          for (const [name, listener] of connection.on.mock.calls as unknown as Array<[string, (state: ConnectionState) => void]>) if (name === 'stateChange') listener(ConnectionState.Closed);
        };
        const peer = workerE2E ? { ...pricedPeer, capabilities: [WORKER_E2E_CAPABILITY, WORKER_PROOF_CAPABILITY, workerE2EProviderCapability('openai')] } : pricedPeer;
        let row: unknown = null;
        Object.assign(store, { getActiveChannelByPeerAndBuyer: () => row, getChannel: () => row, upsertChannel: (next: unknown) => { row = next; }, replaceMetadataServiceTotals: vi.fn(), getChannelMetadata: () => ({ ...ZERO_METADATA }) });
        const mux = { sendSpendingAuth: vi.fn() } as never;
        const channelId = await bpm.authorizeSpending(pricedPeer.peerId, mux, 10_000n, tokenPrice);
        await bpm.handleAuthAck(pricedPeer.peerId, { channelId });
        sendProxyRequest.mockImplementation((_request, onResponse, onChunk) => answer(onResponse as never, onChunk as never, closeConnection));
        await handler.sendRequest(peer, imageRequest(size), callbacks as never, signal ? { signal } : undefined).catch(() => {});
        return { bpm, mux, channelId };
      }
      /** Then have the seller ask for 40000 without naming a request: what the buyer signs. */
      async function signedAfter(...args: Parameters<typeof openChannelAfter>): Promise<bigint> {
        const { bpm, mux, channelId } = await openChannelAfter(...args);
        await bpm.handleNeedAuth(pricedPeer.peerId, { channelId, requiredCumulativeAmount: '40000', currentAcceptedCumulative: '0', deposit: '10000000' }, mux);
        return bpm.getCumulativeAmount(pricedPeer.peerId);
      }
      /** What the buyer signs for the answer by itself, with no seller asking, and counts as verified. */
      async function paidFor(...args: Parameters<typeof openChannelAfter>): Promise<{ signed: string | null; verified: bigint }> {
        const { bpm } = await openChannelAfter(...args);
        const payment = await bpm.signUnpaidAnswers(pricedPeer.peerId);
        return { signed: payment?.cumulativeAmount ?? null, verified: bpm.getVerifiedCost(pricedPeer.peerId) };
      }
      const covered = { 'x-antseed-free-tier': 'covered' };
      const start = (onResponse: ProxyAnswer, body = new Uint8Array(0), headers = {}) => onResponse({
        requestId: 'image-request', statusCode: 200, body,
        headers: { 'content-type': 'text/event-stream', [ANTSEED_STREAMING_RESPONSE_HEADER]: '1', ...headers },
      }, { streamingStart: true });
      const chunk = (data: Uint8Array) => ({ requestId: 'image-request', data, done: false });

      it.each([
        ['an error', 500, false],
        ['an error, and the caller aborts on it', 500, true],
        ['an empty answer', 200, false],
        ['a 429', 429, false],
        ['a 402', 402, false],
      ])('signs nothing for a wrong image whose stream %s replaced', async (_name, status, aborts) => {
        // With no size to miss, nothing can have been wrong.
        for (const [size, signed] of [['1536x1024', 0n], ['auto', 40_000n]] as const) {
          const abort = new AbortController();
          const callbacks = {
            onResponseStart: (_start: unknown, { streaming }: { streaming: boolean }) => { if (aborts && !streaming) abort.abort(); },
            onResponseChunk: vi.fn(),
          };
          expect(await signedAfter((onResponse, onChunk) => {
            start(onResponse);
            onChunk(chunk(imageEvents(1280, 720)));
            onResponse(response(status, {}), { streamingStart: false });
          }, { callbacks, size, signal: abort.signal })).toBe(signed);
        }
      });

      const event = imageEvents(1280, 720);
      const cut = event.slice(0, event.length / 2);
      describe.each([
        ['streaming', () => ({ onResponseStart: vi.fn(), onResponseChunk: vi.fn() })],
        ['buffered', () => undefined],
        ['buffered, told of the start', () => ({ onResponseStart: vi.fn() })],
      ])('for a %s caller', (_caller, callbacks) => {
        it.each([500, 200, 402, 429])('signs nothing for a stream cut off within an image that a %i replaced', async (status) => {
          for (const [size, signed] of [['1536x1024', 0n], ['auto', 40_000n]] as const) {
            expect(await signedAfter((onResponse, onChunk) => {
              start(onResponse);
              onChunk(chunk(cut));
              onResponse(response(status, {}), { streamingStart: false });
            }, { size, callbacks: callbacks() })).toBe(signed);
          }
        });

        it('signs nothing for a stream whose connection drops within an image', async () => {
          for (const [size, signed] of [['1536x1024', 0n], ['auto', 40_000n]] as const) {
            expect(await signedAfter((onResponse, onChunk, closeConnection) => {
              start(onResponse);
              onChunk(chunk(cut));
              closeConnection();
            }, { size, callbacks: callbacks() })).toBe(signed);
          }
        });

        it.each([
          ['within its data', cut, {}],
          ['before the blank line that closes it', event.slice(0, -1), {}],
          ['within its data, covered by the free allowance', cut, covered],
        ])('signs nothing for a stream that ends within an image: %s', async (_name, body, headers) => {
          for (const [size, signed] of [['1536x1024', 0n], ['auto', 40_000n]] as const) {
            // The event also spans the opening frame and the chunks.
            for (const opening of [0, 20]) {
              expect(await signedAfter((onResponse, onChunk) => {
                start(onResponse, body.slice(0, opening), headers);
                onChunk(chunk(body.slice(opening)));
                onChunk({ ...chunk(new Uint8Array(0)), done: true });
              }, { size, callbacks: callbacks() })).toBe(signed);
            }
          }
        });

        const text = (body: Uint8Array): string => Buffer.from(body).toString();
        let givenUp = new AbortController();
        const right = text(imageEvents(1536, 1024));
        const partial = text(imageEvents(1280, 720)).replace('.completed', '.partial_image');
        it.each([
          ['a wrong image without the blank line that closes it', text(event).slice(0, -1), 0n],
          ['a wrong image without a line break behind it', text(event).slice(0, -2), 0n],
          ['a preview with usage, then an image cut off', partial + text(cut), 0n],
          ['a wrong image, then one cut off', text(event) + text(cut), 0n],
          ['a right image, then one cut off', right + text(cut), 44_210n],
          ['a right image, then one with more usage that is not closed', right + right.replace('4160', '9000').slice(0, -1), 44_210n],
          ...['\n \n', '\n\t\n', '\r\n \r\n'].map((end): [string, string, bigint] => [
            `a right image, then usage that ${JSON.stringify(end)} does not close`, `${right}data: {"usage":{"input_tokens":50,"output_tokens":9000}}${end}`, 44_210n,
          ]),
          ...['\r\n\r', '\r\r', '\n\r'].map((end): [string, string, bigint] => [
            `a right image closed by ${JSON.stringify(end)} at the very end`, `${right.trimEnd()}${end}`, 44_210n,
          ]),
          ['a right image', right, 44_210n],
          ['a right image, with CRLF line breaks', right.replaceAll('\n', '\r\n'), 44_210n],
          ['a right image and an end marker', `${right}data: [DONE]`, 44_210n],
        ])('pays for the images and tokens of what arrived whole: %s', async (_name, body, cost) => {
          expect(await paidFor((onResponse, onChunk) => {
            start(onResponse);
            onChunk({ ...chunk(Buffer.from(body)), done: true });
          }, { callbacks: callbacks() })).toEqual({ signed: cost > 0n ? cost.toString() : null, verified: cost });
        });

        it.each<[string, Parameters<typeof signedAfter>[0]]>([
          ...[
            ['a closed event', ''], ['an end marker', 'data: [DONE]\n'], ['a named end marker', 'event: done\ndata: [DONE]\n'], ['a comment', ': keep-alive\n'],
          ].map(([name, end]): [string, Parameters<typeof signedAfter>[0]] => [`a stream that ends with ${name}`, (onResponse, onChunk) => {
            start(onResponse);
            onChunk(chunk(imageEvents(1536, 1024)));
            onChunk({ ...chunk(Buffer.from(end!)), done: true });
          }]),
          ['a stream of a linked image', (onResponse, onChunk) => {
            start(onResponse);
            onChunk({ ...chunk(Buffer.from('data: {"type":"image_generation.completed","url":"https://example.com/image.png"}\n\n')), done: true });
          }],
          ['a JSON answer', (onResponse) => onResponse(response(200, { data: [{ b64_json: png(1536, 1024) }] }), { streamingStart: false })],
          ['a connection that drops before the answer starts', (_onResponse, _onChunk, closeConnection) => closeConnection()],
          ['a caller that gives up within an image', (onResponse, onChunk) => {
            start(onResponse);
            onChunk(chunk(cut));
            givenUp.abort();
          }],
        ])('does not dispute the channel for %s', async (_name, answer) => {
          const disputed = vi.spyOn(BuyerPaymentManager.prototype, 'disputeChannel');
          givenUp = new AbortController();
          try {
            expect(await signedAfter(answer, { callbacks: callbacks(), signal: givenUp.signal })).toBe(40_000n);
            expect(disputed).not.toHaveBeenCalled();
          } finally {
            disputed.mockRestore();
          }
        });
      });

      it('signs nothing for an answer sent whole that ends within an event', async () => {
        const answer: Parameters<typeof signedAfter>[0] = (onResponse) => onResponse({
          requestId: 'image-request', statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: cut,
        }, { streamingStart: false });
        expect(await signedAfter(answer)).toBe(0n);
        expect(await signedAfter(answer, { size: 'auto' })).toBe(40_000n);
      });

      it.each<[string, Parameters<typeof signedAfter>[0], object]>([
        ['its opening frame is over the size limit', (onResponse) => start(onResponse, event), { maxStreamBufferBytes: 64 }],
        ['the event is over the size limit', (onResponse, onChunk) => { start(onResponse); onChunk(chunk(event)); }, { maxStreamBufferBytes: 64 }],
        ['the end of the event is over the size limit', (onResponse, onChunk) => {
          start(onResponse);
          onChunk(chunk(event.slice(0, -1)));
          onChunk(chunk(event.slice(-1)));
        }, { maxStreamBufferBytes: event.length - 1 }],
        ['the event is over the time limit', (onResponse, onChunk) => {
          start(onResponse);
          vi.advanceTimersByTime(2_000);
          onChunk(chunk(event));
        }, { maxStreamDurationMs: 1_000 }],
        ['the stream stalls within the event', (onResponse, onChunk) => {
          start(onResponse);
          onChunk(chunk(event.slice(0, -1)));
          vi.advanceTimersByTime(60_000);
        }, { requestTimeoutMs: 1_000 }],
      ])('signs nothing for a wrong image it broke off unread: %s', async (_name, answer, config) => {
        expect(await signedAfter(answer, { config })).toBe(0n);
        // With no size to miss, nothing can have been wrong.
        expect(await signedAfter(answer, { config, size: 'auto' })).toBe(40_000n);
      });

      describe.each<[string, (onResponse: ProxyAnswer, onChunk: (chunk: SerializedHttpResponseChunk) => unknown) => void]>([
        ['ends without its end marker', (onResponse, onChunk) => {
          start(onResponse);
          void Promise.resolve(onChunk({ ...chunk(new Uint8Array(16)), done: true })).catch(() => {});
        }],
        ['starts twice', (onResponse) => {
          start(onResponse);
          try { start(onResponse); } catch { /* the caller's own error */ }
        }],
      ])('a worker stream that %s', (_name, answer) => {
        it.each(['returns', 'aborts the request', 'throws'])('leaves its frame unread, and the channel signs nothing for it, when the callback told of it %s', async (reaction) => {
          const run = async (size: string) => {
            const worker = `0x${'9'.repeat(40)}`;
            const abort = new AbortController();
            const told = vi.fn(() => {
              if (reaction === 'aborts the request') abort.abort();
              if (reaction === 'throws') throw new Error('callback failed');
            });
            const signed = await signedAfter(answer as never, {
              size, signal: abort.signal, callbacks: { onResponseStart: vi.fn(), onResponseChunk: told },
              workerE2E: {
                failover: false,
                forget: vi.fn(),
                seal: async (_peer, request, _service, _assign, _channelId, options) => ({
                  recipients: options!.chooseRecipients!([worker], 1), recipientKeys: [{ worker, key: '0'.repeat(64) }], worker, request,
                  openBody: (body) => body, pushStream: () => event, verified: false, usageConsistent: true,
                  usage: { inputTokens: 0n, cachedInputTokens: 0n, outputTokens: 0n },
                }),
              },
            });
            expect(told).toHaveBeenCalledOnce();
            return signed;
          };
          expect(await run('1536x1024')).toBe(0n);
          expect(await run('auto')).toBe(40_000n);
        });
      });

      it('signs nothing for a wrong image the seller says its free allowance covered', async () => {
        const whole = (width: number, height: number) => ({ ...response(200, { data: [{ b64_json: png(width, height) }] }), headers: { 'content-type': 'application/json', ...covered } });
        expect(await signedAfter((onResponse) => onResponse(whole(1280, 720), { streamingStart: false }))).toBe(0n);
        expect(await signedAfter((onResponse) => onResponse(whole(1536, 1024), { streamingStart: false }))).toBe(40_000n);
        const abort = new AbortController();
        expect(await signedAfter((onResponse, onChunk) => {
          start(onResponse, undefined, covered);
          onChunk(chunk(event));
          abort.abort();
        }, { signal: abort.signal })).toBe(0n);
      });
    });

    describe('an answer that ends early', () => {
      const run = async (events: Uint8Array, end: (tools: { abort: AbortController; emit: (state: ConnectionState) => void }) => void, callbacks: object) => {
        const { handler, bpm, connection, recorded, sendProxyRequest } = realPayments();
        sendProxyRequest.mockImplementation((_request, onResponse, onChunk) => {
          onResponse({
            requestId: 'image-request', statusCode: 200, body: new Uint8Array(0),
            headers: { 'content-type': 'text/event-stream', [ANTSEED_STREAMING_RESPONSE_HEADER]: '1' },
          }, { streamingStart: true });
          (onChunk as (chunk: SerializedHttpResponseChunk) => void)({ requestId: 'image-request', data: events, done: false });
        });
        const abort = new AbortController();
        const outcome = handler.sendRequest(pricedPeer, imageRequest('1536x1024'), callbacks as never, { signal: abort.signal })
          .then(() => 'answered', (error: Error) => error.message);
        await vi.advanceTimersByTimeAsync(0);
        const emit = (state: ConnectionState) => {
          for (const [name, listener] of connection.on.mock.calls as unknown as Array<[string, (state: ConnectionState) => void]>) if (name === 'stateChange') listener(state);
        };
        end({ abort, emit });
        await vi.advanceTimersByTimeAsync(0);
        expect(await outcome).not.toBe('answered');
        // No longer held: it expires like any other.
        vi.advanceTimersByTime(PAST_CACHE_MS);
        expect(bpm.getRequestBilling('image-request')).toBeUndefined();
        return recorded.mock.calls.map(([, , record]) => record);
      };

      it.each<[string, Parameters<typeof run>[1]]>([
        ['times out', () => { vi.advanceTimersByTime(10 * 60_000); }],
        ['loses its connection', ({ emit }) => emit(ConnectionState.Closed)],
        ['is aborted for another reason', ({ abort }) => abort.abort(new Error('deadline'))],
        ['is given up by the caller', ({ abort }) => abort.abort()],
      ])('refuses the wrong image that came before it %s', async (_name, end) => {
        for (const callbacks of [{ onResponseStart: vi.fn(), onResponseChunk: vi.fn() }, { onResponseStart: vi.fn() }]) {
          expect(await run(imageEvents(1280, 720), end, callbacks)).toEqual([{ costUsdc: 0n, cutOff: true, refused: 'all' }]);
        }
      });

      it('owes nothing for a right image when the seller breaks it off', async () => {
        const records = await run(imageEvents(1536, 1024), ({ emit }) => emit(ConnectionState.Closed), { onResponseStart: vi.fn(), onResponseChunk: vi.fn() });
        expect(records).toEqual([{ costUsdc: 0n, cutOff: true }]);
      });
    });

    it.each(['streamed', 'whole'])('refuses a %s wrong answer whose callback aborts the request', async (kind) => {
      const { handler, recorded, sendProxyRequest } = realPayments();
      sendProxyRequest.mockImplementation((_request, onResponse, onChunk) => {
        if (kind === 'streamed') answerStream(onResponse, onChunk as never, imageEvents(1280, 720), 0);
        else onResponse(response(200, { data: [{ b64_json: png(1280, 720) }] }), { streamingStart: false });
      });
      const abort = new AbortController();
      const onResponseStart = vi.fn(() => abort.abort());
      await expect(handler.sendRequest(pricedPeer, imageRequest('1536x1024'), { onResponseStart }, { signal: abort.signal })).rejects.toThrow('aborted');
      expect(onResponseStart.mock.calls.map(([start]: unknown[]) => (start as SerializedHttpResponse).statusCode)).toEqual([502]);
      expect(recorded.mock.calls.map(([, , record]) => record)).toEqual([{ costUsdc: 0n, cutOff: true, refused: 'all' }]);
    });

    it('refuses a wrong image after a 402 whose payment outlived the billing cache', async () => {
      const { handler, negotiator, bpm, recorded, sendProxyRequest } = realPayments();
      const answers = [response(402, { error: 'payment_required', minBudgetPerRequest: '10000', suggestedAmount: '1000000' }), response(200, {
        data: [{ b64_json: png(1280, 720) }], usage: { input_tokens: 50, output_tokens: 4160 },
      })];
      sendProxyRequest.mockImplementation((_request, onResponse) => onResponse(answers.shift()!, { streamingStart: false }));
      vi.spyOn(negotiator, 'handle402').mockImplementation(async () => {
        vi.advanceTimersByTime(PAST_CACHE_MS);
        return { action: 'retry' } as never;
      });
      expect((await handler.sendRequest(pricedPeer, imageRequest('1536x1024'))).statusCode).toBe(502);
      expect(recorded.mock.calls.at(-1)![2]).toMatchObject({ costUsdc: 0n, refused: 'all' });
      // The seller's claim comes after the answer: the context is there to judge it, and gone later.
      expect(bpm.getRequestBilling('image-request')?.unitModel).toEqual(imageModel);
      vi.advanceTimersByTime(PAST_CACHE_MS);
      expect(bpm.getRequestBilling('image-request')).toBeUndefined();
    });
  });

  describe('the receipt kept for a request that moves on to another seller', () => {
    const right = response(200, { data: [{ b64_json: png(1536, 1024) }] });
    const demand = response(402, { error: 'payment_required', minBudgetPerRequest: '10000', suggestedAmount: '100000' });
    const first = { ...imagePeer, capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1] } as BuyerPeerView;
    /** The first seller's image is refused; the second answers with `second`. */
    const twoSellers = (second: SerializedHttpResponse, secondCapabilities: string[], paid = false) => {
      const other = { ...imagePeer, peerId: toPeerId('7'.repeat(40)), capabilities: secondCapabilities } as BuyerPeerView;
      const stored = new Map<string, string | undefined>();
      const receipts: Array<(receipt: unknown) => void> = [];
      const answers = [smaller, second, paid ? second : right];
      let failing = 0;
      const stuck = new Set<string>();
      const deletes: string[] = [];
      const handler = new BuyerRequestHandler({}, {
        localPeerId: toPeerId('4'.repeat(40)),
        negotiator: {
          getOrCreatePaymentMux: vi.fn(() => ({})), trackRequestBillingContext: vi.fn(), estimateCostFromResponse: vi.fn(), bpm: makeBpm(),
          handle402: vi.fn(async (answer: SerializedHttpResponse) => (paid ? { action: 'retry' } : { action: 'return', response: answer })),
        } as never,
        verificationStorage: {
          insertResponseAuth: (record: StoredResponseAuth, context?: ResponseAuthContext) => { stored.set(record.requestId, context?.sellerPeerId); },
          deleteResponseAuth: (requestId: string) => {
            deletes.push(requestId);
            if (stuck.has(requestId)) throw new Error('constraint failed');
            if (failing > 0) {
              failing -= 1;
              throw new Error('database is locked');
            }
            stored.delete(requestId);
          },
        },
        verificationSampler: null,
        getConnection: async () => ({ state: ConnectionState.Connected, send: vi.fn(), on: vi.fn(), off: vi.fn() }) as never,
        getMux: () => ({
          sendProxyRequest: (_request: SerializedHttpRequest, onResponse: ProxyAnswer) => onResponse(answers.shift() ?? right, { streamingStart: false }),
          cancelProxyRequest: vi.fn(),
        } as never),
        getVerificationMux: () => ({ waitForResponseAuth: vi.fn(() => new Promise((resolve) => { receipts.push(resolve); })) } as never),
        registerPaymentMux: vi.fn(),
      });
      const arrives = (index: number, peer: BuyerPeerView): void => receipts[index]?.({
        version: 1, requestId: 'image-request', buyerPeerId: '4'.repeat(40), sellerPeerId: peer.peerId, advertisedService: 'image', provider: 'openai',
        statusCode: 200, requestHash: 'e'.repeat(64), responseHash: 'f'.repeat(64), responseStartedAt: 1, responseCompletedAt: 2, signature: '00',
      });
      const send = async (peer: BuyerPeerView, requestId = 'image-request'): Promise<number> =>
        (await handler.sendRequest(peer, { ...imageRequest('1536x1024'), requestId })).statusCode;
      const kept = () => [...stored.values()];
      return { other, receipts, arrives, send, kept, stored, stuck, deletes, failDeletes: (count: number) => { failing = count; } };
    };

    it.each([
      ['comes later', [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1], false],
      ['comes later and the other seller sends none', [], false],
      ['is stored already', [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1], true],
      ['is stored already and the other seller sends none', [], true],
    ])('is that of the answer it delivered when the refused seller\'s receipt %s', async (_name, secondCapabilities, storedAlready) => {
      const { other, receipts, arrives, send, kept } = twoSellers(right, secondCapabilities);
      const delivered = secondCapabilities.length > 0 ? [other.peerId] : [];
      expect(await send(first)).toBe(502);
      if (storedAlready) {
        arrives(0, first);
        await vi.waitFor(() => expect(kept()).toEqual([first.peerId]));
      }
      expect(await send(other)).toBe(200);
      // Until the delivered answer's own receipt comes, there is none.
      expect(kept()).toEqual([]);
      expect(receipts).toHaveLength(1 + delivered.length);
      arrives(1, other);
      await vi.waitFor(() => expect(kept()).toEqual(delivered));
      arrives(0, first);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(kept()).toEqual(delivered);
    });

    const behind = response(402, { error: 'payment_required', requiredCumulativeAmount: '500000', currentAcceptedCumulative: '100000', reserveMaxAmount: '1000000' });
    it.each([
      ['demand for payment', 'before', demand, 402, true], ['demand for payment', 'after', demand, 402, false],
      ['demand for more than was just paid', 'before', behind, 503, true], ['demand for more than was just paid', 'after', behind, 503, false],
    ] as const)('is none when the other seller\'s %s ends it, the refused one\'s coming %s that', async (_name, _when, second, status, storedAlready) => {
      const { other, arrives, send, kept } = twoSellers(second, [], status === 503);
      expect(await send(first)).toBe(502);
      if (storedAlready) {
        arrives(0, first);
        await vi.waitFor(() => expect(kept()).toEqual([first.peerId]));
      }
      expect(await send(other)).toBe(status);
      if (!storedAlready) arrives(0, first);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(kept()).toEqual([]);
    });

    it.each([
      ['with none from the other', []],
      ['with one from the other', [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1]],
    ])('is dropped at the next chance when it could not be deleted, %s', async (_name, secondCapabilities) => {
      const { other, arrives, send, kept, failDeletes } = twoSellers(right, secondCapabilities);
      expect(await send(first)).toBe(502);
      arrives(0, first);
      await vi.waitFor(() => expect(kept()).toEqual([first.peerId]));
      failDeletes(1);
      expect(await send(other)).toBe(200);
      expect(kept()).toEqual([]);
      arrives(1, other);
      await vi.waitFor(() => expect(kept()).toEqual(secondCapabilities.length > 0 ? [other.peerId] : []));
    });

    it('is dropped by a later request when every delete of its own failed, but not once the delivered answer\'s took its place', async () => {
      for (const secondCapabilities of [[], [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1]]) {
        const { other, arrives, send, kept, failDeletes } = twoSellers(right, secondCapabilities);
        const delivered = secondCapabilities.length > 0 ? [other.peerId] : [];
        expect(await send(first)).toBe(502);
        arrives(0, first);
        await vi.waitFor(() => expect(kept()).toEqual([first.peerId]));
        failDeletes(2);
        expect(await send(other)).toBe(200);
        arrives(1, other);
        failDeletes(0);
        if (delivered.length > 0) await vi.waitFor(() => expect(kept()).toEqual(delivered));
        else expect(kept()).toEqual([first.peerId]);
        expect(await send(first, 'another-request')).toBe(200);
        expect(kept()).toEqual(delivered);
      }
    });

    it('is dropped soon after when no other request comes', async () => {
      const { other, arrives, send, kept, failDeletes } = twoSellers(right, []);
      expect(await send(first)).toBe(502);
      arrives(0, first);
      await vi.waitFor(() => expect(kept()).toEqual([first.peerId]));
      vi.useFakeTimers();
      try {
        failDeletes(3);
        expect(await send(other)).toBe(200);
        expect(kept()).toEqual([first.peerId]);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(kept()).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('is not asked for without end while it cannot be deleted', async () => {
      const { send, stuck, deletes } = twoSellers(right, []);
      stuck.add('image-request');
      vi.useFakeTimers();
      try {
        expect(await send(first)).toBe(502);
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        const tried = deletes.length;
        expect(tried).toBeGreaterThan(2);
        expect(tried).toBeLessThan(20);
        await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
        expect(deletes).toHaveLength(tried);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      ['251 of them, before the first of the later tries', 251, 0],
      ['51 of them, before the last of the later tries', 51, 60_000 - 1],
    ])('is dropped with all others once the store is free again, with no further request: %s', async (_name, count, before) => {
      const { send, stored, stuck, deletes } = twoSellers(right, []);
      vi.useFakeTimers();
      try {
        for (let i = 0; i < count; i += 1) {
          stored.set(`stale-${i}`, first.peerId);
          stuck.add(`stale-${i}`);
          await send(first, `stale-${i}`);
        }
        if (before > 0) await vi.advanceTimersByTimeAsync(250 + 1_000 + 4_000 + 15_000 + before / 2);
        stuck.clear();
        deletes.length = 0;
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        expect(stored.size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('is dropped together with many others in small steps', async () => {
      const { send, stored, stuck, deletes } = twoSellers(right, []);
      vi.useFakeTimers();
      try {
        for (let i = 0; i < 120; i += 1) {
          stored.set(`stale-${i}`, first.peerId);
          stuck.add(`stale-${i}`);
          await send(first, `stale-${i}`);
        }
        stuck.clear();
        deletes.length = 0;
        const steps: number[] = [];
        while (vi.getTimerCount() > 0) {
          const tried = deletes.length;
          await vi.advanceTimersToNextTimerAsync();
          steps.push(deletes.length - tried);
        }
        expect(stored.size).toBe(0);
        expect(Math.max(...steps)).toBeLessThanOrEqual(50);
      } finally {
        vi.useRealTimers();
      }
    });

    it('is dropped while another one still cannot be', async () => {
      const { send, stored, stuck } = twoSellers(right, []);
      for (const requestId of ['stuck', 'stale']) {
        stored.set(requestId, first.peerId);
        stuck.add(requestId);
        await send(first, requestId);
      }
      stuck.delete('stale');
      expect(await send(first, 'another-request')).toBe(200);
      expect([...stored.keys()]).toEqual(['stuck']);
    });
  });

  it('delivers an answer whose earlier receipt cannot be dropped', async () => {
    const { handler } = makeHandler([smaller]);
    (handler as unknown as { _deps: { verificationStorage: unknown } })._deps.verificationStorage = {
      insertResponseAuth: vi.fn(), deleteResponseAuth: () => { throw new Error('database is locked'); },
    };
    expect((await handler.sendRequest(imagePeer, imageRequest('1280x720'))).statusCode).toBe(200);
  });
});
