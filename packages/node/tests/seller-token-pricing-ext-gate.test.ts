import { describe, expect, it, vi } from 'vitest';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { decodeFrame } from '../src/p2p/message-protocol.js';
import { decodeHttpResponse, encodeHttpRequest } from '../src/proxy/request-codec.js';
import { SellerRequestHandler } from '../src/seller-request-handler.js';
import { CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1, MessageType } from '../src/types/protocol.js';
import type { Provider, ProviderPricing } from '../src/interfaces/seller-provider.js';
import { VerificationMux } from '../src/verification/index.js';

// AF-5: a seller answers a service with a cache-write price or context tiers
// only to buyers that announce they can price it.
const PRICING: ProviderPricing = {
  defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
  services: {
    flat: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
    long: {
      inputUsdPerMillion: 3,
      outputUsdPerMillion: 15,
      contextTiers: [{ aboveInputTokens: 200_000, inputUsdPerMillion: 6, outputUsdPerMillion: 22.5 }],
    },
    writes: { inputUsdPerMillion: 3, outputUsdPerMillion: 15, cacheWriteUsdPerMillion: 3.75 },
  },
};

function makeProvider(handleRequest: Provider['handleRequest']): Provider {
  return {
    name: 'test-provider',
    services: ['flat', 'long', 'writes'],
    pricing: PRICING,
    maxConcurrency: 1,
    handleRequest,
    getCapacity: () => ({ current: 0, max: 1 }),
  };
}

async function serve(service: string, capabilities: string[], sellerPaymentManager: unknown = null) {
  const handleRequest = vi.fn<Provider['handleRequest']>(async (req) => ({
    requestId: req.requestId,
    statusCode: 200,
    headers: { 'content-type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify({ ok: true })),
  }));
  const handler = new SellerRequestHandler({
    identity: identityFromPrivateKeyHex('11'.repeat(32)),
    providers: [makeProvider(handleRequest)],
    sellerPaymentManager: sellerPaymentManager as never,
    sessionTracker: null,
    channelsClient: null,
    announcer: null,
    emit: () => false,
  });
  const conn = { send: vi.fn(), hasRemoteCapability: vi.fn((capability: string) => capabilities.includes(capability)) };
  const paymentMux = { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any;
  const { mux } = handler.handleConnection(conn as any, '22'.repeat(20), paymentMux, new VerificationMux(conn as any));
  await mux.handleFrame({
    type: MessageType.HttpRequest,
    messageId: 1,
    payload: encodeHttpRequest({
      requestId: `req-${service}`,
      method: 'POST',
      path: '/v1/messages',
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({ model: service, max_tokens: 16 })),
    }),
  });
  const response = conn.send.mock.calls
    .map(([frame]) => decodeFrame(frame)!.message)
    .find((message) => message.type === MessageType.HttpResponse);
  const decoded = response ? decodeHttpResponse(response.payload) : null;
  return {
    status: decoded?.statusCode,
    body: decoded ? JSON.parse(new TextDecoder().decode(decoded.body)) as Record<string, unknown> : null,
    upstreamCalls: handleRequest.mock.calls.length,
    paymentRequired: paymentMux.sendPaymentRequired.mock.calls.length,
  };
}

/** A payment manager that records every use: the gate must answer before any payment step. */
function recordingPaymentManager(touched: string[]): unknown {
  return new Proxy({}, {
    get(_target, key) {
      touched.push(String(key));
      return () => { throw new Error(`payment step ${String(key)} reached`); };
    },
  });
}

describe('seller token pricing extension gate', () => {
  for (const service of ['long', 'writes']) {
    it(`refuses the extended service "${service}" to a buyer without the capability, before any payment step`, async () => {
      const touched: string[] = [];
      const result = await serve(service, [], recordingPaymentManager(touched));
      expect(result.status).toBe(400);
      expect((result.body?.error as { code?: string } | undefined)?.code).toBe('pricing_upgrade_required');
      expect(result.upstreamCalls).toBe(0);
      expect(result.paymentRequired).toBe(0);
      expect(touched).toEqual([]);
    });

    it(`serves "${service}" to a buyer with the capability`, async () => {
      const result = await serve(service, [CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1]);
      expect(result.status).toBe(200);
      expect(result.upstreamCalls).toBe(1);
    });
  }

  it('serves a flat-priced service to a buyer without the capability', async () => {
    const result = await serve('flat', []);
    expect(result.status).toBe(200);
    expect(result.upstreamCalls).toBe(1);
  });
});
