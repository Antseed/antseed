import { describe, expect, it, vi } from 'vitest';
import { AntseedNode, ON_CHAIN_STATS_MISS_TTL_MS, ON_CHAIN_STATS_TTL_MS, VERIFICATION_STATUS_STALE_MAX_MS, VERIFICATION_STATUS_TTL_MS, type PeerInfo } from '../src/node.js';
import { computeTrustScore } from '../src/reputation/trust-score.js';
import { SellerAuthorizationError } from '../src/discovery/seller-address-resolver.js';
import { externalVerificationClaimsKey } from '../src/discovery/verification-links.js';
import { GITHUB_VERIFICATION_PROOF_TYPE } from '../src/discovery/github-verification.js';
import * as publicJson from '../src/reputation/public-json.js';

function makePeer(peerId = 'a'.repeat(40)): PeerInfo {
  return {
    peerId: peerId as PeerInfo['peerId'],
    providers: ['openai'],
    lastSeen: Date.now(),
  };
}

function signals(overrides: Record<string, unknown> = {}) {
  return {
    agentId: 123, channelCount: 25, ghostCount: 0, totalVolumeUsdcMicros: 50_000_000, lastSettledAtSec: Math.floor(Date.now() / 1000),
    usageEpoch: 22, usageShareBps: 1_500, usageLastEpochUsdcMicros: 120_000_000,
    poolStakeAnts: 10, poolPowerShareBps: 1_500, washFlagged: false, washShareBps: 0,
    ...overrides,
  };
}

/**
 * A trust client whose `read` mock returns the signals by seller; sellers it
 * leaves out count as confirmed unregistered (no agent id), unless `failed`
 * lists them as failed reads.
 */
function trustClient(
  read: (sellers: string[]) => Promise<Map<string, unknown>>,
  failed: readonly string[] = [],
  washFlagged: ReadonlyMap<string, { shareBps?: number }> = new Map(),
) {
  return {
    readWithMisses: async (sellers: string[]) => {
      const result = await read(sellers);
      return {
        signals: result,
        unregistered: new Set(sellers.filter((seller) => !result.has(seller) && !failed.includes(seller))),
        washFlagged: new Map([...washFlagged].filter(([seller]) => sellers.includes(seller))),
      };
    },
  };
}

describe('AntseedNode incremental discovery enrichment', () => {
  it('emits an enriched peer update after a partial metadata-only discovery event', async () => {
    const node = new AntseedNode({ role: 'buyer' });
    const peer = makePeer();
    const discovered = vi.fn();

    node.on('peers:discovered', discovered);
    (node as any)._started = true;
    const read = vi.fn(async (sellers: string[]) => new Map(sellers.map((seller) => [seller, signals()])));
    (node as any)._trustSignalsClient = trustClient(read);

    (node as any)._queuePartialPeerEnrichment([peer]);
    await (node as any)._partialPeerEnrichmentChain;

    expect(read).toHaveBeenCalledTimes(1);
    expect(discovered).toHaveBeenCalledTimes(1);
    const [[peers]] = discovered.mock.calls as [[PeerInfo[]]];
    expect(peers).toHaveLength(1);
    expect(peers[0]?.peerId).toBe(peer.peerId);
    expect(peers[0]?.onChainAgentId).toBe(123);
    expect(peers[0]?.onChainChannelCount).toBe(25);
    expect(peers[0]?.onChainTotalVolumeUsdcMicros).toBe(50_000_000);
    expect(peers[0]?.onChainUsageShareBps).toBe(1_500);
    expect(peers[0]?.onChainPoolPowerShareBps).toBe(1_500);
    expect(peers[0]?.onChainWashFlagged).toBe(false);
    expect(peers[0]?.onChainStatsFetchedAt).toEqual(expect.any(Number));
    expect(peers[0]?.trust?.usage?.shareBps).toBe(1_500);
    expect(peers[0]?.onChainReputationScore).toBeGreaterThan(30);
  });

  it('reads every stale peer in one batch and skips fresh ones', async () => {
    const node = new AntseedNode({ role: 'buyer' });
    const stale = [makePeer('a'.repeat(40)), makePeer('b'.repeat(40))];
    const fresh = makePeer('c'.repeat(40));
    fresh.onChainStatsFetchedAt = Date.now();
    const read = vi.fn(async (sellers: string[]) => new Map(sellers.map((seller) => [seller, signals()])));
    (node as any)._trustSignalsClient = trustClient(read);

    await (node as any)._enrichPeersWithOnChainStats([...stale, fresh]);

    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]![0]).toHaveLength(2);
    expect(stale.every((p) => typeof p.onChainReputationScore === 'number')).toBe(true);
    expect(fresh.onChainAgentId).toBeUndefined();
  });

  it('reuses a fresh read for newly built PeerInfo objects of the same peer', async () => {
    const node = new AntseedNode({ role: 'buyer' });
    const read = vi.fn(async (sellers: string[]) => new Map(sellers.map((seller) => [seller, signals()])));
    (node as any)._trustSignalsClient = trustClient(read);

    await (node as any)._enrichPeersWithOnChainStats([makePeer('a'.repeat(40))]);
    // A later discovery cycle rebuilds the PeerInfo without on-chain fields.
    const rediscovered = makePeer('a'.repeat(40));
    const unregistered = makePeer('b'.repeat(40));
    read.mockImplementationOnce(async () => new Map());
    await (node as any)._enrichPeersWithOnChainStats([rediscovered, unregistered]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1]![0]).toHaveLength(1);
    expect(rediscovered.onChainChannelCount).toBe(25);
    expect(typeof rediscovered.onChainReputationScore).toBe('number');

    // Both peers (including the one without an agent id) are now cached.
    await (node as any)._enrichPeersWithOnChainStats([makePeer('a'.repeat(40)), makePeer('b'.repeat(40))]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('re-reads a peer once the on-chain stats TTL (2 min) has passed', async () => {
    vi.useFakeTimers();
    try {
      const node = new AntseedNode({ role: 'buyer' });
      const read = vi.fn(async (sellers: string[]) => new Map(sellers.map((seller) => [seller, signals()])));
      (node as any)._trustSignalsClient = trustClient(read);
      expect(ON_CHAIN_STATS_TTL_MS).toBe(120_000);
      await (node as any)._enrichPeersWithOnChainStats([makePeer()]);
      vi.advanceTimersByTime(ON_CHAIN_STATS_TTL_MS - 1_000);
      await (node as any)._enrichPeersWithOnChainStats([makePeer()]);
      expect(read).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(2_000);
      await (node as any)._enrichPeersWithOnChainStats([makePeer()]);
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-checks a peer without an agent id after the shorter miss TTL', async () => {
    vi.useFakeTimers();
    try {
      const node = new AntseedNode({ role: 'buyer' });
      const read = vi.fn(async () => new Map());
      (node as any)._trustSignalsClient = trustClient(read);
      await (node as any)._enrichPeersWithOnChainStats([makePeer()]);
      vi.advanceTimersByTime(ON_CHAIN_STATS_MISS_TTL_MS - 1_000);
      await (node as any)._enrichPeersWithOnChainStats([makePeer()]);
      expect(read).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(2_000);
      read.mockImplementationOnce(async (sellers: string[]) => new Map(sellers.map((seller) => [seller, signals()])));
      const registered = makePeer();
      await (node as any)._enrichPeersWithOnChainStats([registered]);
      expect(read).toHaveBeenCalledTimes(2);
      expect(registered.onChainAgentId).toBe(123);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads a peer again at once when its seller contract changes', async () => {
    const node = new AntseedNode({ role: 'buyer' });
    const read = vi.fn(async (sellers: string[]) => new Map(sellers.map((seller) => [seller, signals()])));
    (node as any)._trustSignalsClient = trustClient(read);
    (node as any)._sellerAddressResolver = { resolveSellerAddress: async (peerId: string, metadata?: { sellerContract?: string }) => metadata?.sellerContract ?? `0x${peerId}` };
    const withContract = (contract: string): PeerInfo => ({ ...makePeer(), metadata: { sellerContract: contract } as unknown as PeerInfo['metadata'] });
    await (node as any)._enrichPeersWithOnChainStats([withContract('0x' + '1'.repeat(40))]);
    await (node as any)._enrichPeersWithOnChainStats([withContract('0x' + '1'.repeat(40))]);
    expect(read).toHaveBeenCalledTimes(1);
    await (node as any)._enrichPeersWithOnChainStats([withContract('0x' + '2'.repeat(40))]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('resolves seller addresses a few at a time instead of all at once', async () => {
    const node = new AntseedNode({ role: 'buyer' });
    const read = vi.fn(async (sellers: string[]) => new Map(sellers.map((seller) => [seller, signals()])));
    (node as any)._trustSignalsClient = trustClient(read);
    let inFlight = 0;
    let maxInFlight = 0;
    (node as any)._sellerAddressResolver = {
      resolveSellerAddress: async (peerId: string) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        inFlight--;
        return `0x${peerId}`;
      },
    };
    const peers = Array.from({ length: 40 }, (_, index) => makePeer(index.toString(16).padStart(40, '0')));
    await (node as any)._enrichPeersWithOnChainStats(peers);
    expect(maxInFlight).toBeLessThanOrEqual(8);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]![0]).toHaveLength(40);
    expect(peers.every((peer) => peer.onChainAgentId === 123)).toBe(true);
  });

  it('merges partial discovery batches queued during a read into one batched read', async () => {
    const node = new AntseedNode({ role: 'buyer' });
    (node as any)._started = true;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const read = vi.fn(async (sellers: string[]) => {
      if (read.mock.calls.length === 1) await gate;
      return new Map(sellers.map((seller) => [seller, signals()]));
    });
    (node as any)._trustSignalsClient = trustClient(read);
    const discovered = vi.fn();
    node.on('peers:discovered', discovered);

    (node as any)._queuePartialPeerEnrichment([makePeer('a'.repeat(40))]);
    await new Promise((resolve) => setImmediate(resolve));
    // Three more partial batches arrive while the first read is in flight.
    (node as any)._queuePartialPeerEnrichment([makePeer('b'.repeat(40))]);
    (node as any)._queuePartialPeerEnrichment([makePeer('c'.repeat(40))]);
    (node as any)._queuePartialPeerEnrichment([makePeer('d'.repeat(40)), makePeer('b'.repeat(40))]);
    release();
    await (node as any)._partialPeerEnrichmentChain;
    await (node as any)._partialPeerEnrichmentChain;

    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1]![0]).toHaveLength(3);
    expect(discovered).toHaveBeenCalledTimes(2);
    expect((discovered.mock.calls[1]![0] as PeerInfo[]).map((p) => p.peerId[0]).sort()).toEqual(['b', 'c', 'd']);
  });

  it('keeps the last-known snapshot when the batched read fails or omits the peer', async () => {
    const node = new AntseedNode({ role: 'buyer' });
    const previousFetchedAt = Date.now() - 300_000;
    const peer = makePeer();
    peer.onChainChannelCount = 1_208;
    peer.onChainReputationScore = 80;
    peer.onChainStatsFetchedAt = previousFetchedAt;
    (node as any)._trustSignalsClient = trustClient(vi.fn().mockRejectedValue(new Error('transient RPC failure')));
    await (node as any)._enrichPeersWithOnChainStats([peer]);
    expect(peer.onChainChannelCount).toBe(1_208);
    expect(peer.onChainReputationScore).toBe(80);
    expect(peer.onChainStatsFetchedAt).toBe(previousFetchedAt);

    (node as any)._trustSignalsClient = trustClient(vi.fn().mockResolvedValue(new Map()), [`0x${peer.peerId}`, peer.peerId]);
    await (node as any)._enrichPeersWithOnChainStats([peer]);
    expect(peer.onChainReputationScore).toBe(80);
    expect(peer.onChainStatsFetchedAt).toBe(previousFetchedAt);
  });

  it('does not cache a failed agent-id read as "no agent id"', async () => {
    const node = new AntseedNode({ role: 'buyer' });
    const address = 'a'.repeat(40);
    const read = vi.fn(async (sellers: string[]) => new Map(sellers.map((seller) => [seller, signals()])));
    (node as any)._trustSignalsClient = trustClient(read);
    await (node as any)._enrichPeersWithOnChainStats([makePeer(address)]);
    // Expire the cached read so the next pass reads again, and fail it.
    (node as any)._onChainStatsCache.get(address).fetchedAt -= ON_CHAIN_STATS_TTL_MS;
    const failing = vi.fn(async () => new Map());
    (node as any)._trustSignalsClient = trustClient(failing, [`0x${address}`, address]);
    const rediscovered = makePeer(address);
    await (node as any)._enrichPeersWithOnChainStats([rediscovered]);
    // The previous snapshot is still shown, and the next pass retries at once.
    expect(rediscovered.onChainAgentId).toBe(123);
    await (node as any)._enrichPeersWithOnChainStats([makePeer(address)]);
    expect(failing).toHaveBeenCalledTimes(2);
  });

  it('zeroes the score of a proven wash trader', async () => {
    const node = new AntseedNode({ role: 'buyer' });
    const peer = makePeer();
    (node as any)._trustSignalsClient = trustClient(vi.fn(async (sellers: string[]) => new Map(sellers.map((seller) => [seller, signals({ washFlagged: true, washShareBps: 6_000 })]))));
    await (node as any)._enrichPeersWithOnChainStats([peer]);
    expect(peer.onChainWashFlagged).toBe(true);
    expect(peer.onChainReputationScore).toBe(0);
    expect(peer.trust?.washFlagged).toBe(true);
  });

  it('emits external verification results without blocking initial discovery events', async () => {
    const node = new AntseedNode({ role: 'buyer' });
    const peer = makePeer();
    peer.metadata = {
      peerId: peer.peerId,
      version: 10,
      providers: [],
      region: 'unknown',
      timestamp: Date.now(),
      signature: '00'.repeat(65),
      verifications: {
        github: [{ username: 'octocat' }],
      },
    };
    const discovered = vi.fn();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      type: GITHUB_VERIFICATION_PROOF_TYPE,
      peerId: peer.peerId,
      username: 'octocat',
    }), { status: 200 }));

    node.on('peers:discovered', discovered);
    const proofFetch = vi.spyOn(publicJson, 'fetchPublicProof').mockImplementation(fetchMock);
    (node as any)._identityHistoryCollector = { collect: vi.fn().mockResolvedValue({ version: 1, identities: [] }) };
    try {
      (node as any)._started = true;
      (node as any)._queueExternalVerification([peer]);
      expect(discovered).not.toHaveBeenCalled();

      await (node as any)._externalVerificationChain;

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(discovered).toHaveBeenCalledTimes(1);
      const [[peers]] = discovered.mock.calls as [[PeerInfo[]]];
      expect(peers[0]?.verificationResults?.verified).toBe(true);
      expect(peers[0]?.verificationResults?.github[0]?.username).toBe('octocat');
      expect(peers[0]?.verificationResults?.identityHistory?.version).toBe(1);
    } finally {
      proofFetch.mockRestore();
    }
  });

  it('emits a combined trust score when chain enrichment finishes before identity verification', async () => {
    const node = new AntseedNode({ role: 'buyer' });
    const peer = makePeer();
    peer.metadata = {
      peerId: peer.peerId,
      version: 10,
      providers: [],
      region: 'unknown',
      timestamp: Date.now(),
      signature: '00'.repeat(65),
      verifications: { github: [{ username: 'octocat', repository: 'proof' }] },
    };
    const discovered = vi.fn();
    let releaseProof!: () => void;
    const proofReady = new Promise<void>((resolve) => { releaseProof = resolve; });
    const fetchMock = vi.fn(async () => {
      await proofReady;
      return new Response(JSON.stringify({
        type: GITHUB_VERIFICATION_PROOF_TYPE,
        peerId: peer.peerId,
        username: 'octocat',
      }), { status: 200 });
    });
    const now = Date.now();

    node.on('peers:discovered', discovered);
    const proofFetch = vi.spyOn(publicJson, 'fetchPublicProof').mockImplementation(fetchMock);
    (node as any)._identityHistoryCollector = { collect: vi.fn().mockResolvedValue({
      version: 1,
      identities: [{
        kind: 'github', claim: 'octocat', identityId: 'github:42', status: 'available', fetchedAtMs: now,
        createdAtMs: now - 10 * 365.25 * 86_400_000,
        projects: Array.from({ length: 8 }, (_, index) => ({
          id: index + 1, name: `project-${index}`, createdAtMs: now - 4 * 365.25 * 86_400_000,
          stars: 100, archived: false,
        })),
      }],
    }) };
    (node as any)._trustSignalsClient = trustClient(vi.fn(async (sellers: string[]) => new Map(sellers.map((seller) => [seller, signals()]))));
    try {
      (node as any)._started = true;
      (node as any)._queueExternalVerification([peer]);
      (node as any)._queuePartialPeerEnrichment([peer]);

      await (node as any)._partialPeerEnrichmentChain;
      expect(discovered.mock.calls.at(-1)?.[0]?.[0]?.trust?.usage).not.toBeNull();
      expect(discovered.mock.calls.at(-1)?.[0]?.[0]?.trust?.identity).toBeNull();

      releaseProof();
      await (node as any)._externalVerificationChain;

      const combined = discovered.mock.calls.at(-1)?.[0]?.[0] as PeerInfo | undefined;
      expect(combined?.trust?.usage).not.toBeNull();
      expect(combined?.trust?.power).not.toBeNull();
      expect(combined?.trust?.identity?.kind).toBe('github');
      expect(combined?.onChainReputationScore).toBeGreaterThan(60);
    } finally {
      proofFetch.mockRestore();
    }
  });

  it('reuses verified identity results for the full identity-history TTL', () => {
    const node = new AntseedNode({ role: 'buyer' });
    const peer = makePeer();
    peer.metadata = {
      peerId: peer.peerId,
      version: 10,
      providers: [],
      region: 'unknown',
      timestamp: Date.now(),
      signature: '00'.repeat(65),
      verifications: { github: [{ username: 'octocat' }] },
    };
    const results = {
      verified: true,
      checkedAtMs: Date.now() - 60 * 60_000,
      domains: [],
      github: [{ username: 'octocat', repository: 'octocat', peerId: peer.peerId, verified: true, checkedAtMs: Date.now() - 60 * 60_000 }],
    };
    (node as any)._externalVerificationCache.set(peer.peerId, {
      claimsKey: externalVerificationClaimsKey(peer),
      checkedAtMs: results.checkedAtMs,
      results,
    });

    (node as any)._attachCachedExternalVerificationResults([peer]);

    expect(peer.verificationResults).toBe(results);
  });

  describe('verification status (live DIFF verdicts)', () => {
    function pricedPeer(peerId: string, services: string[]): PeerInfo {
      const peer = makePeer(peerId);
      peer.providerPricing = {
        openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: Object.fromEntries(services.map((s) => [s, { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }])) },
      } as PeerInfo['providerPricing'];
      return peer;
    }

    function setup(readDiffServices: ReturnType<typeof vi.fn>) {
      const node = new AntseedNode({ role: 'buyer' });
      const agentOf: Record<string, number> = { ['a'.repeat(40)]: 7, ['b'.repeat(40)]: 8 };
      (node as any)._trustSignalsClient = trustClient(async (sellers: string[]) => new Map(sellers
        .filter((seller) => agentOf[seller.replace(/^0x/, '')] !== undefined)
        .map((seller) => [seller, signals({ agentId: agentOf[seller.replace(/^0x/, '')] })])));
      // The node reads DIFF and SAME together; these tests drive the DIFF side.
      const readServiceVerdicts = async (queries: unknown) => {
        const diff = await readDiffServices(queries) as Map<number, string[]>;
        return new Map([...diff].map(([agentId, services]) => [agentId, { diff: services, same: [] as string[] }]));
      };
      (node as any)._verificationSignalsClient = { readServiceVerdicts };
      return node;
    }

    it('marks only the services with a live DIFF verdict, per seller', async () => {
      const readDiffServices = vi.fn(async () => new Map([[7, ['gpt-6.1-sol']], [8, []]]));
      const node = setup(readDiffServices);
      const a = pricedPeer('a'.repeat(40), ['GPT-6.1-Sol', 'claude-opus-5.5']);
      const b = pricedPeer('b'.repeat(40), ['gpt-6.1-sol']);
      const unregistered = pricedPeer('c'.repeat(40), ['gpt-6.1-sol']);

      await (node as any)._enrichPeersWithOnChainStats([a, b, unregistered]);

      expect(readDiffServices).toHaveBeenCalledTimes(1);
      expect(readDiffServices.mock.calls[0]![0]).toEqual([
        { agentId: 7, services: ['claude-opus-5.5', 'gpt-6.1-sol'] },
        { agentId: 8, services: ['gpt-6.1-sol'] },
      ]);
      expect(a.onChainDiffServices).toEqual(['gpt-6.1-sol']);
      expect(b.onChainDiffServices).toEqual([]);
      expect(unregistered.onChainDiffServices).toBeUndefined();
    });

    it('keeps SAME services too, and answers peers sharing an agent id from one read', async () => {
      const node = new AntseedNode({ role: 'buyer' });
      (node as any)._trustSignalsClient = trustClient(async (sellers: string[]) => new Map(sellers
        .map((seller) => [seller, signals({ agentId: 7 })])));
      const readServiceVerdicts = vi.fn(async () => new Map([[7, { diff: ['gpt-6.1-sol'], same: ['claude-opus-5.5'] }]]));
      (node as any)._verificationSignalsClient = { readServiceVerdicts };
      const a = pricedPeer('a'.repeat(40), ['gpt-6.1-sol', 'claude-opus-5.5']);
      const b = pricedPeer('b'.repeat(40), ['claude-opus-5.5']);

      await (node as any)._enrichPeersWithOnChainStats([a, b]);
      await (node as any)._enrichPeersWithOnChainStats([a, b]);

      expect(readServiceVerdicts).toHaveBeenCalledTimes(1);
      expect(a.onChainSameServices).toEqual(['claude-opus-5.5']);
      expect(b.onChainDiffServices).toEqual([]);
      expect(b.onChainSameServices).toEqual(['claude-opus-5.5']);
    });

    it('refreshes a shared agent for every service its peers need, including cache hits', async () => {
      const node = new AntseedNode({ role: 'buyer' });
      (node as any)._trustSignalsClient = trustClient(async (sellers: string[]) => new Map(sellers
        .map((seller) => [seller, signals({ agentId: 7 })])));
      const readServiceVerdicts = vi.fn(async (queries: Array<{ agentId: number; services: string[] }>) => new Map([[7, {
        diff: queries[0]!.services.includes('a') ? ['a'] : [],
        same: [] as string[],
      }]]));
      (node as any)._verificationSignalsClient = { readServiceVerdicts };
      await (node as any)._enrichPeersWithOnChainStats([pricedPeer('a'.repeat(40), ['a', 'b'])]);

      const first = pricedPeer('a'.repeat(40), ['a']);
      const second = pricedPeer('b'.repeat(40), ['c']);
      await (node as any)._enrichPeersWithOnChainStats([first, second]);

      expect(readServiceVerdicts).toHaveBeenCalledTimes(2);
      expect(readServiceVerdicts.mock.calls[1]![0]).toEqual([{ agentId: 7, services: ['c', 'a'] }]);
      expect(first.onChainDiffServices).toEqual(['a']);
      expect(second.onChainDiffServices).toEqual([]);
    });

    it('reuses a fresh read and refreshes after the TTL', async () => {
      const readDiffServices = vi.fn(async () => new Map([[7, ['gpt-6.1-sol']]]));
      const node = setup(readDiffServices);
      await (node as any)._enrichPeersWithOnChainStats([pricedPeer('a'.repeat(40), ['gpt-6.1-sol'])]);
      await (node as any)._enrichPeersWithOnChainStats([pricedPeer('a'.repeat(40), ['gpt-6.1-sol'])]);
      expect(readDiffServices).toHaveBeenCalledTimes(1);

      const cached = (node as any)._verificationStatusCache.get(7);
      cached.fetchedAt -= VERIFICATION_STATUS_TTL_MS + 1;
      await (node as any)._enrichPeersWithOnChainStats([pricedPeer('a'.repeat(40), ['gpt-6.1-sol'])]);
      expect(readDiffServices).toHaveBeenCalledTimes(2);
    });

    it('keeps the last good answer on a failed read, then fails open', async () => {
      const readDiffServices = vi.fn(async () => new Map([[7, ['gpt-6.1-sol']]]));
      const node = setup(readDiffServices);
      await (node as any)._enrichPeersWithOnChainStats([pricedPeer('a'.repeat(40), ['gpt-6.1-sol'])]);

      readDiffServices.mockRejectedValue(new Error('rpc down'));
      const cached = (node as any)._verificationStatusCache.get(7);
      cached.fetchedAt -= VERIFICATION_STATUS_TTL_MS + 1;
      const stillPenalized = pricedPeer('a'.repeat(40), ['gpt-6.1-sol']);
      await (node as any)._enrichPeersWithOnChainStats([stillPenalized]);
      expect(stillPenalized.onChainDiffServices).toEqual(['gpt-6.1-sol']);

      cached.fetchedAt -= VERIFICATION_STATUS_STALE_MAX_MS;
      const failedOpen = pricedPeer('a'.repeat(40), ['gpt-6.1-sol']);
      failedOpen.onChainDiffServices = ['gpt-6.1-sol'];
      await (node as any)._enrichPeersWithOnChainStats([failedOpen]);
      expect(failedOpen.onChainDiffServices).toBeUndefined();
    });
  });

  describe('unavailable on-chain trust reads', () => {
    function peerWithIdentityAndFreeModel(peerId = 'a'.repeat(40)): PeerInfo {
      const peer = makePeer(peerId);
      peer.providerPricing = {
        openai: {
          defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
          services: { 'free-model': { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
        },
      };
      peer.metadata = {
        peerId: peer.peerId,
        version: 10,
        providers: [],
        region: 'unknown',
        timestamp: Date.now(),
        signature: '00'.repeat(65),
        verifications: { github: [{ username: 'octocat', repository: 'proof' }] },
      };
      return peer;
    }

    function stubGithubProof(peerId: string, now: number) {
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({
        type: GITHUB_VERIFICATION_PROOF_TYPE,
        peerId,
        username: 'octocat',
      }), { status: 200 }));
      const proofFetch = vi.spyOn(publicJson, 'fetchPublicProof').mockImplementation(fetchMock);
      const collector = {
        collect: vi.fn().mockResolvedValue({
          version: 1,
          identities: [{
            kind: 'github', claim: 'octocat', identityId: 'github:42', status: 'available', fetchedAtMs: now,
            createdAtMs: now - 10 * 365.25 * 86_400_000,
            projects: Array.from({ length: 8 }, (_, index) => ({
              id: index + 1, name: `project-${index}`, createdAtMs: now - 4 * 365.25 * 86_400_000,
              stars: 100, archived: false,
            })),
          }],
        }),
      };
      return { proofFetch, collector };
    }

    function verifiedGithubResults(peerId: string, now: number): NonNullable<PeerInfo['verificationResults']> {
      return {
        verified: true,
        checkedAtMs: now,
        domains: [],
        github: [{ username: 'octocat', repository: 'proof', peerId, verified: true, checkedAtMs: now }],
        identityHistory: {
          version: 1,
          identities: [{
            kind: 'github', claim: 'octocat', identityId: 'github:42', status: 'available', fetchedAtMs: now,
            createdAtMs: now - 10 * 365.25 * 86_400_000,
            projects: Array.from({ length: 8 }, (_, index) => ({
              id: index + 1, name: `project-${index}`, createdAtMs: now - 4 * 365.25 * 86_400_000,
              stars: 100, archived: false,
            })),
          }],
        },
      };
    }

    it('does not compute a partial identity+free-model score and skips readWithMisses when chain RPC is unreachable', async () => {
      const node = new AntseedNode({ role: 'buyer' });
      const peer = peerWithIdentityAndFreeModel();
      const now = Date.now();
      const { proofFetch, collector } = stubGithubProof(peer.peerId, now);
      (node as any)._identityHistoryCollector = collector;
      const readWithMisses = vi.fn();
      (node as any)._rpcHealth = { reachable: false, reportFailure: vi.fn(), stop: vi.fn() };
      (node as any)._trustSignalsClient = { readWithMisses };
      try {
        (node as any)._started = true;
        (node as any)._queueExternalVerification([peer]);
        await (node as any)._externalVerificationChain;
        await (node as any)._enrichPeersWithOnChainStats([peer]);

        expect(readWithMisses).not.toHaveBeenCalled();
        expect(peer.verificationResults?.verified).toBe(true);
        expect(peer.onChainReputationScore).toBeUndefined();
        expect(peer.trust).toBeUndefined();
      } finally {
        proofFetch.mockRestore();
        await node.stop();
      }
    });

    it('reports RPC failure on transient read errors and incomplete reads, preserving cached snapshots and leaving cold-start peers unscored', async () => {
      const node = new AntseedNode({ role: 'buyer' });
      const cachedId = 'a'.repeat(40);
      const coldId = 'b'.repeat(40);
      const reportFailure = vi.fn();
      (node as any)._rpcHealth = { reachable: true, reportFailure, stop: vi.fn() };
      (node as any)._trustSignalsClient = trustClient(vi.fn(async (sellers: string[]) => new Map(sellers.map((seller) => [seller, signals()]))));

      await (node as any)._enrichPeersWithOnChainStats([makePeer(cachedId)]);
      // Expire the cached entry so the next pass hits the RPC again.
      (node as any)._onChainStatsCache.get(cachedId).fetchedAt -= ON_CHAIN_STATS_TTL_MS + 1;

      // Transient RPC throw: reportFailure fires, cached snapshot survives, cold-start peer with
      // verified identity stays unscored (proving off-chain evidence alone does not score during failure).
      const now = Date.now();
      (node as any)._trustSignalsClient = trustClient(vi.fn().mockRejectedValue(new Error('HTTP 429')));
      const cachedAfterThrow = makePeer(cachedId);
      const coldAfterThrow = peerWithIdentityAndFreeModel(coldId);
      coldAfterThrow.verificationResults = verifiedGithubResults(coldId, now);
      expect(computeTrustScore(coldAfterThrow, now)?.score).toBeGreaterThan(20);
      await (node as any)._enrichPeersWithOnChainStats([cachedAfterThrow, coldAfterThrow]);
      expect(reportFailure).toHaveBeenCalledTimes(1);
      expect(cachedAfterThrow.onChainAgentId).toBe(123);
      expect(cachedAfterThrow.onChainReputationScore).toBeGreaterThan(30);
      expect(coldAfterThrow.onChainReputationScore).toBeUndefined();
      expect(coldAfterThrow.trust).toBeUndefined();

      // Incomplete read (omitted from both signals and unregistered): same behavior.
      (node as any)._trustSignalsClient = trustClient(vi.fn(async () => new Map()), [`0x${cachedId}`, cachedId, `0x${coldId}`, coldId]);
      const cachedAfterIncomplete = makePeer(cachedId);
      const coldAfterIncomplete = peerWithIdentityAndFreeModel(coldId);
      coldAfterIncomplete.verificationResults = verifiedGithubResults(coldId, now);
      expect(computeTrustScore(coldAfterIncomplete, now)?.score).toBeGreaterThan(20);
      await (node as any)._enrichPeersWithOnChainStats([cachedAfterIncomplete, coldAfterIncomplete]);
      expect(reportFailure).toHaveBeenCalledTimes(2);
      expect(cachedAfterIncomplete.onChainAgentId).toBe(123);
      expect(cachedAfterIncomplete.onChainReputationScore).toBeGreaterThan(30);
      expect(coldAfterIncomplete.onChainReputationScore).toBeUndefined();
      expect(coldAfterIncomplete.trust).toBeUndefined();
    });

    it('marks permanent peer-not-authorized errors as cleared without reporting RPC failure or restoring cached snapshots', async () => {
      const node = new AntseedNode({ role: 'buyer' });
      const contract = '0x' + '1'.repeat(40);
      const withContract = (): PeerInfo => ({
        ...makePeer(),
        metadata: { sellerContract: contract } as unknown as PeerInfo['metadata'],
      });
      const reportFailure = vi.fn();
      (node as any)._started = true;
      (node as any)._rpcHealth = { reachable: true, reportFailure, stop: vi.fn() };
      (node as any)._sellerAddressResolver = {
        resolveSellerAddress: vi.fn().mockResolvedValue(contract),
      };
      (node as any)._trustSignalsClient = trustClient(vi.fn(async (sellers: string[]) => new Map(sellers.map((seller) => [seller, signals()]))));

      await (node as any)._enrichPeersWithOnChainStats([withContract()]);
      (node as any)._onChainStatsCache.get('a'.repeat(40)).fetchedAt -= ON_CHAIN_STATS_TTL_MS + 1;

      (node as any)._sellerAddressResolver = {
        resolveSellerAddress: vi.fn().mockRejectedValue(SellerAuthorizationError.peerNotAuthorized()),
      };
      const discovered = vi.fn();
      node.on('peers:discovered', discovered);
      const revoked = withContract();
      (node as any)._queuePartialPeerEnrichment([revoked]);
      await (node as any)._partialPeerEnrichmentChain;
      expect(reportFailure).not.toHaveBeenCalled();
      expect(revoked.onChainStatsCleared).toBe('unauthorized');
      expect(revoked.onChainAgentId).toBeUndefined();
      expect(revoked.onChainReputationScore).toBeUndefined();
      expect(revoked.trust).toBeUndefined();
      expect(discovered).toHaveBeenCalledTimes(1);
      expect(discovered.mock.calls[0]![0][0]?.onChainStatsCleared).toBe('unauthorized');

      // External verification finishing on an unauthorized peer must not score it.
      revoked.verificationResults = {
        verified: true,
        checkedAtMs: Date.now(),
        domains: [],
        github: [{ username: 'octocat', repository: 'proof', peerId: revoked.peerId, verified: true, checkedAtMs: Date.now() }],
        identityHistory: {
          version: 1,
          identities: [{
            kind: 'github', claim: 'octocat', identityId: 'github:42', status: 'available', fetchedAtMs: Date.now(),
            createdAtMs: Date.now() - 10 * 365.25 * 86_400_000,
            projects: [{ id: 1, name: 'p1', createdAtMs: Date.now() - 4 * 365.25 * 86_400_000, stars: 100, archived: false }],
          }],
        },
      };
      (node as any)._applyTrustAfterExternalVerification(revoked);
      expect(revoked.onChainReputationScore).toBeUndefined();
      expect(revoked.trust).toBeUndefined();
    });

    it('marks confirmed unregistered sellers as cleared and emits them with or without verified identity', async () => {
      const node = new AntseedNode({ role: 'buyer' });
      const peer = peerWithIdentityAndFreeModel();
      const plainPeer = makePeer('b'.repeat(40));
      const now = Date.now();
      const { proofFetch, collector } = stubGithubProof(peer.peerId, now);
      (node as any)._identityHistoryCollector = collector;
      (node as any)._trustSignalsClient = trustClient(vi.fn(async () => new Map()));
      const discovered = vi.fn();
      node.on('peers:discovered', discovered);
      try {
        (node as any)._started = true;
        (node as any)._queueExternalVerification([peer]);
        await (node as any)._externalVerificationChain;
        // Pending on-chain check: must not score yet.
        expect(peer.onChainReputationScore).toBeUndefined();

        // Registry confirms agentId === 0 (unregistered): identity + free-model score is authoritative,
        // and both peers carry onChainStatsCleared: 'unregistered' so BuyerProxy drops any stale chain snapshot.
        (node as any)._queuePartialPeerEnrichment([peer, plainPeer]);
        await (node as any)._partialPeerEnrichmentChain;
        expect(peer.onChainStatsCleared).toBe('unregistered');
        expect(peer.onChainReputationScore).toBeGreaterThan(20);
        expect(peer.trust?.identity?.kind).toBe('github');
        expect(plainPeer.onChainStatsCleared).toBe('unregistered');
        expect(plainPeer.onChainReputationScore).toBeUndefined();
        const emitted = discovered.mock.calls.at(-1)?.[0] as PeerInfo[];
        expect(emitted.map((p) => p.peerId).sort()).toEqual([peer.peerId, plainPeer.peerId]);
      } finally {
        proofFetch.mockRestore();
        await node.stop();
      }
    });

    it('scores when external verification finishes after a fresh confirmed-unregistered check, but skips expired negative cache entries', async () => {
      const node = new AntseedNode({ role: 'buyer' });
      const peer = peerWithIdentityAndFreeModel();
      const now = Date.now();
      const { proofFetch, collector } = stubGithubProof(peer.peerId, now);
      (node as any)._identityHistoryCollector = collector;
      (node as any)._trustSignalsClient = trustClient(vi.fn(async () => new Map()));
      try {
        (node as any)._started = true;
        // On-chain check confirms unregistered before external verification runs.
        await (node as any)._enrichPeersWithOnChainStats([peer]);

        const freshUnreg = peerWithIdentityAndFreeModel();
        (node as any)._queueExternalVerification([freshUnreg]);
        await (node as any)._externalVerificationChain;
        expect(freshUnreg.onChainReputationScore).toBeGreaterThan(20);
        expect(freshUnreg.trust?.identity?.kind).toBe('github');

        // Once the negative cache entry expires, external verification must not score prematurely before a fresh chain read.
        (node as any)._onChainStatsCache.get(peer.peerId).fetchedAt -= ON_CHAIN_STATS_MISS_TTL_MS + 1;
        (node as any)._externalVerificationCache.clear();
        const expiredUnreg = peerWithIdentityAndFreeModel();
        (node as any)._queueExternalVerification([expiredUnreg]);
        await (node as any)._externalVerificationChain;
        expect(expiredUnreg.onChainReputationScore).toBeUndefined();
        expect(expiredUnreg.trust).toBeUndefined();
      } finally {
        proofFetch.mockRestore();
        await node.stop();
      }
    });

    it('clears a stale cached snapshot populated by concurrent external verification when readWithMisses confirms unregistered', async () => {
      const node = new AntseedNode({ role: 'buyer' });
      const peer = peerWithIdentityAndFreeModel();
      const now = Date.now();
      const { proofFetch, collector } = stubGithubProof(peer.peerId, now);
      (node as any)._identityHistoryCollector = collector;

      // Seed an expired positive on-chain cache entry from an earlier registration.
      (node as any)._onChainStatsCache.set(peer.peerId, {
        kind: 'snapshot',
        signals: signals(),
        fetchedAt: now - ON_CHAIN_STATS_TTL_MS - 1_000,
        sellerContract: null,
        seq: 1,
      });

      let releaseRead!: () => void;
      const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
      (node as any)._trustSignalsClient = {
        readWithMisses: vi.fn(async (sellers: string[]) => {
          await readGate;
          return { signals: new Map(), unregistered: new Set(sellers), washFlagged: new Map() };
        }),
      };

      try {
        (node as any)._started = true;
        // Start on-chain enrichment (suspended on readWithMisses), then finish external
        // verification while it is in flight so the expired snapshot is applied to `peer`.
        const enrichPromise = (node as any)._enrichPeersWithOnChainStats([peer]);
        (node as any)._queueExternalVerification([peer]);
        await (node as any)._externalVerificationChain;
        expect(typeof peer.onChainStatsFetchedAt).toBe('number');
        expect(peer.onChainAgentId).toBe(123);
        expect(peer.onChainReputationScore).toBeGreaterThan(60);

        // Now readWithMisses confirms the seller is unregistered: stale chain signals
        // must be cleared and only the valid off-chain identity+free-model score kept.
        releaseRead();
        await enrichPromise;
        expect(peer.onChainStatsCleared).toBe('unregistered');
        expect(peer.onChainStatsFetchedAt).toBeUndefined();
        expect(peer.onChainAgentId).toBeUndefined();
        expect(peer.trust?.power).toBeNull();
        expect(peer.trust?.usage).toBeNull();
        expect(peer.trust?.identity?.kind).toBe('github');
        expect(peer.onChainReputationScore).toBeGreaterThan(20);
        expect(peer.onChainReputationScore).toBeLessThanOrEqual(25);
      } finally {
        releaseRead();
        proofFetch.mockRestore();
        await node.stop();
      }
    });

    it('does not gate or report settlement RPC health when a custom payments.readProvider is configured', async () => {
      const node = new AntseedNode({
        role: 'buyer',
        payments: { enabled: true, readProvider: {} as any },
      });
      const reportFailure = vi.fn();
      (node as any)._rpcHealth = { reachable: false, reportFailure, stop: vi.fn() };
      const read = vi.fn(async (sellers: string[]) => new Map(sellers.map((seller) => [seller, signals()])));
      (node as any)._trustSignalsClient = trustClient(read);

      const peer = makePeer();
      await (node as any)._enrichPeersWithOnChainStats([peer]);
      expect(read).toHaveBeenCalledTimes(1);
      expect(peer.onChainAgentId).toBe(123);
      expect(peer.onChainReputationScore).toBeGreaterThan(30);

      // A failure on the custom readProvider must not trip settlement RPC health.
      (node as any)._onChainStatsCache.get(peer.peerId).fetchedAt -= ON_CHAIN_STATS_TTL_MS + 1;
      (node as any)._trustSignalsClient = trustClient(vi.fn().mockRejectedValue(new Error('custom readProvider timeout')));
      await (node as any)._enrichPeersWithOnChainStats([makePeer()]);
      expect(reportFailure).not.toHaveBeenCalled();
      await node.stop();
    });

    it('drops delayed external verification for an announcement superseded by a newer metadata timestamp', async () => {
      const node = new AntseedNode({ role: 'buyer' });
      const now = Date.now();
      const contractA = '0x' + '1'.repeat(40);
      const contractB = '0x' + '2'.repeat(40);
      const peerA = peerWithIdentityAndFreeModel();
      peerA.metadata = { ...peerA.metadata!, sellerContract: contractA, timestamp: now - 5_000 };
      const peerB = makePeer(peerA.peerId);
      peerB.metadata = {
        peerId: peerB.peerId,
        version: 10,
        providers: [],
        region: 'unknown',
        timestamp: now,
        signature: '00'.repeat(65),
        sellerContract: contractB,
      };

      // Cache an earlier trust snapshot for contract A.
      (node as any)._onChainStatsCache.set(peerA.peerId, {
        kind: 'snapshot',
        signals: signals(),
        fetchedAt: now - 10_000,
        sellerContract: contractA.slice(2),
        seq: 1,
      });

      let releaseProof!: () => void;
      const proofGate = new Promise<void>((resolve) => { releaseProof = resolve; });
      let markProofStarted!: () => void;
      const proofStarted = new Promise<void>((resolve) => { markProofStarted = resolve; });
      const { proofFetch, collector } = stubGithubProof(peerA.peerId, now);
      proofFetch.mockImplementation(vi.fn(async () => {
        markProofStarted();
        await proofGate;
        return new Response(JSON.stringify({
          type: GITHUB_VERIFICATION_PROOF_TYPE,
          peerId: peerA.peerId,
          username: 'octocat',
        }), { status: 200 });
      }));
      (node as any)._identityHistoryCollector = collector;
      (node as any)._trustSignalsClient = trustClient(vi.fn(async () => new Map()));
      const discovered = vi.fn();
      node.on('peers:discovered', discovered);

      try {
        (node as any)._started = true;
        (node as any)._queueExternalVerification([peerA]);
        await proofStarted;
        // Newer announcement B arrives while A's verification is actively in flight.
        await (node as any)._enrichPeersWithOnChainStats([peerB]);
        releaseProof();
        await (node as any)._externalVerificationChain;

        expect(peerA.onChainReputationScore).toBeUndefined();
        expect(peerA.verificationResults).toBeUndefined();
        expect(discovered).not.toHaveBeenCalled();
      } finally {
        releaseProof();
        proofFetch.mockRestore();
        await node.stop();
      }
    });

    it('delivers in-flight verification results to a newer announcement with unchanged claims', async () => {
      const node = new AntseedNode({ role: 'buyer' });
      const now = Date.now();
      const peerA = peerWithIdentityAndFreeModel();
      peerA.metadata = { ...peerA.metadata!, timestamp: now - 5_000 };
      const peerB = peerWithIdentityAndFreeModel(peerA.peerId);
      peerB.metadata = { ...peerB.metadata!, timestamp: now };

      let releaseProof!: () => void;
      const proofGate = new Promise<void>((resolve) => { releaseProof = resolve; });
      let markProofStarted!: () => void;
      const proofStarted = new Promise<void>((resolve) => { markProofStarted = resolve; });
      const { proofFetch, collector } = stubGithubProof(peerA.peerId, now);
      proofFetch.mockImplementation(vi.fn(async () => {
        markProofStarted();
        await proofGate;
        return new Response(JSON.stringify({
          type: GITHUB_VERIFICATION_PROOF_TYPE,
          peerId: peerA.peerId,
          username: 'octocat',
        }), { status: 200 });
      }));
      (node as any)._identityHistoryCollector = collector;
      (node as any)._trustSignalsClient = trustClient(vi.fn(async () => new Map()));
      const discovered = vi.fn();
      node.on('peers:discovered', discovered);

      try {
        (node as any)._started = true;
        await (node as any)._enrichPeersWithOnChainStats([peerA]);
        (node as any)._queueExternalVerification([peerA]);
        await proofStarted;
        // Newer announcement B has identical claims and a newer signed timestamp.
        (node as any)._queueExternalVerification([peerB]);
        releaseProof();
        await (node as any)._externalVerificationChain;

        expect(peerA.verificationResults).toBeUndefined();
        expect(peerB.verificationResults?.verified).toBe(true);
        expect(peerB.trust?.identity?.kind).toBe('github');
        expect(peerB.onChainReputationScore).toBeGreaterThan(20);
        expect(discovered).toHaveBeenCalledTimes(1);
        expect(discovered.mock.calls[0]![0][0]).toBe(peerB);
      } finally {
        releaseProof();
        proofFetch.mockRestore();
        await node.stop();
      }
    });

    it('honors a confirmed wash-trading verdict even when Round 2 fails on an incomplete read', async () => {
      const node = new AntseedNode({ role: 'buyer' });
      const peerId = 'a'.repeat(40);
      const address = `0x${peerId}`;
      const reportFailure = vi.fn();
      (node as any)._rpcHealth = { reachable: true, reportFailure, stop: vi.fn() };
      (node as any)._trustSignalsClient = trustClient(vi.fn(async (sellers: string[]) => new Map(sellers.map((seller) => [seller, signals()]))));

      const initial = makePeer(peerId);
      await (node as any)._enrichPeersWithOnChainStats([initial]);
      const originalFetchedAt = initial.onChainStatsFetchedAt!;
      expect(initial.onChainReputationScore).toBeGreaterThan(30);

      // Expire the cache entry so the next pass reads again; Round 2 fails, but Round 1 confirmed washFlagged.
      const expiredFetchedAt = originalFetchedAt - ON_CHAIN_STATS_TTL_MS - 1_000;
      (node as any)._onChainStatsCache.get(peerId).fetchedAt = expiredFetchedAt;
      (node as any)._trustSignalsClient = trustClient(
        vi.fn(async () => new Map()),
        [address, peerId],
        new Map([[address, { shareBps: 5_000 }]]),
      );

      const refreshed = makePeer(peerId);
      await (node as any)._enrichPeersWithOnChainStats([refreshed]);
      expect(reportFailure).toHaveBeenCalledTimes(1);
      expect(refreshed.onChainWashFlagged).toBe(true);
      expect(refreshed.onChainWashShareBps).toBe(5_000);
      expect(refreshed.onChainReputationScore).toBe(0);
      expect(refreshed.trust?.washFlagged).toBe(true);
      // Snapshot timestamp stays stale so the incomplete read is still retried.
      expect(refreshed.onChainStatsFetchedAt).toBe(expiredFetchedAt);
      expect((node as any)._onChainStatsCache.get(peerId).fetchedAt).toBe(expiredFetchedAt);
      expect((node as any)._onChainStatsCache.get(peerId).signals.washFlagged).toBe(true);

      // Even an unregistered seller confirmed wash-flagged scores 0 rather than getting an identity bonus.
      const unregWashId = 'c'.repeat(40);
      const unregWashAddr = `0x${unregWashId}`;
      const unregWashPeer = peerWithIdentityAndFreeModel(unregWashId);
      const now = Date.now();
      unregWashPeer.verificationResults = {
        verified: true,
        checkedAtMs: now,
        domains: [],
        github: [{ username: 'octocat', repository: 'proof', peerId: unregWashId, verified: true, checkedAtMs: now }],
        identityHistory: {
          version: 1,
          identities: [{
            kind: 'github', claim: 'octocat', identityId: 'github:42', status: 'available', fetchedAtMs: now,
            createdAtMs: now - 10 * 365.25 * 86_400_000,
            projects: [{ id: 1, name: 'p1', createdAtMs: now - 4 * 365.25 * 86_400_000, stars: 100, archived: false }],
          }],
        },
      };
      (node as any)._trustSignalsClient = trustClient(
        vi.fn(async () => new Map()),
        [],
        new Map([[unregWashAddr, { shareBps: 7_500 }]]),
      );
      await (node as any)._enrichPeersWithOnChainStats([unregWashPeer]);
      expect(unregWashPeer.onChainStatsCleared).toBe('unregistered');
      expect(unregWashPeer.onChainWashFlagged).toBe(true);
      expect(unregWashPeer.onChainReputationScore).toBe(0);
      expect(unregWashPeer.trust?.washFlagged).toBe(true);
      await node.stop();
    });

    it('prevents superseded delayed chain reads and authorization errors from clobbering a newer announcement cache entry', async () => {
      const node = new AntseedNode({ role: 'buyer' });
      const now = Date.now();
      const peerId = 'a'.repeat(40) as PeerInfo['peerId'];
      const contractA = '0x' + '1'.repeat(40);
      const contractB = '0x' + '2'.repeat(40);
      const makeContractPeer = (sellerContract: string, timestamp: number): PeerInfo => ({
        ...makePeer(peerId),
        metadata: {
          peerId,
          version: 10,
          providers: [],
          region: 'unknown',
          timestamp,
          signature: '00'.repeat(65),
          sellerContract,
        },
      });

      let releaseReadA!: () => void;
      const readAGate = new Promise<void>((resolve) => { releaseReadA = resolve; });
      let releaseAuthA: (() => void) | undefined;
      let markReadAStarted!: () => void;
      const readAStarted = new Promise<void>((resolve) => { markReadAStarted = resolve; });

      (node as any)._sellerAddressResolver = {
        resolveSellerAddress: vi.fn(async (_id: string, meta?: { sellerContract?: string }) => meta?.sellerContract ?? `0x${peerId}`),
      };
      (node as any)._trustSignalsClient = {
        readWithMisses: vi.fn(async (sellers: string[]) => {
          if (sellers.includes(contractA)) {
            markReadAStarted();
            await readAGate;
            return { signals: new Map([[contractA, signals({ agentId: 11 })]]), unregistered: new Set(), washFlagged: new Map() };
          }
          return { signals: new Map([[contractB, signals({ agentId: 22 })]]), unregistered: new Set(), washFlagged: new Map() };
        }),
      };

      try {
        const peerA = makeContractPeer(contractA, now - 5_000);
        const peerB = makeContractPeer(contractB, now);
        const enrichA = (node as any)._enrichPeersWithOnChainStats([peerA]);
        await readAStarted;
        await (node as any)._enrichPeersWithOnChainStats([peerB]);
        releaseReadA();
        await enrichA;

        // Cache must still hold B's contract and agentId, not A's delayed result.
        const cachedAfterDelayedRead = (node as any)._onChainStatsCache.get(peerId);
        expect(cachedAfterDelayedRead.sellerContract).toBe(contractB.slice(2));
        expect(cachedAfterDelayedRead.signals.agentId).toBe(22);

        // Start A's authorization check BEFORE B supersedes it, then populate B's cache entry,
        // then reject A with peer-not-authorized: B's cached entry must survive.
        const node2 = new AntseedNode({ role: 'buyer' });
        const authAGate = new Promise<void>((resolve) => { releaseAuthA = resolve; });
        let markAuthAStarted!: () => void;
        const authAStarted = new Promise<void>((resolve) => { markAuthAStarted = resolve; });
        (node2 as any)._sellerAddressResolver = {
          resolveSellerAddress: vi.fn(async (_id: string, meta?: { sellerContract?: string }) => {
            if (meta?.sellerContract === contractA) {
              markAuthAStarted();
              await authAGate;
              throw SellerAuthorizationError.peerNotAuthorized();
            }
            return meta?.sellerContract ?? `0x${peerId}`;
          }),
        };
        (node2 as any)._trustSignalsClient = {
          readWithMisses: vi.fn(async (sellers: string[]) => ({
            signals: new Map(sellers.map((s) => [s, signals({ agentId: 22 })])),
            unregistered: new Set<string>(),
            washFlagged: new Map(),
          })),
        };
        try {
          const inFlightA = makeContractPeer(contractA, now - 4_000);
          const newerB = makeContractPeer(contractB, now);
          const enrichAuthA = (node2 as any)._enrichPeersWithOnChainStats([inFlightA]);
          await authAStarted;
          await (node2 as any)._enrichPeersWithOnChainStats([newerB]);
          releaseAuthA?.();
          await enrichAuthA;

          const cachedAfterStaleUnauth = (node2 as any)._onChainStatsCache.get(peerId);
          expect(cachedAfterStaleUnauth.sellerContract).toBe(contractB.slice(2));
          expect(cachedAfterStaleUnauth.signals.agentId).toBe(22);
          expect(inFlightA.onChainStatsCleared).toBeUndefined();
        } finally {
          releaseAuthA?.();
          await node2.stop();
        }
      } finally {
        releaseReadA();
        releaseAuthA?.();
        await node.stop();
      }
    });

    it('scores subsequent discovery refreshes from cached external verification when settlement is disabled', async () => {
      const node = new AntseedNode({ role: 'buyer' });
      const now = Date.now();
      const peer = peerWithIdentityAndFreeModel();
      const { proofFetch, collector } = stubGithubProof(peer.peerId, now);
      (node as any)._identityHistoryCollector = collector;
      // No _trustSignalsClient configured (settlement disabled).
      try {
        (node as any)._started = true;
        (node as any)._queueExternalVerification([peer]);
        await (node as any)._externalVerificationChain;
        expect(peer.onChainReputationScore).toBeGreaterThan(20);

        // Next discovery refresh builds a fresh PeerInfo and attaches the cached verification proof.
        const refreshed = peerWithIdentityAndFreeModel(peer.peerId);
        (node as any)._attachCachedExternalVerificationResults([refreshed]);
        expect(refreshed.verificationResults?.verified).toBe(true);
        expect(refreshed.trust?.identity?.kind).toBe('github');
        expect(refreshed.onChainReputationScore).toBeGreaterThan(20);
      } finally {
        proofFetch.mockRestore();
        await node.stop();
      }
    });

    it('retains a cold wash-only verdict across unreachable RPC refreshes without suppressing retries, and applies Round 1 verdicts on Round 2 failure', async () => {
      const node = new AntseedNode({ role: 'buyer' });
      const washId = 'a'.repeat(40);
      const washAddr = `0x${washId}`;
      const unregId = 'c'.repeat(40);
      const unregAddr = `0x${unregId}`;
      const reportFailure = vi.fn();
      (node as any)._rpcHealth = { reachable: true, reportFailure, stop: vi.fn() };
      // Simulate Round 2 rejection: empty signals, confirmed washFlagged for washId, confirmed unregistered for unregId.
      (node as any)._trustSignalsClient = {
        readWithMisses: vi.fn(async () => ({
          signals: new Map(),
          unregistered: new Set([unregAddr]),
          washFlagged: new Map([[washAddr, { shareBps: 6_000 }]]),
        })),
      };

      const coldWashPeer = makePeer(washId);
      const unregPeer = makePeer(unregId);
      await (node as any)._enrichPeersWithOnChainStats([coldWashPeer, unregPeer]);
      expect(reportFailure).toHaveBeenCalledTimes(1);
      expect(coldWashPeer.onChainWashFlagged).toBe(true);
      expect(coldWashPeer.onChainWashShareBps).toBe(6_000);
      expect(coldWashPeer.onChainReputationScore).toBe(0);
      expect(coldWashPeer.onChainStatsFetchedAt).toBeUndefined();
      expect(typeof coldWashPeer.onChainStatsSeq).toBe('number');
      expect(unregPeer.onChainStatsCleared).toBe('unregistered');

      // While RPC is unreachable, a fresh PeerInfo for the cold wash-flagged peer must still score 0.
      (node as any)._rpcHealth = { reachable: false, reportFailure, stop: vi.fn() };
      const retryRead = vi.fn();
      (node as any)._trustSignalsClient = { readWithMisses: retryRead };
      const duringOutage = makePeer(washId);
      await (node as any)._enrichPeersWithOnChainStats([duringOutage]);
      expect(retryRead).not.toHaveBeenCalled();
      expect(duringOutage.onChainWashFlagged).toBe(true);
      expect(duringOutage.onChainReputationScore).toBe(0);
      expect(duringOutage.onChainStatsFetchedAt).toBeUndefined();

      // Once RPC recovers, the wash-only cold entry must NOT suppress a fresh read attempt.
      (node as any)._rpcHealth = { reachable: true, reportFailure, stop: vi.fn() };
      const recoveryRead = vi.fn(async (sellers: string[]) => new Map(sellers.map((s) => [s, signals({ washFlagged: true, washShareBps: 6_000 })])));
      (node as any)._trustSignalsClient = trustClient(recoveryRead);
      const afterRecovery = makePeer(washId);
      await (node as any)._enrichPeersWithOnChainStats([afterRecovery]);
      expect(recoveryRead).toHaveBeenCalledTimes(1);
      expect(typeof afterRecovery.onChainStatsFetchedAt).toBe('number');
      expect(afterRecovery.onChainReputationScore).toBe(0);
      await node.stop();
    });

    it('drops stale overlapping chain reads for the same signed announcement when a newer read finishes first', async () => {
      const node = new AntseedNode({ role: 'buyer' });
      const now = Date.now();
      const peerId = 'a'.repeat(40) as PeerInfo['peerId'];
      const makeSameAnnouncement = (): PeerInfo => ({
        ...makePeer(peerId),
        metadata: {
          peerId,
          version: 10,
          providers: [],
          region: 'unknown',
          timestamp: now,
          signature: '00'.repeat(65),
        },
      });

      let releaseRead1!: () => void;
      const read1Gate = new Promise<void>((resolve) => { releaseRead1 = resolve; });
      let markRead1Started!: () => void;
      const read1Started = new Promise<void>((resolve) => { markRead1Started = resolve; });
      let callCount = 0;

      (node as any)._trustSignalsClient = {
        readWithMisses: vi.fn(async (sellers: string[]) => {
          callCount += 1;
          if (callCount === 1) {
            markRead1Started();
            await read1Gate;
            return {
              signals: new Map(sellers.map((s) => [s, signals({ agentId: 77 })])),
              unregistered: new Set<string>(),
              washFlagged: new Map(),
            };
          }
          return { signals: new Map(), unregistered: new Set(sellers), washFlagged: new Map() };
        }),
      };

      try {
        const peer1 = makeSameAnnouncement();
        const peer2 = makeSameAnnouncement();
        const pass1 = (node as any)._enrichPeersWithOnChainStats([peer1]);
        await read1Started;
        await (node as any)._enrichPeersWithOnChainStats([peer2]);
        expect(peer2.onChainStatsCleared).toBe('unregistered');
        const seq2 = peer2.onChainStatsSeq!;
        expect(typeof seq2).toBe('number');

        releaseRead1();
        await pass1;
        // Pass 1 was superseded by Pass 2's higher committed readSeq: cache stays unregistered and peer1 is not mutated.
        expect((node as any)._onChainStatsCache.get(peerId).kind).toBe('unregistered');
        expect((node as any)._onChainStatsCache.get(peerId).seq).toBe(seq2);
        expect(peer1.onChainAgentId).toBeUndefined();
        expect(peer1.onChainStatsFetchedAt).toBeUndefined();
      } finally {
        releaseRead1();
        await node.stop();
      }
    });

    it('lets an earlier complete snapshot commit when a newer overlapping read fails', async () => {
      const node = new AntseedNode({ role: 'buyer' });
      const now = Date.now();
      const peerId = 'a'.repeat(40) as PeerInfo['peerId'];
      const makeSameAnnouncement = (): PeerInfo => ({
        ...makePeer(peerId),
        metadata: {
          peerId,
          version: 10,
          providers: [],
          region: 'unknown',
          timestamp: now,
          signature: '00'.repeat(65),
        },
      });

      let releaseRead1!: () => void;
      const read1Gate = new Promise<void>((resolve) => { releaseRead1 = resolve; });
      let markRead1Started!: () => void;
      const read1Started = new Promise<void>((resolve) => { markRead1Started = resolve; });
      let callCount = 0;

      (node as any)._trustSignalsClient = {
        readWithMisses: vi.fn(async (sellers: string[]) => {
          callCount += 1;
          if (callCount === 1) {
            markRead1Started();
            await read1Gate;
            return {
              signals: new Map(sellers.map((s) => [s, signals({ agentId: 77 })])),
              unregistered: new Set<string>(),
              washFlagged: new Map(),
            };
          }
          // Pass 2 fails transiently before Pass 1 resolves.
          throw new Error('HTTP 503');
        }),
      };

      try {
        const peer1 = makeSameAnnouncement();
        const peer2 = makeSameAnnouncement();
        const pass1 = (node as any)._enrichPeersWithOnChainStats([peer1]);
        await read1Started;
        await (node as any)._enrichPeersWithOnChainStats([peer2]);
        expect(peer2.onChainAgentId).toBeUndefined();

        releaseRead1();
        await pass1;
        // Pass 2 failed without committing, so Pass 1's complete snapshot commits cleanly.
        expect(peer1.onChainAgentId).toBe(77);
        expect(peer1.onChainReputationScore).toBeGreaterThan(30);
        const cached = (node as any)._onChainStatsCache.get(peerId);
        expect(cached.kind).toBe('snapshot');
        expect(cached.signals.agentId).toBe(77);
      } finally {
        releaseRead1();
        await node.stop();
      }
    });

    it('skips superseded announcements before assigning read sequences or querying RPC', async () => {
      const node = new AntseedNode({ role: 'buyer' });
      const now = Date.now();
      const peerId = 'a'.repeat(40) as PeerInfo['peerId'];
      const makeAt = (timestamp: number): PeerInfo => ({
        ...makePeer(peerId),
        metadata: {
          peerId,
          version: 10,
          providers: [],
          region: 'unknown',
          timestamp,
          signature: '00'.repeat(65),
        },
      });

      let releaseNewer!: () => void;
      const newerGate = new Promise<void>((resolve) => { releaseNewer = resolve; });
      let markNewerStarted!: () => void;
      const newerStarted = new Promise<void>((resolve) => { markNewerStarted = resolve; });
      const readWithMisses = vi.fn(async (sellers: string[]) => {
        markNewerStarted();
        await newerGate;
        return {
          signals: new Map(sellers.map((s) => [s, signals({ agentId: 88 })])),
          unregistered: new Set<string>(),
          washFlagged: new Map(),
        };
      });
      (node as any)._trustSignalsClient = { readWithMisses };

      try {
        const newer = makeAt(now);
        const older = makeAt(now - 5_000);
        const newerPass = (node as any)._enrichPeersWithOnChainStats([newer]);
        await newerStarted;

        // Superseded exhaustive sweep result enters while newer is still reading: skipped immediately.
        await (node as any)._enrichPeersWithOnChainStats([older]);
        expect(readWithMisses).toHaveBeenCalledTimes(1);
        expect(older.onChainStatsSeq).toBeUndefined();
        expect(older.onChainAgentId).toBeUndefined();

        releaseNewer();
        await newerPass;
        expect(newer.onChainAgentId).toBe(88);
        expect(newer.onChainReputationScore).toBeGreaterThan(30);
        expect((node as any)._onChainStatsCache.get(peerId).signals.agentId).toBe(88);
      } finally {
        releaseNewer();
        await node.stop();
      }
    });

    it('retains a wash verdict on an unregistered seller when a later wash read fails', async () => {
      const node = new AntseedNode({ role: 'buyer' });
      const peerId = 'e'.repeat(40);
      const addr = `0x${peerId}`;
      const now = Date.now();
      const makeUnreg = (): PeerInfo => {
        const peer = peerWithIdentityAndFreeModel(peerId);
        peer.verificationResults = verifiedGithubResults(peerId, now);
        return peer;
      };

      (node as any)._trustSignalsClient = trustClient(
        vi.fn(async () => new Map()),
        [],
        new Map([[addr, { shareBps: 8_000 }]]),
      );
      const initial = makeUnreg();
      await (node as any)._enrichPeersWithOnChainStats([initial]);
      expect(initial.onChainStatsCleared).toBe('unregistered');
      expect(initial.onChainWashFlagged).toBe(true);
      expect(initial.onChainReputationScore).toBe(0);

      // Expire miss TTL and simulate unread wash subcall (seller omitted from both signals and unregistered).
      (node as any)._onChainStatsCache.get(peerId).fetchedAt -= ON_CHAIN_STATS_MISS_TTL_MS + 1;
      (node as any)._trustSignalsClient = trustClient(vi.fn(async () => new Map()), [addr, peerId]);
      const retry = makeUnreg();
      await (node as any)._enrichPeersWithOnChainStats([retry]);
      expect(retry.onChainWashFlagged).toBe(true);
      expect(retry.onChainReputationScore).toBe(0);
      await node.stop();
    });

    it('preserves the live verification multiplier when external identity verification updates a peer', async () => {
      const node = new AntseedNode({ role: 'buyer' });
      const now = Date.now();
      const peer = peerWithIdentityAndFreeModel();
      const { proofFetch, collector } = stubGithubProof(peer.peerId, now);
      (node as any)._identityHistoryCollector = collector;
      (node as any)._trustSignalsClient = trustClient(vi.fn(async (sellers: string[]) => new Map(sellers.map((seller) => [seller, signals()]))));
      (node as any)._verificationSignalsClient = {
        readServiceVerdicts: vi.fn(async () => new Map([[123, {
          diff: ['free-model'],
          same: [],
          agent: { sameCount: 0, diffCount: 1, pointsMultiplierBps: 5_000 },
        }]])),
      };
      const discovered = vi.fn();
      node.on('peers:discovered', discovered);

      try {
        (node as any)._started = true;
        // First enrich populates on-chain snapshot and live verification status (50% multiplier).
        await (node as any)._enrichPeersWithOnChainStats([peer]);
        expect(peer.onChainVerificationStatus?.pointsMultiplierBps).toBe(5_000);
        const scoreBeforeIdentity = peer.onChainReputationScore!;

        // External verification runs on a fresh PeerInfo for the same peer and must keep the live multiplier.
        const freshForIdentity = peerWithIdentityAndFreeModel(peer.peerId);
        (node as any)._queueExternalVerification([freshForIdentity]);
        await (node as any)._externalVerificationChain;

        expect(freshForIdentity.onChainVerificationStatus?.pointsMultiplierBps).toBe(5_000);
        expect(typeof freshForIdentity.onChainVerificationFetchedAt).toBe('number');
        expect(freshForIdentity.trust?.verification?.multiplierBps).toBe(5_000);
        expect(freshForIdentity.trust?.identity?.kind).toBe('github');
        // Combined sum with identity stays halved by the 50% verification multiplier.
        expect(freshForIdentity.onChainReputationScore!).toBeGreaterThan(scoreBeforeIdentity);
        expect(freshForIdentity.onChainReputationScore!).toBeLessThan(60);
      } finally {
        proofFetch.mockRestore();
        await node.stop();
      }
    });

    it('delivers in-flight external verification results to an explicit awaitExternalVerification caller too', async () => {
      const node = new AntseedNode({ role: 'buyer' });
      const now = Date.now();
      const peerA = peerWithIdentityAndFreeModel();
      peerA.metadata = { ...peerA.metadata!, timestamp: now };
      const callerPeer = peerWithIdentityAndFreeModel(peerA.peerId);
      callerPeer.metadata = { ...callerPeer.metadata!, timestamp: now };

      let releaseProof!: () => void;
      const proofGate = new Promise<void>((resolve) => { releaseProof = resolve; });
      let markProofStarted!: () => void;
      const proofStarted = new Promise<void>((resolve) => { markProofStarted = resolve; });
      const { proofFetch, collector } = stubGithubProof(peerA.peerId, now);
      proofFetch.mockImplementation(vi.fn(async () => {
        markProofStarted();
        await proofGate;
        return new Response(JSON.stringify({
          type: GITHUB_VERIFICATION_PROOF_TYPE,
          peerId: peerA.peerId,
          username: 'octocat',
        }), { status: 200 });
      }));
      (node as any)._identityHistoryCollector = collector;
      (node as any)._trustSignalsClient = trustClient(vi.fn(async () => new Map()));
      const discovered = vi.fn();
      node.on('peers:discovered', discovered);

      try {
        (node as any)._started = true;
        await (node as any)._enrichPeersWithOnChainStats([peerA]);
        (node as any)._queueExternalVerification([peerA]);
        await proofStarted;

        // Explicit caller (findPeer with awaitExternalVerification: true) awaits the same in-flight verification.
        const callerPromise = (node as any)._verifyExternalClaimsForPeer(callerPeer);
        releaseProof();
        const verifiedCaller = await callerPromise;
        await (node as any)._externalVerificationChain;

        expect(proofFetch).toHaveBeenCalledTimes(1);
        expect(verifiedCaller).toBe(callerPeer);
        expect(callerPeer.verificationResults?.verified).toBe(true);
        expect(callerPeer.onChainReputationScore).toBeGreaterThan(20);
        expect(peerA.verificationResults?.verified).toBe(true);
        expect(discovered).toHaveBeenCalledTimes(1);
      } finally {
        releaseProof();
        proofFetch.mockRestore();
        await node.stop();
      }
    });
  });
});
