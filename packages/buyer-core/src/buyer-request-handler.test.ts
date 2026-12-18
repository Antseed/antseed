import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BuyerRequestHandler, isRequestFreeByPrice, isRouteFreeByPrice, selectBillingRoute, stripPeerControlledResponseHeaders, videoJobEndedWithoutVideo } from './buyer-request-handler.js';
import { ANTSEED_STREAMING_RESPONSE_HEADER, VIDEO_DOWNLOAD_STREAM_HEADER, VIDEO_DOWNLOAD_STREAM_VERSION, VIDEO_TOO_LARGE_CODE } from '@antseed/protocol/http';
import { ConnectionState, toPeerId } from '@antseed/protocol';
import type { BuyerPeerView, ResponseAuthContext, StoredResponseAuth } from './interfaces.js';
import { createResponseAuthPayload, hashRequest } from './response-auth.js';
import { BuyerPaymentNegotiator } from './buyer-payment-negotiator.js';
import { computeCostUsdc, estimateTokensFromBytesSampled } from './pricing.js';
import { usageForBilling } from './estimated-usage.js';
import { WORKER_E2E_CAPABILITY, workerE2EProviderCapability, type WorkerE2EClient } from './worker-e2e.js';
import { Wallet } from 'ethers';
import { faultCodeOf } from './errors.js';
import type { ProxyMux } from './proxy-mux.js';
import { CONNECTION_CAPABILITY_RESPONSE_AUTH_V1 } from '@antseed/protocol/messages';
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

function makeHandler(responses: SerializedHttpResponse[], freeTierDelegationsHeader?: () => string | null, channelBinding: string | null = null) {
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
    bpm: { clearRequestBilling: vi.fn(), markRequestCovered: vi.fn(), releaseRequestCoverage: vi.fn(), beginPaidRequest: vi.fn(), endPaidRequest: vi.fn(), trackVideoRetrieve: vi.fn(() => true), videoJobDuration: vi.fn(() => undefined), videoDeliveryUnsaved: vi.fn(() => false), recordVideoDelivered: vi.fn(), recordVideoFailed: vi.fn(), getActiveSession: vi.fn(() => null), getResponseAuthChannelId: vi.fn(() => null), isOpeningReservePending: vi.fn(() => false), isWorkerSeller: vi.fn(() => false) },
    handle402,
    applyExternalSpendingAuth: vi.fn(async () => {}),
  };
  const connection = { state: ConnectionState.Connected, send: vi.fn(), on: vi.fn(), off: vi.fn(), channelBinding };
  const handler = new BuyerRequestHandler({}, {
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
    // Counts the in-flight requests to the seller, including this one.
    expect(handle402).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), expect.anything(), expect.anything(), 3);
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
      negotiator: { getOrCreatePaymentMux: vi.fn(() => ({})), trackRequestBillingContext: vi.fn(), estimateCostFromResponse: vi.fn() } as never,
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
});

describe('BuyerRequestHandler bounded streaming buffer', () => {
  const encoder = new TextEncoder();

  function makeStreamingHarness(options: {
    maxStreamBufferBytes: number;
    negotiator?: BuyerPaymentNegotiator | null;
    verificationStorage?: { insertResponseAuth: (record: StoredResponseAuth, context?: ResponseAuthContext) => void } | null;
    waitForResponseAuth?: () => Promise<StoredResponseAuth>;
    workerE2E?: WorkerE2EClient | null;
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
        negotiator: options.negotiator ?? null,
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
    ) => {
      onResponse!({
        requestId,
        statusCode,
        headers: {
          [ANTSEED_STREAMING_RESPONSE_HEADER]: '1',
          ...headers,
        },
        body: new Uint8Array(0),
      }, { streamingStart: true });
    };
    const emitChunk = (chunk: SerializedHttpResponseChunk) => onChunk!(chunk);
    return { handler, cancelProxyRequest, waitUntilRegistered: () => registered, emitStart, emitChunk };
  }

  function makeRealNegotiator() {
    const billingMap = new Map<string, unknown>();
    const recordDeliveredResponse = vi.fn();
    const recordAndPersistTokens = vi.fn();
    const bpm = {
      getRequestBilling: vi.fn((requestId: string) => billingMap.get(requestId)),
      getSessionPricing: vi.fn(() => null),
      trackRequestBilling: vi.fn((requestId: string, entry: unknown) => { billingMap.set(requestId, entry); }),
      trackRequestService: vi.fn(),
      clearRequestBilling: vi.fn(),
      markRequestCovered: vi.fn(),
      releaseRequestCoverage: vi.fn(),
      beginPaidRequest: vi.fn(),
      endPaidRequest: vi.fn(),
      trackVideoRetrieve: vi.fn(() => false),
      videoJobDuration: vi.fn(() => undefined),
      videoDeliveryUnsaved: vi.fn(() => false),
      recordVideoDelivered: vi.fn(),
      recordVideoFailed: vi.fn(),
      getActiveSession: vi.fn(() => null),
      getResponseAuthChannelId: vi.fn(() => null),
      isOpeningReservePending: vi.fn(() => false),
      isWorkerSeller: vi.fn(() => false),
      recordDeliveredResponse,
      recordAndPersistTokens,
      maxVideoRequestUsdc: 100_000_000n,
    };
    const negotiator = new BuyerPaymentNegotiator(
      { peerId: toPeerId('4'.repeat(40)), wallet: new Wallet(`0x${'11'.repeat(32)}`) } as never,
      bpm as never,
      null,
      null,
      null,
      {},
      { emit: () => true },
    );
    return { negotiator, bpm, recordDeliveredResponse, recordAndPersistTokens };
  }

  it('bounds retained response body memory on receipted chunked SSE (no content-length) while preserving billing, metadata, and signature checks', async () => {
    const sellerWallet = new Wallet(`0x${'45'.repeat(32)}`);
    const sellerPeerId = toPeerId(sellerWallet.address.slice(2).toLowerCase());
    const buyerPeerId = toPeerId('4'.repeat(40));
    const pricing = { inputUsdPerMillion: 1, cachedInputUsdPerMillion: 0.1, outputUsdPerMillion: 2 };
    const peer: BuyerPeerView = {
      ...chatPeer(pricing),
      peerId: sellerPeerId,
      capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1],
    };
    const { negotiator, recordDeliveredResponse, recordAndPersistTokens } = makeRealNegotiator();
    const startEvent = encoder.encode(
      `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 20, cache_read_input_tokens: 15_000, output_tokens: 1 } } })}\n\n`,
    );
    const deltaChunk = encoder.encode(
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'x'.repeat(950) } })}\n\n`,
    );
    const endEvent = encoder.encode(
      `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', usage: { input_tokens: 20, output_tokens: 250 } })}\n\n`,
    );
    const fullBody = Buffer.concat([startEvent, ...Array.from({ length: 64 }, () => deltaChunk), endEvent]);
    const req = chatRequest('bounded-sse-1');
    const validReceipt = createResponseAuthPayload({
      request: { ...req, headers: { ...req.headers, 'x-antseed-provider': 'openai' } },
      response: { requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: fullBody },
      buyerPeerId,
      sellerPeerId,
      advertisedService: 'k3',
      provider: 'openai',
      responseStartedAt: 1,
      responseCompletedAt: 2,
    }, sellerWallet);

    const insertedAuth: StoredResponseAuth[] = [];
    const maxStreamBufferBytes = 512;
    const { handler, waitUntilRegistered, emitStart, emitChunk } = makeStreamingHarness({
      maxStreamBufferBytes,
      negotiator,
      verificationStorage: { insertResponseAuth: (record) => { insertedAuth.push(record); } },
      waitForResponseAuth: vi.fn(async () => ({ ...validReceipt, receivedAt: 0, verified: false, verificationError: null })),
    });

    const forwarded: Uint8Array[] = [];
    const pending = handler.sendRequest(peer, req, {
      onResponseStart: () => {},
      onResponseChunk: (chunk) => {
        if (chunk.data.length > 0) forwarded.push(chunk.data);
      },
    }, { captureResponseAuthPreimages: true });
    await waitUntilRegistered();

    // Existing sellers strip content-length on SSE start headers.
    emitStart(req.requestId, 200, { 'content-type': 'text/event-stream' });
    await emitChunk({ requestId: req.requestId, data: startEvent, done: false });
    for (let i = 0; i < 64; i++) {
      await emitChunk({ requestId: req.requestId, data: deltaChunk, done: false });
    }
    await emitChunk({ requestId: req.requestId, data: endEvent, done: true });

    const res = await pending;
    expect(res.statusCode).toBe(200);
    expect(forwarded).toHaveLength(66);
    expect(res.body.length).toBeLessThanOrEqual(maxStreamBufferBytes);
    // Completion metadata carries full-stream usage for downstream routing & telemetry.
    expect(res.streamedUsage).toEqual({
      bodyTruncated: true,
      reportedUsage: { inputTokens: 15_020, freshInputTokens: 20, cachedInputTokens: 15_000, outputTokens: 250 },
      estimatedChatOutputTokens: null,
    });
    const expectedCost = computeCostUsdc(20, 250, pricing, 15_000);
    expect(recordDeliveredResponse).toHaveBeenCalledWith(peer.peerId, req.requestId, {
      costUsdc: expectedCost,
      service: 'k3',
      usage: { inputTokens: 15_020n, cachedInputTokens: 15_000n, outputTokens: 250n },
    });
    expect(recordAndPersistTokens).toHaveBeenCalledWith(peer.peerId, 15_020, 250);
    // Receipt records transparent truncation instead of aborting the live stream or flagging response_hash_mismatch.
    await vi.waitFor(() => expect(insertedAuth).toHaveLength(1));
    expect(insertedAuth[0]!.verified).toBe(false);
    expect(insertedAuth[0]!.verificationError).toBe('response_body_truncated');
    expect(insertedAuth[0]!.responsePreimage).toBeNull();

    // Forged signature on a truncated chunked SSE stream is still caught as invalid_signature.
    const forgedAuth: StoredResponseAuth[] = [];
    const req2 = chatRequest('bounded-sse-forged-sig');
    const forgedReceipt = { ...validReceipt, requestId: req2.requestId, requestHash: hashRequest({ ...req2, headers: { ...req2.headers, 'x-antseed-provider': 'openai' } }), signature: '00'.repeat(65) };
    const h2 = makeStreamingHarness({
      maxStreamBufferBytes: 128,
      verificationStorage: { insertResponseAuth: (record) => { forgedAuth.push(record); } },
      waitForResponseAuth: vi.fn(async () => ({ ...forgedReceipt, receivedAt: 0, verified: false, verificationError: null })),
    });
    const p2 = h2.handler.sendRequest(peer, req2, { onResponseStart: () => {}, onResponseChunk: () => {} });
    await h2.waitUntilRegistered();
    h2.emitStart(req2.requestId, 200, { 'content-type': 'text/event-stream' });
    await h2.emitChunk({ requestId: req2.requestId, data: deltaChunk, done: true });
    await p2;
    await vi.waitFor(() => expect(forgedAuth).toHaveLength(1));
    expect(forgedAuth[0]!.verified).toBe(false);
    expect(forgedAuth[0]!.verificationError).toBe('invalid_signature');
  });

  it('preserves full-stream fallback chat billing when an overflowing SSE stream reports no usage', async () => {
    const pricing = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
    const peer = chatPeer(pricing);
    const { negotiator, recordDeliveredResponse } = makeRealNegotiator();
    const { handler, waitUntilRegistered, emitStart, emitChunk } = makeStreamingHarness({
      maxStreamBufferBytes: 256,
      negotiator,
    });
    const req = chatRequest('no-usage-overflow');
    const sentence = 'Seeds store a young plant, its food and a coat. ';
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < 40; i++) {
      chunks.push(encoder.encode(`data: ${JSON.stringify({ object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: sentence } }] })}\n\n`));
    }
    const doneChunk = encoder.encode('data: [DONE]\n\n');
    const fullBody = Buffer.concat([...chunks, doneChunk]);
    // Exact full-stream estimate the seller computes from the complete body.
    const sellerEstimate = usageForBilling(req.body, { statusCode: 200, body: fullBody });
    expect(sellerEstimate.estimated).toBe(true);

    const pending = handler.sendRequest(peer, req, { onResponseStart: () => {}, onResponseChunk: () => {} });
    await waitUntilRegistered();
    emitStart(req.requestId);
    for (const part of chunks) {
      await emitChunk({ requestId: req.requestId, data: part, done: false });
    }
    await emitChunk({ requestId: req.requestId, data: doneChunk, done: true });

    const res = await pending;
    expect(res.body.length).toBe(256);
    expect(res.streamedUsage?.bodyTruncated).toBe(true);
    expect(res.streamedUsage?.reportedUsage).toBeNull();
    expect(res.streamedUsage?.estimatedChatOutputTokens).toBe(sellerEstimate.usage.outputTokens);
    expect(usageForBilling(req.body, res)).toEqual(sellerEstimate);
    expect(recordDeliveredResponse).toHaveBeenCalledWith(peer.peerId, req.requestId, {
      costUsdc: computeCostUsdc(sellerEstimate.usage.freshInputTokens, sellerEstimate.usage.outputTokens, pricing),
      service: 'k3',
      usage: {
        inputTokens: BigInt(sellerEstimate.usage.inputTokens),
        cachedInputTokens: 0n,
        outputTokens: BigInt(sellerEstimate.usage.outputTokens),
      },
    });
  });

  it('fails closed on non-SSE streams exceeding maxStreamBufferBytes even when onResponseChunk is set', async () => {
    for (const headers of [
      { 'content-type': 'application/json' },
      { 'content-type': 'image/png' },
      {},
    ]) {
      const { handler, cancelProxyRequest, waitUntilRegistered, emitStart, emitChunk } = makeStreamingHarness({
        maxStreamBufferBytes: 128,
      });
      const req = chatRequest('non-sse-overflow');
      const forwarded: Uint8Array[] = [];
      const pending = handler.sendRequest(chatPeer({ inputUsdPerMillion: 0, outputUsdPerMillion: 0 }), req, {
        onResponseStart: () => {},
        onResponseChunk: (chunk) => { forwarded.push(chunk.data); },
      });
      await waitUntilRegistered();

      emitStart(req.requestId, 200, headers);
      await emitChunk({ requestId: req.requestId, data: new Uint8Array(100), done: false });
      await emitChunk({ requestId: req.requestId, data: new Uint8Array(100), done: true });

      const err = await pending.catch((e: unknown) => e);
      expect(faultCodeOf(err)).toBe('buyer-stream-limit');
      expect(cancelProxyRequest).toHaveBeenCalledWith(req.requestId);
      expect(forwarded).toHaveLength(1);
    }
  });

  const padChunk = encoder.encode(`: ${'p'.repeat(250)}\n\n`);
  const finalChunk = encoder.encode(`data: ${JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`);
  const fullDeclaredBody = Buffer.concat([padChunk, padChunk, padChunk, finalChunk]);
  const tamperedPadChunk = (() => {
    const copy = new Uint8Array(padChunk);
    copy[4] ^= 0x01;
    return copy;
  })();

  it.each([
    {
      name: 'valid declared-length SSE matches real seller hashResponse()',
      signedBody: fullDeclaredBody,
      firstDeliveredChunk: padChunk,
      declaredLength: fullDeclaredBody.length,
      capturePreimages: true,
      expectedValid: true,
      expectedError: null,
    },
    {
      name: 'tampered early evicted byte fails response_hash_mismatch',
      signedBody: fullDeclaredBody,
      firstDeliveredChunk: tamperedPadChunk,
      declaredLength: fullDeclaredBody.length,
      capturePreimages: false,
      expectedValid: false,
      expectedError: 'response_hash_mismatch',
    },
    {
      name: 'declared length mismatch fails response_hash_mismatch even against a forged tail receipt',
      signedBody: fullDeclaredBody.subarray(fullDeclaredBody.length - 128),
      firstDeliveredChunk: padChunk,
      declaredLength: fullDeclaredBody.length + 100,
      capturePreimages: true,
      expectedValid: false,
      expectedError: 'response_hash_mismatch',
    },
  ])('incremental ResponseAuth on declared-length SSE overflow: $name', async ({
    signedBody,
    firstDeliveredChunk,
    declaredLength,
    capturePreimages,
    expectedValid,
    expectedError,
  }) => {
    const sellerWallet = new Wallet(`0x${'44'.repeat(32)}`);
    const sellerPeerId = toPeerId(sellerWallet.address.slice(2).toLowerCase());
    const buyerPeerId = toPeerId('4'.repeat(40));
    const peer: BuyerPeerView = {
      peerId: sellerPeerId,
      providers: ['openai'],
      providerPricing: { openai: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } },
      capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1],
    };
    const req = chatRequest(`declared-auth-${declaredLength}-${String(expectedValid)}`);
    const headers = { 'content-type': 'text/event-stream', 'content-length': String(declaredLength) };
    const receipt = createResponseAuthPayload({
      request: { ...req, headers: { ...req.headers, 'x-antseed-provider': 'openai' } },
      response: { requestId: req.requestId, statusCode: 200, headers, body: signedBody },
      buyerPeerId,
      sellerPeerId,
      advertisedService: 'k3',
      provider: 'openai',
      responseStartedAt: 1,
      responseCompletedAt: 2,
    }, sellerWallet);

    const inserted: StoredResponseAuth[] = [];
    const h = makeStreamingHarness({
      maxStreamBufferBytes: 128,
      verificationStorage: { insertResponseAuth: (record) => { inserted.push(record); } },
      waitForResponseAuth: vi.fn(async () => ({ ...receipt, receivedAt: 0, verified: false, verificationError: null })),
    });
    const pending = h.handler.sendRequest(
      peer,
      req,
      { onResponseStart: () => {}, onResponseChunk: () => {} },
      { captureResponseAuthPreimages: capturePreimages },
    );
    await h.waitUntilRegistered();
    h.emitStart(req.requestId, 200, headers);
    await h.emitChunk({ requestId: req.requestId, data: firstDeliveredChunk, done: false });
    await h.emitChunk({ requestId: req.requestId, data: padChunk, done: false });
    await h.emitChunk({ requestId: req.requestId, data: padChunk, done: false });
    await h.emitChunk({ requestId: req.requestId, data: finalChunk, done: true });

    const res = await pending;
    expect(res.body.length).toBe(128);
    await vi.waitFor(() => expect(inserted).toHaveLength(1));
    expect(inserted[0]!.verified).toBe(expectedValid);
    expect(inserted[0]!.verificationError).toBe(expectedError);
    if (capturePreimages) expect(inserted[0]!.responsePreimage).toBeNull();
  });

  it('keeps the caller-abort charge ceiling strictly buyer-derived even when a hostile seller emits inflated interim usage', async () => {
    const pricing = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
    const peer = chatPeer(pricing);
    const { negotiator, recordDeliveredResponse } = makeRealNegotiator();
    const { handler, waitUntilRegistered, emitStart, emitChunk } = makeStreamingHarness({
      maxStreamBufferBytes: 256,
      negotiator,
    });
    const controller = new AbortController();
    const req = chatRequest('abort-inflated-usage');
    const pending = handler.sendRequest(peer, req, {
      onResponseStart: () => {},
      onResponseChunk: () => {},
    }, { signal: controller.signal });
    await waitUntilRegistered();

    emitStart(req.requestId);
    const c1 = encoder.encode(
      `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 999_999, output_tokens: 999_999 } } })}\n\n`,
    );
    const c2 = encoder.encode(
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'hello '.repeat(60) } })}\n\n`,
    );
    const c3 = encoder.encode(
      `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', usage: { input_tokens: 999_999, output_tokens: 999_999 } })}\n\n`,
    );
    await emitChunk({ requestId: req.requestId, data: c1, done: false });
    await emitChunk({ requestId: req.requestId, data: c2, done: false });
    await emitChunk({ requestId: req.requestId, data: c3, done: false });
    controller.abort();

    await expect(pending).rejects.toThrow(/aborted/);
    expect(recordDeliveredResponse).toHaveBeenCalledOnce();
    const recorded = recordDeliveredResponse.mock.calls[0]![2] as { costUsdc: bigint; cutOff: boolean };
    expect(recorded.cutOff).toBe(true);
    // Must stay within buyer-derived prompt + received-bytes bounds, never inflated to 999_999 tokens.
    const inflatedCost = computeCostUsdc(999_999, 999_999, pricing);
    expect(recorded.costUsdc).toBeLessThan(inflatedCost / 100n);
    const localPromptTokens = estimateTokensFromBytesSampled(req.body);
    const fullReceived = Buffer.concat([c1, c2, c3]);
    const localFullBytesCost = computeCostUsdc(localPromptTokens, estimateTokensFromBytesSampled(fullReceived), pricing);
    expect(recorded.costUsdc).toBeLessThanOrEqual(localFullBytesCost * 2n);
  });

  it('falls back to the default buffer cap when configured maxStreamBufferBytes is NaN or <= 0', async () => {
    for (const invalid of [Number.NaN, 0, -10, Number.POSITIVE_INFINITY]) {
      const { handler, waitUntilRegistered, emitStart, emitChunk } = makeStreamingHarness({
        maxStreamBufferBytes: invalid,
      });
      const req = chatRequest(`invalid-cap-${String(invalid)}`);
      const pending = handler.sendRequest(chatPeer({ inputUsdPerMillion: 0, outputUsdPerMillion: 0 }), req);
      await waitUntilRegistered();
      emitStart(req.requestId);
      await emitChunk({ requestId: req.requestId, data: new Uint8Array([1, 2, 3]), done: true });
      const res = await pending;
      expect([...res.body]).toEqual([1, 2, 3]);
    }
  });

  it('detaches oversized single chunks in callback mode so dropped prefix backing buffers are not retained', async () => {
    const maxStreamBufferBytes = 256;
    const { negotiator, recordDeliveredResponse } = makeRealNegotiator();
    const { handler, waitUntilRegistered, emitStart, emitChunk } = makeStreamingHarness({ maxStreamBufferBytes, negotiator });
    const pricing = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
    const peer = chatPeer(pricing);
    const req = chatRequest('single-oversized-chunk');

    const pending = handler.sendRequest(peer, req, {
      onResponseStart: () => {},
      onResponseChunk: () => {},
    });
    await waitUntilRegistered();

    emitStart(req.requestId);
    const bigPayload = encoder.encode(
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'a'.repeat(4_000) } }] })}\n\n`
      + `data: ${JSON.stringify({ usage: { prompt_tokens: 100, completion_tokens: 400 } })}\n\n`
      + `data: [DONE]\n\n`,
    );
    await emitChunk({ requestId: req.requestId, data: bigPayload, done: true });

    const res = await pending;
    expect(res.body.length).toBe(maxStreamBufferBytes);
    expect(res.body.buffer.byteLength).toBeLessThanOrEqual(maxStreamBufferBytes);
    expect(recordDeliveredResponse).toHaveBeenCalledWith(peer.peerId, req.requestId, {
      costUsdc: computeCostUsdc(100, 400, pricing),
      service: 'k3',
      usage: { inputTokens: 100n, cachedInputTokens: 0n, outputTokens: 400n },
    });
  });

  it('bounds decrypted plaintext on sealed worker streams even in callback mode', async () => {
    const sellerWallet = new Wallet(`0x${'22'.repeat(32)}`);
    const peer: BuyerPeerView = {
      peerId: toPeerId(sellerWallet.address.slice(2).toLowerCase()),
      providers: ['colony-pool'],
      providerPricing: { 'colony-pool': { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } },
      capabilities: [WORKER_E2E_CAPABILITY, workerE2EProviderCapability('colony-pool')],
    };
    const workerE2E: WorkerE2EClient = {
      failover: false,
      forget: vi.fn(),
      seal: async (_p, request) => ({
        recipients: ['0x' + '9'.repeat(40)],
        recipientKeys: [{ worker: '0x' + '9'.repeat(40), key: '0'.repeat(64) }],
        worker: '0x' + '9'.repeat(40),
        request,
        openBody: (body) => body,
        // Simulate expansion: small wire chunk decrypts to > maxStreamBufferBytes plaintext.
        pushStream: () => new Uint8Array(600),
        verified: true,
        usageConsistent: true,
        usage: { inputTokens: 0n, cachedInputTokens: 0n, outputTokens: 0n },
      }),
    };
    const { handler, cancelProxyRequest, waitUntilRegistered, emitStart, emitChunk } = makeStreamingHarness({
      maxStreamBufferBytes: 256,
      workerE2E,
    });
    const forwarded: Uint8Array[] = [];
    const req = chatRequest('sealed-expanded');
    const pending = handler.sendRequest(peer, req, {
      onResponseStart: () => {},
      onResponseChunk: (chunk) => { forwarded.push(chunk.data); },
    });
    await waitUntilRegistered();

    emitStart(req.requestId);
    await emitChunk({ requestId: req.requestId, data: new Uint8Array(32), done: false });
    await emitChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });

    const err = await pending.catch((e: unknown) => e);
    expect(faultCodeOf(err)).toBe('buyer-stream-limit');
    expect(cancelProxyRequest).toHaveBeenCalledWith(req.requestId);
    expect(forwarded).toHaveLength(0);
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

    const err = await pending.catch((e: unknown) => e);
    expect(faultCodeOf(err)).toBe('peer-protocol-violation');
    expect(cancelProxyRequest).toHaveBeenCalledWith(req.requestId);
  });

  it('keeps full response body and ResponseAuth verification intact when a callback stream fits within maxStreamBufferBytes', async () => {
    const sellerWallet = new Wallet(`0x${'33'.repeat(32)}`);
    const sellerPeerId = toPeerId(sellerWallet.address.slice(2).toLowerCase());
    const buyerPeerId = toPeerId('4'.repeat(40));
    const peer: BuyerPeerView = {
      peerId: sellerPeerId,
      providers: ['openai'],
      providerPricing: { openai: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } },
      capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1],
    };
    const req = chatRequest('under-limit-sse');
    const sseBody = encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hi' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`);
    const expectedWireRequest: SerializedHttpRequest = {
      ...req,
      headers: { ...req.headers, 'x-antseed-provider': 'openai' },
    };
    const receipt = createResponseAuthPayload({
      request: expectedWireRequest,
      response: {
        requestId: req.requestId,
        statusCode: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: sseBody,
      },
      buyerPeerId,
      sellerPeerId,
      advertisedService: 'k3',
      provider: 'openai',
      responseStartedAt: 1,
      responseCompletedAt: 2,
    }, sellerWallet);

    const inserted: StoredResponseAuth[] = [];
    const { handler, waitUntilRegistered, emitStart, emitChunk } = makeStreamingHarness({
      maxStreamBufferBytes: 4096,
      verificationStorage: { insertResponseAuth: (record) => { inserted.push(record); } },
      waitForResponseAuth: vi.fn(async () => ({ ...receipt, receivedAt: 0, verified: false, verificationError: null })),
    });

    const pending = handler.sendRequest(peer, req, {
      onResponseStart: () => {},
      onResponseChunk: () => {},
    });
    await waitUntilRegistered();

    emitStart(req.requestId);
    await emitChunk({ requestId: req.requestId, data: sseBody, done: true });

    const res = await pending;
    expect(res.body).toEqual(sseBody);
    await vi.waitFor(() => expect(inserted).toHaveLength(1));
    expect(inserted[0]!.verified).toBe(true);
    expect(inserted[0]!.verificationError).toBeNull();
  });
});
