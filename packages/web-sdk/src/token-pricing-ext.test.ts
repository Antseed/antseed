import { afterEach, describe, expect, it, vi } from 'vitest';
import { Wallet } from 'ethers';
import { CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1, type ServiceTokenPricing } from '@antseed/protocol';
import { AntseedWebClient } from './client.js';
import { DEFAULT_CAPABILITIES, SellerConnection } from './connection.js';

const SELLER = '77'.repeat(20);
const FLAT = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 };
const TIERED = { ...FLAT, contextTiers: [{ aboveInputTokens: 1_000, inputUsdPerMillion: 2, outputUsdPerMillion: 2 }] };

afterEach(() => {
  vi.restoreAllMocks();
});

/** A client whose relay knows one seller: with this price for its service, or as a static entry without any. */
function setup(price?: ServiceTokenPricing, capabilities?: string[]) {
  const peers = price && [{
    peerId: SELLER, version: 21, region: 'global', timestamp: Date.now(), signature: '0xsig',
    providers: [{ provider: 'openai', services: ['m'], defaultPricing: FLAT, servicePricing: { m: price }, maxConcurrency: 1, currentLoad: 0 }],
  }];
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({
    peers: peers ?? [], static: [{ peerId: SELLER, host: 'static.example', port: 8917 }], updatedAt: new Date().toISOString(),
  })));
  const connect = vi.spyOn(SellerConnection, 'connect').mockImplementation(async () => ({
    isOpen: true, authenticatedSdp: false, send: vi.fn(), close: vi.fn(), on: vi.fn().mockReturnThis(), off: vi.fn().mockReturnThis(),
  }) as unknown as SellerConnection);
  const client = AntseedWebClient.ephemeral({
    relayUrl: 'http://relay.invalid/',
    wallet: Wallet.createRandom(),
    payment: { rpcUrl: '' },
    env: { RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection, WebSocket: class {} as never },
    ...(capabilities ? { connection: { capabilities } } : {}),
  });
  return {
    client, connect,
    listUrl: () => String(fetchSpy.mock.calls[0]![0]),
    /** Whether the last connection told the seller that this client can price such services. */
    announced: () => connect.mock.lastCall![3]!.capabilities!.includes(CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1),
  };
}

describe('services with cache-write or long-context prices in the browser buyer', () => {
  it('asks the relay for them, unless its own capabilities leave them out, which sellers would refuse', async () => {
    expect(DEFAULT_CAPABILITIES).toContain(CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1);
    const capable = setup();
    await capable.client.sellers();
    expect(capable.listUrl()).toBe('http://relay.invalid/sellers?tokenPricingExt=1');
    vi.restoreAllMocks();
    const without = setup(TIERED, ['verification.response-auth.v1']);
    await without.client.sellers();
    expect(without.listUrl()).toBe('http://relay.invalid/sellers');
    await without.client.connect(SELLER);
    expect(without.announced()).toBe(false);
  });

  it('connects to a discovered seller by its ID with the prices it announced, also over an open connection', async () => {
    const { client, connect, announced } = setup(TIERED);
    const sellers = await client.sellers();
    for (let i = 0; i < 2; i += 1) {
      const session = await client.connect(sellers[0]!.peerId);
      expect(session.peer.providers).toEqual(['openai']);
      expect(session.peer.providerPricing!['openai']!.services!['m']).toEqual(TIERED);
    }
    expect(connect).toHaveBeenCalledTimes(1);
    expect(announced()).toBe(true);
  });

  it('does not say it can price them to a seller whose prices it does not have, or whose prices are flat', async () => {
    const byId = setup(TIERED);
    await byId.client.connect(SELLER);
    expect(byId.announced()).toBe(false);
    vi.restoreAllMocks();
    for (const price of [undefined, FLAT]) {
      const { client, announced } = setup(price);
      await client.connect((await client.sellers())[0]!);
      expect(announced()).toBe(false);
      vi.restoreAllMocks();
    }
  });

  it('gives a session opened by ID the prices discovered later, before it reconnects as able to price them', async () => {
    const { client, announced } = setup(TIERED);
    const session = await client.connect(SELLER);
    await client.sellers();
    client.disconnect(SELLER);
    const internals = client as unknown as { handler: { sendRequest: ReturnType<typeof vi.fn> }; negotiator: { recoverPendingReserveBeforeRequest: unknown } };
    internals.negotiator.recoverPendingReserveBeforeRequest = async () => undefined;
    internals.handler.sendRequest = vi.fn(async () => ({ requestId: 'r', statusCode: 200, headers: {}, body: new Uint8Array(0) }));
    await session.request({ path: '/v1/chat/completions', body: '{"model":"m"}' });
    expect(announced()).toBe(true);
    expect(internals.handler.sendRequest.mock.lastCall![0].providerPricing.openai.services.m).toEqual(TIERED);
  });
});
