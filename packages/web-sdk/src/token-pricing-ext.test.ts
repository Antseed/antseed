import { afterEach, describe, expect, it, vi } from 'vitest';
import { Wallet } from 'ethers';
import { CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1 } from '@antseed/protocol';
import { AntseedWebClient } from './client.js';
import { DEFAULT_CAPABILITIES } from './connection.js';

afterEach(() => {
  vi.restoreAllMocks();
});

/** The URL the client lists sellers from, with these capabilities. */
async function sellersUrl(capabilities?: string[]): Promise<string> {
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ peers: [], static: [], updatedAt: new Date().toISOString() })));
  const client = AntseedWebClient.ephemeral({
    relayUrl: 'http://relay.invalid/',
    wallet: Wallet.createRandom(),
    payment: { rpcUrl: '' },
    env: { RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection, WebSocket: class {} as never },
    ...(capabilities ? { connection: { capabilities } } : {}),
  });
  await client.sellers();
  await client.close();
  return String(fetchSpy.mock.calls[0]![0]);
}

describe('services with cache-write or long-context prices in the browser buyer', () => {
  it('asks the relay for them, as it announces that it can price them', async () => {
    expect(DEFAULT_CAPABILITIES).toContain(CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1);
    expect(await sellersUrl()).toBe('http://relay.invalid/sellers?tokenPricingExt=1');
  });

  it('does not list them for a client whose own capabilities leave that out, which sellers would refuse', async () => {
    expect(await sellersUrl(['verification.response-auth.v1'])).toBe('http://relay.invalid/sellers');
  });
});
