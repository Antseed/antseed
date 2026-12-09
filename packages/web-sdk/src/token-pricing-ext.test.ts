/**
 * Browser buyers price cache writes and long-context tiers (buyer-core), so
 * they announce it to sellers and ask the relay for those services.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Wallet } from 'ethers';
import { CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1 } from '@antseed/protocol';
import { AntseedWebClient } from './client.js';
import { SellerConnection } from './connection.js';
import { SignalingSocket } from './signaling.js';

afterEach(() => {
  vi.restoreAllMocks();
});

/** Connects until the hello is sent, then stops, and returns the capabilities it announced. */
async function announcedCapabilities(options: { capabilities?: string[] } = {}): Promise<string[]> {
  const sendHello = vi.fn();
  vi.spyOn(SignalingSocket, 'connect').mockResolvedValue({ sendHello, close: vi.fn() } as unknown as SignalingSocket);
  const env = {
    RTCPeerConnection: class { constructor() { throw new Error('stop after hello'); } } as unknown as typeof RTCPeerConnection,
    WebSocket: class {} as never,
  };
  await expect(SellerConnection.connect('ws://relay.invalid/bridge/x', Wallet.createRandom(), env, options)).rejects.toThrow('stop after hello');
  return (sendHello.mock.calls[0]![0] as { capabilities: string[] }).capabilities;
}

describe('token pricing extensions in the browser buyer', () => {
  it('announces the token pricing extension capability by default', async () => {
    expect(await announcedCapabilities()).toContain(CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1);
  });

  it('lets a caller replace the default capabilities', async () => {
    expect(await announcedCapabilities({ capabilities: ['verification.response-auth.v1'] })).toEqual(['verification.response-auth.v1']);
  });

  it('asks the relay for sellers with extended token pricing', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      peers: [], static: [], updatedAt: new Date().toISOString(),
    }), { status: 200 }));
    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid/',
      wallet: Wallet.createRandom(),
      payment: { rpcUrl: '' },
      env: { RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection, WebSocket: class {} as never },
    });
    await client.sellers();
    expect(String(fetchSpy.mock.calls[0]![0])).toBe('http://relay.invalid/sellers?tokenPricingExt=1');
    await client.close();
  });
});
