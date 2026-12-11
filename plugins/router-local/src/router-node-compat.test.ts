import { describe, it, expect, vi } from 'vitest';
import type { PeerInfo, SerializedHttpRequest } from '@antseed/node';

// An `@antseed/node` from before data services: none of their exports. The router must still load,
// and route every request as it did then.
vi.mock('@antseed/node', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@antseed/node')>()),
  dataServiceRoute: undefined,
  isDataServiceProtocol: undefined,
  dataServiceUsdPerRequest: undefined,
}));

describe('LocalRouter with an @antseed/node from before data services', () => {
  it('loads and routes a chat request as before', async () => {
    const { LocalRouter } = await import('./router.js');
    const router = new LocalRouter();
    const peer: PeerInfo = {
      peerId: 'a'.repeat(40) as PeerInfo['peerId'],
      lastSeen: Date.now(),
      providers: ['anthropic'],
      reputationScore: 80,
      defaultInputUsdPerMillion: 1,
      defaultOutputUsdPerMillion: 1,
      providerPricing: { anthropic: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } },
      maxConcurrency: 10,
      currentLoad: 1,
    };
    const request: SerializedHttpRequest = {
      requestId: 'req-1',
      method: 'POST',
      path: '/v1/messages',
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({ model: 'claude', messages: [] })),
    };
    expect(router.selectPeer(request, [peer])?.peerId).toBe(peer.peerId);
    expect(router.allowsPeerForPolicy(request, peer)).toBe(true);
  });
});
