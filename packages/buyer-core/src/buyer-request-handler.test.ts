import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BuyerRequestHandler, isRequestFreeByPrice, isRouteFreeByPrice, selectBillingRoute, stripPeerControlledResponseHeaders } from './buyer-request-handler.js';
import { ConnectionState, toPeerId } from '@antseed/protocol';
import type { BuyerPeerView, ResponseAuthContext, StoredResponseAuth } from './interfaces.js';
import { hashRequest } from './response-auth.js';
import { faultCodeOf } from './errors.js';
import type { ProxyMux } from './proxy-mux.js';
import { CONNECTION_CAPABILITY_RESPONSE_AUTH_V1 } from '@antseed/protocol/messages';
import type { SerializedHttpRequest, SerializedHttpResponse } from '@antseed/protocol/http';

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
    bpm: { getRequestBilling: vi.fn(() => undefined), trackRequestBilling: vi.fn(), clearRequestBilling: vi.fn(), markRequestCovered: vi.fn(), releaseRequestCoverage: vi.fn(), beginPaidRequest: vi.fn(), endPaidRequest: vi.fn(), trackVideoRetrieve: vi.fn(() => true), videoJobDuration: vi.fn(() => undefined), videoDeliveryUnsaved: vi.fn(() => false), recordVideoDelivered: vi.fn(), recordVideoFailed: vi.fn(), getActiveSession: vi.fn(() => null), getResponseAuthChannelId: vi.fn(() => null), isOpeningReservePending: vi.fn(() => false), isWorkerSeller: vi.fn(() => false) },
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

function makeDataPeer(): BuyerPeerView {
  return {
    peerId: toPeerId('5'.repeat(40)),
    providers: ['api402'],
    providerServiceApiProtocols: { api402: { services: { flights: ['http-402'] } } },
    providerServiceUnitBillingModels: { api402: { services: { flights: { 'http-402': {
      version: 1 as const, components: [{ unit: 'completed_requests' as const, priceUsd: 0.005 }],
    } } } } },
  };
}

function makeDataRequest(): SerializedHttpRequest {
  return {
    requestId: 'video-request',
    method: 'POST',
    path: '/v1/data/flights/book',
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ flight: 'LY1' })),
  };
}

describe('BuyerRequestHandler data service 402', () => {
  it("returns a data provider's own 402 unchanged, without negotiation or a second call", async () => {
    const providerRefusal = response(402, { error: { message: 'card declined', code: 'payment_declined' } });
    providerRefusal.headers = { ...providerRefusal.headers, 'x-antseed-data-response': 'provider' };
    const { handler, handle402, sendProxyRequest } = makeHandler([providerRefusal, ACCEPTED]);

    const result = await handler.sendRequest(makeDataPeer(), makeDataRequest());

    expect(result.statusCode).toBe(402);
    expect(JSON.parse(Buffer.from(result.body).toString())).toEqual({ error: { message: 'card declined', code: 'payment_declined' } });
    expect(handle402).not.toHaveBeenCalled();
    expect(sendProxyRequest).toHaveBeenCalledOnce();
  });

  it("adapts a seller's own refusal of a data call like any seller error, and passes the API's answers as sent", async () => {
    const body = { error: { message: 'no such route', code: 'not_found' } };
    const { handler } = makeHandler([response(404, body)]);
    const sellerRefusal = await handler.sendRequest(makeDataPeer(), makeDataRequest());
    expect(sellerRefusal.statusCode).toBe(404);
    expect(JSON.parse(Buffer.from(sellerRefusal.body).toString()).error).toMatchObject({ antseed_fault: 'peer', peer_status: 404 });

    for (const statusCode of [401, 409, 503]) {
      const apiAnswer = response(statusCode, body);
      apiAnswer.headers = { ...apiAnswer.headers, 'x-antseed-data-response': 'provider' };
      const { handler: passing } = makeHandler([apiAnswer]);
      const result = await passing.sendRequest(makeDataPeer(), makeDataRequest());
      expect(result.statusCode).toBe(statusCode);
      expect(JSON.parse(Buffer.from(result.body).toString())).toEqual(body);
    }
  });

  it('refuses a data call to a service that lists no per-request price, before anything is sent', async () => {
    const { handler, sendProxyRequest } = makeHandler([ACCEPTED]);
    const peer = { ...makeDataPeer(), providerServiceUnitBillingModels: {} };
    await expect(handler.sendRequest(peer, makeDataRequest())).rejects.toThrow('Data service requests require advertised per-request pricing');
    expect(sendProxyRequest).not.toHaveBeenCalled();
  });

  it("never negotiates a payment_required body the seller marked as the data provider's own", async () => {
    const providerContract = { ...response(402, { error: 'payment_required', minBudgetPerRequest: '10000', channelId: 'their-own-channel' }) };
    providerContract.headers = { ...providerContract.headers, 'x-antseed-data-response': 'provider' };
    const { handler, handle402, sendProxyRequest } = makeHandler([providerContract, ACCEPTED]);

    expect((await handler.sendRequest(makeDataPeer(), makeDataRequest())).statusCode).toBe(402);
    expect(handle402).not.toHaveBeenCalled();
    expect(sendProxyRequest).toHaveBeenCalledOnce();
  });

  it('bills a data call under the provider that serves it on http-402', () => {
    const peer: BuyerPeerView = {
      peerId: toPeerId('5'.repeat(40)),
      providers: ['chat-only', 'api402'],
      providerPricing: { 'chat-only': { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }, services: { flights: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } } },
      providerServiceApiProtocols: {
        'chat-only': { services: { flights: ['openai-chat-completions'] } },
        api402: { services: { flights: ['http-402'] } },
      },
      providerServiceUnitBillingModels: makeDataPeer().providerServiceUnitBillingModels,
    };
    expect(selectBillingRoute(peer, makeDataRequest(), 'flights')?.provider).toBe('api402');
  });

  it('never bills a data call naming a chat-only provider under another provider of the seller', () => {
    const peer: BuyerPeerView = {
      peerId: toPeerId('5'.repeat(40)),
      providers: ['chat-only', 'api402'],
      providerPricing: { 'chat-only': { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }, services: { flights: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } } },
      providerServiceApiProtocols: {
        'chat-only': { services: { flights: ['openai-chat-completions'] } },
        api402: { services: { flights: ['http-402'] } },
      },
      providerServiceUnitBillingModels: makeDataPeer().providerServiceUnitBillingModels,
    };
    // The named provider is the API the caller chose: another one may be another API or account.
    const named = { ...makeDataRequest(), headers: { 'content-type': 'application/json', 'x-antseed-provider': 'chat-only' } };
    expect(selectBillingRoute(peer, named, 'flights')).toBeNull();
    const dataNamed = { ...makeDataRequest(), headers: { 'content-type': 'application/json', 'x-antseed-provider': 'api402' } };
    expect(selectBillingRoute(peer, dataNamed, 'flights')?.provider).toBe('api402');
  });

  it('bills a chat call under the chat provider, never a data-only one of the same name', () => {
    const peer: BuyerPeerView = {
      peerId: toPeerId('5'.repeat(40)),
      providers: ['api402', 'chat-only'],
      providerPricing: { 'chat-only': { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }, services: { flights: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } } },
      providerServiceApiProtocols: {
        api402: { services: { flights: ['http-402'] } },
        'chat-only': { services: { flights: ['openai-chat-completions'] } },
      },
      providerServiceUnitBillingModels: makeDataPeer().providerServiceUnitBillingModels,
    };
    const chat: SerializedHttpRequest = {
      requestId: 'chat', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ model: 'flights', messages: [] })),
    };
    expect(selectBillingRoute(peer, chat, 'flights')?.provider).toBe('chat-only');
  });

  it("ends a payment catch-up at a data provider's own answer, without negotiating it again", async () => {
    const sellerCatchUp = response(402, {
      error: 'payment_required', minBudgetPerRequest: '10000', suggestedAmount: '1000000',
      requiredCumulativeAmount: '500000', currentAcceptedCumulative: '100000', reserveMaxAmount: '1000000',
    });
    const providerAnswer = response(402, {
      error: 'payment_required', minBudgetPerRequest: '10000', suggestedAmount: '1000000',
      requiredCumulativeAmount: '500000', currentAcceptedCumulative: '400000', reserveMaxAmount: '1000000',
    });
    providerAnswer.headers = { ...providerAnswer.headers, 'x-antseed-data-response': 'provider' };
    const { handler, handle402, sendProxyRequest } = makeHandler([sellerCatchUp, providerAnswer, ACCEPTED]);

    const result = await handler.sendRequest(makeDataPeer(), makeDataRequest());

    expect(result.statusCode).toBe(402);
    expect(JSON.parse(Buffer.from(result.body).toString()).currentAcceptedCumulative).toBe('400000');
    expect(handle402).toHaveBeenCalledOnce();
    expect(sendProxyRequest).toHaveBeenCalledTimes(2);
  });

  it('keeps a data call billed per request on the channel that replaces an exhausted one', async () => {
    const { handler, handle402, negotiator } = makeHandler([PAYMENT_REQUIRED, ACCEPTED]);
    // The bpm's own bookkeeping: retiring an exhausted channel drops the billing of every request on it.
    const billing = new Map<string, unknown>();
    const dataBilling = { context: { service: 'flights' }, requestFacts: { kind: 'data' }, unitModel: { version: 1, components: [] }, estimatedCostUsdc: 5_000n };
    Object.assign(negotiator.bpm, {
      getRequestBilling: vi.fn((id: string) => billing.get(id)),
      trackRequestBilling: vi.fn((id: string, entry: unknown) => { billing.set(id, entry); }),
    });
    negotiator.trackRequestBillingContext.mockImplementation((req: SerializedHttpRequest) => { billing.set(req.requestId, dataBilling); });
    handle402.mockImplementation(async () => {
      billing.clear();
      return { action: 'retry' as const };
    });

    expect((await handler.sendRequest(makeDataPeer(), makeDataRequest())).statusCode).toBe(200);
    expect(handle402).toHaveBeenCalledOnce();
    // The retry's NeedAuth is judged against this billing: one completed request at the listed price.
    expect(billing.get('video-request')).toEqual(dataBilling);
  });

  it('still negotiates the seller payment contract on a data call', async () => {
    const { handler, handle402, sendProxyRequest } = makeHandler([PAYMENT_REQUIRED, ACCEPTED]);

    expect((await handler.sendRequest(makeDataPeer(), makeDataRequest())).statusCode).toBe(200);
    expect(handle402).toHaveBeenCalledOnce();
    expect(sendProxyRequest).toHaveBeenCalledTimes(2);
  });
});

describe('BuyerRequestHandler free data operation', () => {
  it('sends a free data operation without a payment step, whatever its token prices', async () => {
    const { handler, handle402, sendProxyRequest, negotiator } = makeHandler([ACCEPTED]);
    const trackFree = vi.fn();
    Object.assign(negotiator, { trackFreeUsageRequestService: trackFree, prepareFreeUsageOpen: vi.fn(async () => {}) });
    const peer: BuyerPeerView = {
      peerId: toPeerId('6'.repeat(40)),
      providers: ['api402'],
      providerPricing: { api402: { services: { flights: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 } } } } as never,
      providerServiceApiProtocols: { api402: { services: { flights: ['http-402'] } } },
      providerServiceUnitBillingModels: { api402: { services: { flights: { 'http-402': { version: 1 as const, components: [] } } } } },
    };

    expect((await handler.sendRequest(peer, makeDataRequest())).statusCode).toBe(200);
    // Tracked as a data call, so its free usage auth never signs tokens.
    expect(trackFree).toHaveBeenCalledOnce();
    expect(trackFree.mock.calls[0]![2]).toBe(true);
    expect(handle402).not.toHaveBeenCalled();
    expect(sendProxyRequest).toHaveBeenCalledOnce();
  });
});

describe('BuyerRequestHandler free data operation without a negotiator', () => {
  it('tracks a free data operation as a data call on the direct free usage path', async () => {
    const trackRequestService = vi.fn();
    const sendProxyRequest = vi.fn((_request: SerializedHttpRequest, onResponse: ProxyAnswer) => onResponse(ACCEPTED, { streamingStart: false }));
    const connection = { state: ConnectionState.Connected, send: vi.fn(), on: vi.fn(), off: vi.fn(), channelBinding: null };
    const handler = new BuyerRequestHandler({}, {
      localPeerId: toPeerId('4'.repeat(40)),
      freeUsageManager: { trackRequestService } as never,
      verificationStorage: null,
      verificationSampler: null,
      getConnection: async () => connection as never,
      getMux: () => ({ sendProxyRequest, cancelProxyRequest: vi.fn(), activeRequestCount: () => 1 } as never),
      getVerificationMux: () => ({ waitForResponseAuth: vi.fn(() => new Promise(() => {})) } as never),
      registerPaymentMux: vi.fn(),
    } as never);
    const peer: BuyerPeerView = {
      peerId: toPeerId('6'.repeat(40)),
      providers: ['api402'],
      providerServiceApiProtocols: { api402: { services: { flights: ['http-402'] } } },
      providerServiceUnitBillingModels: { api402: { services: { flights: { 'http-402': { version: 1 as const, components: [] } } } } },
    };
    expect((await handler.sendRequest(peer, makeDataRequest())).statusCode).toBe(200);
    expect(trackRequestService).toHaveBeenCalledOnce();
    expect(trackRequestService.mock.calls[0]![2]).toBe(true);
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
    expect(negotiator.estimateCostFromResponse.mock.calls[0]![5]).toBe(false);
  });

  it('prices a data answer as a data call, never by tokens', async () => {
    const { handler, negotiator } = makeHandler([ACCEPTED]);
    await handler.sendRequest(makeDataPeer(), makeDataRequest());
    expect(negotiator.estimateCostFromResponse).toHaveBeenCalledOnce();
    expect(negotiator.estimateCostFromResponse.mock.calls[0]![5]).toBe(true);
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
    expect(inserted[0]!.context).toEqual({ sellerPeerId: peer.peerId, requestedService: 'video-model', dataCall: false });
  });

  it("says a data call's receipt is a data service's, so its verdict never counts against a model of that name, and logs no path", async () => {
    // Whatever the runner inherited: debug on, content-free mode off, no log filter.
    vi.stubEnv('ANTSEED_DEBUG', '1');
    vi.stubEnv('ANTSEED_CONTENT_FREE_LOGS', '');
    vi.stubEnv('ANTSEED_LOG_FILTER', '');
    vi.stubEnv('ANTSEED_DEBUG_FILTER', '');
    const lines: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
    const request = { ...makeDataRequest(), path: '/v1/data/flights/book/SENTINEL_PATH?passport=SENTINEL_QUERY' };
    const answer = response(200, { flights: [] });
    answer.headers = { ...answer.headers, 'x-antseed-data-response': 'provider' };
    const receipt = {
      version: 1 as const,
      requestId: request.requestId,
      buyerPeerId: '4'.repeat(40),
      sellerPeerId: makeDataPeer().peerId,
      advertisedService: 'flights',
      provider: 'api402',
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
          onResponse(answer, { streamingStart: false }),
        cancelProxyRequest: vi.fn(),
      } as never),
      getVerificationMux: () => ({ waitForResponseAuth: vi.fn(async () => receipt) } as never),
      registerPaymentMux: vi.fn(),
    });

    const peer = { ...makeDataPeer(), capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1] };
    await handler.sendRequest(peer, request);
    await vi.waitFor(() => expect(inserted).toHaveLength(1));

    expect(inserted[0]!.context).toEqual({ sellerPeerId: peer.peerId, requestedService: 'flights', dataCall: true });
    log.mockRestore();
    vi.unstubAllEnvs();
    // Debug logging was on: the call is there by method and service, its API path and query are not.
    expect(lines.some((line) => line.includes('sendRequest POST /v1/data/flights/'))).toBe(true);
    expect(lines.filter((line) => line.includes('SENTINEL'))).toEqual([]);
  });
});

describe("BuyerRequestHandler receipt for a data API's 402", () => {
  it("waits for the seller's receipt of a data API's own 402, the operation's answer", async () => {
    const apiRefusal = response(402, { error: { message: 'card declined' } });
    apiRefusal.headers = { ...apiRefusal.headers, 'x-antseed-data-response': 'provider' };
    const waitForResponseAuth = vi.fn(() => new Promise(() => {}));
    const connection = { state: ConnectionState.Connected, send: vi.fn(), on: vi.fn(), off: vi.fn() };
    const handler = new BuyerRequestHandler({}, {
      localPeerId: toPeerId('4'.repeat(40)),
      negotiator: { getOrCreatePaymentMux: vi.fn(() => ({})), trackRequestBillingContext: vi.fn(), estimateCostFromResponse: vi.fn(), handle402: vi.fn() } as never,
      verificationStorage: { insertResponseAuth: vi.fn() },
      verificationSampler: null,
      getConnection: async () => connection as never,
      getMux: () => ({
        sendProxyRequest: (_req: SerializedHttpRequest, onResponse: (value: SerializedHttpResponse, metadata: { streamingStart: boolean }) => void) =>
          onResponse(apiRefusal, { streamingStart: false }),
        cancelProxyRequest: vi.fn(),
      } as never),
      getVerificationMux: () => ({ waitForResponseAuth } as never),
      registerPaymentMux: vi.fn(),
    });

    const peer = { ...makeDataPeer(), capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1] };
    expect((await handler.sendRequest(peer, makeDataRequest())).statusCode).toBe(402);
    expect(waitForResponseAuth).toHaveBeenCalledWith(makeDataRequest().requestId, expect.anything());
  });
});

describe('BuyerRequestHandler data call naming a provider', () => {
  it('refuses a provider of the seller that does not serve the data service, before any connection or payment step', async () => {
    const getConnection = vi.fn();
    const getOrCreatePaymentMux = vi.fn();
    const handler = new BuyerRequestHandler({}, {
      localPeerId: toPeerId('4'.repeat(40)),
      negotiator: { getOrCreatePaymentMux, trackRequestBillingContext: vi.fn(), estimateCostFromResponse: vi.fn(), handle402: vi.fn() } as never,
      verificationStorage: { insertResponseAuth: vi.fn() },
      verificationSampler: null,
      getConnection,
      getMux: vi.fn(),
      getVerificationMux: vi.fn(),
      registerPaymentMux: vi.fn(),
    });
    const peer: BuyerPeerView = {
      ...makeDataPeer(),
      providers: ['chat-only', 'api402'],
      providerPricing: { 'chat-only': { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }, services: { flights: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } } },
      providerServiceApiProtocols: {
        'chat-only': { services: { flights: ['openai-chat-completions'] } },
        api402: { services: { flights: ['http-402'] } },
      },
    };
    const named = { ...makeDataRequest(), headers: { 'content-type': 'application/json', 'x-antseed-provider': 'chat-only' } };
    // The caller's mistake, not the seller's: it says nothing of the seller's health.
    await expect(handler.sendRequest(peer, named)).rejects.toMatchObject({
      message: 'Provider "chat-only" does not serve the data service "flights" on http-402',
      code: 'invalid-request',
      attribution: 'buyer',
    });
    expect(getConnection).not.toHaveBeenCalled();
    expect(getOrCreatePaymentMux).not.toHaveBeenCalled();
  });

  it('refuses a provider the seller does not announce, rather than sending the call to one of its providers', async () => {
    const getConnection = vi.fn();
    const getOrCreatePaymentMux = vi.fn();
    const handler = new BuyerRequestHandler({}, {
      localPeerId: toPeerId('4'.repeat(40)),
      negotiator: { getOrCreatePaymentMux, trackRequestBillingContext: vi.fn(), estimateCostFromResponse: vi.fn(), handle402: vi.fn() } as never,
      verificationStorage: { insertResponseAuth: vi.fn() },
      verificationSampler: null,
      getConnection,
      getMux: vi.fn(),
      getVerificationMux: vi.fn(),
      registerPaymentMux: vi.fn(),
    });
    const named = { ...makeDataRequest(), headers: { 'content-type': 'application/json', 'x-antseed-provider': 'other-api' } };
    await expect(handler.sendRequest(makeDataPeer(), named)).rejects.toMatchObject({
      message: 'Provider "other-api" does not serve the data service "flights" on http-402',
      code: 'invalid-request',
      attribution: 'buyer',
    });
    expect(getConnection).not.toHaveBeenCalled();
    expect(getOrCreatePaymentMux).not.toHaveBeenCalled();
    // Nor is one chosen for it when the route is planned.
    expect(selectBillingRoute(makeDataPeer(), named, 'flights')).toBeNull();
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
