import { afterEach, describe, expect, it, vi } from 'vitest';
import { AntseedNode, ON_CHAIN_STATS_MISS_TTL_MS, ON_CHAIN_STATS_TTL_MS, VERIFICATION_STATUS_STALE_MAX_MS, VERIFICATION_STATUS_TTL_MS, type PeerInfo } from '../src/node.js';
import { GITHUB_VERIFICATION_PROOF_TYPE } from '../src/discovery/github-verification.js';
import * as publicJson from '../src/reputation/public-json.js';
import { Interface, type AbstractProvider } from 'ethers';
import { TrustSignalsClient } from '../src/payments/evm/trust-signals-client.js';
import { MULTICALL3_AGGREGATE3 } from '../src/payments/evm/multicall.js';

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
function trustClient(read: (sellers: string[]) => Promise<Map<string, unknown>>, failed: readonly string[] = []) {
  return {
    readWithMisses: async (sellers: string[]) => {
      const result = await read(sellers);
      return { signals: result, unregistered: new Set(sellers.filter((seller) => !result.has(seller) && !failed.includes(seller))) };
    },
  };
}

/** A collector that finds a long-lived GitHub portfolio for `octocat`, worth identity points. */
function githubHistoryCollector() {
  const now = Date.now();
  return { collect: vi.fn().mockResolvedValue({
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

    (node as any)._trustSignalsClient = trustClient(vi.fn().mockResolvedValue(new Map()), [peer.peerId, `0x${peer.peerId}`]);
    await (node as any)._enrichPeersWithOnChainStats([peer]);
    expect(peer.onChainReputationScore).toBe(80);
    expect(peer.onChainStatsFetchedAt).toBe(previousFetchedAt);
  });

  it.each([
    { failure: 'a failed agent-id read', fail: async () => new Map() },
    { failure: 'a read that failed as a whole', fail: async () => { throw new Error('HTTP 429'); } },
  ])('shows the previous snapshot after $failure and retries on the next pass', async ({ fail }) => {
    const node = new AntseedNode({ role: 'buyer' });
    const address = 'a'.repeat(40);
    const read = vi.fn(async (sellers: string[]) => new Map(sellers.map((seller) => [seller, signals()])));
    (node as any)._trustSignalsClient = trustClient(read);
    await (node as any)._enrichPeersWithOnChainStats([makePeer(address)]);
    // Expire the cached read so the next pass reads again, and fail it.
    (node as any)._onChainStatsCache.get(address).fetchedAt -= ON_CHAIN_STATS_TTL_MS;
    const failing = vi.fn(fail);
    (node as any)._trustSignalsClient = trustClient(failing, [`0x${address}`, address]);
    const rediscovered = makePeer(address);
    await (node as any)._enrichPeersWithOnChainStats([rediscovered]);
    expect(rediscovered.onChainAgentId).toBe(123);
    expect(rediscovered.onChainReputationScore).toBeGreaterThan(30);
    await (node as any)._enrichPeersWithOnChainStats([makePeer(address)]);
    expect(failing).toHaveBeenCalledTimes(2);
  });

  it('shows the previous snapshot after a failed read when the cache is full', async () => {
    const node = new AntseedNode({ role: 'buyer' }) as any;
    const address = 'a'.repeat(40);
    node._trustSignalsClient = trustClient(async (sellers) => new Map(sellers.map((seller) => [seller, signals()])));
    await node._enrichPeersWithOnChainStats([makePeer(address)]);
    const cache = node._onChainStatsCache;
    cache.get(address).fetchedAt -= ON_CHAIN_STATS_TTL_MS;
    for (let i = 0; cache.size < 4_096; i += 1) cache.set(`other-${i}`, { signals: signals(), fetchedAt: Date.now(), sellerContract: null });
    node._trustSignalsClient = trustClient(vi.fn().mockRejectedValue(new Error('HTTP 429')));
    const rediscovered = makePeer(address);
    await node._enrichPeersWithOnChainStats([rediscovered]);
    expect(rediscovered.onChainReputationScore).toBeGreaterThan(30);
    expect(cache.size).toBeLessThan(4_096);
  });

  it.each([true, false])('keeps a seller read in this pass when the full cache is pruned (agent id: %s)', async (registered) => {
    const node = new AntseedNode({ role: 'buyer' }) as any;
    const address = 'a'.repeat(40);
    node._trustSignalsClient = trustClient(async (sellers) => new Map(registered ? sellers.map((seller) => [seller, signals()]) : []));
    await node._enrichPeersWithOnChainStats([makePeer(address)]);
    const cache = node._onChainStatsCache;
    // The seller is the oldest entry, and its read has expired.
    cache.get(address).fetchedAt -= ON_CHAIN_STATS_TTL_MS;
    for (let i = 0; cache.size < 4_095; i += 1) cache.set(`other-${i}`, { signals: signals(), fetchedAt: Date.now(), sellerContract: null });
    await node._enrichPeersWithOnChainStats([makePeer(address), makePeer('b'.repeat(40))]);
    expect(cache.size).toBe(4_095);
    expect(cache.has(address)).toBe(true);
    expect(cache.has('other-0')).toBe(false);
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

  it('clears the staking and usage of a wash-flagged seller that gave up its agent id', async () => {
    const node = new AntseedNode({ role: 'buyer' }) as any;
    const peer = makePeer();
    node._trustSignalsClient = trustClient(async (sellers) => new Map(sellers.map((seller) => [seller, signals({ washFlagged: true, washShareBps: 6_000 })])));
    await node._enrichPeersWithOnChainStats([peer]);
    expect(peer.onChainPoolStakeAnts).toBe(10);

    node._onChainStatsCache.clear();
    peer.onChainStatsFetchedAt = Date.now() - ON_CHAIN_STATS_TTL_MS;
    node._trustSignalsClient = trustClient(async (sellers) => new Map(sellers.map((seller) => [seller, { agentId: 0, washFlagged: true, washShareBps: 6_000 }])));
    // Read, then answered from the cache; a rediscovered copy also drops the fields of an older copy it is merged over.
    const rediscovered = makePeer();
    await node._enrichPeersWithOnChainStats([peer]);
    await node._enrichPeersWithOnChainStats([rediscovered]);
    for (const cleared of [peer, { ...makePeer(), onChainPoolStakeAnts: 10, onChainUsageShareBps: 1_500, onChainPoolPowerShareBps: 1_500, onChainUsageEpoch: 22, onChainAgentId: 123, onChainChannelCount: 25, ...rediscovered }]) {
      expect(cleared).toMatchObject({ onChainWashFlagged: true, onChainWashShareBps: 6_000, onChainReputationScore: 0 });
      for (const field of ['onChainAgentId', 'onChainChannelCount', 'onChainUsageEpoch', 'onChainUsageShareBps', 'onChainPoolStakeAnts', 'onChainPoolPowerShareBps'] as const) {
        expect(cleared[field], field).toBeUndefined();
      }
      expect(cleared.trust).toMatchObject({ score: 0, usage: null, power: null });
    }
  });

  it('clears the staking date with the rest of a retired agent', async () => {
    const node = new AntseedNode({ role: 'buyer' }) as any;
    node._trustSignalsClient = trustClient(async () => new Map());
    const peer: PeerInfo = { ...makePeer(), onChainAgentId: 7, onChainStakedAtSec: 12_345 };
    await node._enrichPeersWithOnChainStats([peer]);
    expect({ ...makePeer(), onChainStakedAtSec: 12_345, ...peer }.onChainStakedAtSec).toBeUndefined();
  });

  it('dates a read by when it started, also a confirmed "no agent id"', async () => {
    vi.useFakeTimers({ now: 1_700_000_000_000 });
    try {
      const node = new AntseedNode({ role: 'buyer' }) as any;
      const registered = makePeer();
      const unregistered = makePeer('b'.repeat(40));
      node._trustSignalsClient = trustClient(async (sellers) => {
        vi.setSystemTime(1_700_000_005_000);
        return new Map([[sellers[0]!, signals()]]);
      });
      await node._enrichPeersWithOnChainStats([registered, unregistered]);
      expect(registered.onChainStatsFetchedAt).toBe(1_700_000_000_000);
      expect(unregistered.onChainStatsFetchedAt).toBe(1_700_000_000_000);
      // Answered from the cache, it keeps the time of the read.
      const again = makePeer('b'.repeat(40));
      await node._enrichPeersWithOnChainStats([again]);
      expect(again.onChainStatsFetchedAt).toBe(1_700_000_000_000);
    } finally {
      vi.useRealTimers();
    }
  });

  /** A trust client whose reads end when told; `answers` are by read, in the order they start. */
  function heldTrustReads(answers: Array<ReturnType<typeof signals> | null>) {
    const finish: Array<() => void> = [];
    const read = vi.fn((sellers: string[]) => new Promise<Map<string, unknown>>((resolve) => {
      const answer = answers[finish.length];
      finish.push(() => resolve(new Map(answer ? sellers.map((seller) => [seller, answer]) : [])));
    }));
    return { read, finish };
  }

  it.each([
    { newer: 'finds no agent id', answer: null },
    { newer: 'finds another usage', answer: signals({ usageShareBps: 300 }) },
    { newer: 'finds wash trading', answer: signals({ washFlagged: true }) },
  ])('a read that ends after a later one which $newer does not replace it', async ({ answer }) => {
    vi.useFakeTimers({ now: 1_700_000_000_000 });
    try {
      const node = new AntseedNode({ role: 'buyer' }) as any;
      const { read, finish } = heldTrustReads([signals(), answer]);
      node._trustSignalsClient = trustClient(read);
      const [early, late, next] = [makePeer(), makePeer(), makePeer()];
      const first = node._enrichPeersWithOnChainStats([early]);
      await vi.waitFor(() => expect(finish).toHaveLength(1), { interval: 0 });
      vi.setSystemTime(1_700_000_001_000);
      const second = node._enrichPeersWithOnChainStats([late]);
      await vi.waitFor(() => expect(finish).toHaveLength(2), { interval: 0 });
      finish[1]!();
      await second;
      finish[0]!();
      await first;
      await node._enrichPeersWithOnChainStats([next]);

      expect(read).toHaveBeenCalledTimes(2);
      expect(late.onChainStatsFetchedAt).toBe(1_700_000_001_000);
      for (const peer of [early, late, next]) {
        expect(peer.onChainStatsFetchedAt).toBe(late.onChainStatsFetchedAt);
        expect(peer.onChainUsageShareBps).toBe(answer?.usageShareBps);
        expect(peer.onChainAgentId).toBe(answer?.agentId);
        expect(peer.onChainWashFlagged).toBe(answer?.washFlagged);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('a slow read of a retired seller contract does not replace the read of the address the seller uses now', async () => {
    vi.useFakeTimers({ now: 1_700_000_000_000 });
    try {
      const node = new AntseedNode({ role: 'buyer' }) as any;
      const { read, finish } = heldTrustReads([signals({ agentId: 7 }), signals({ agentId: 8 })]);
      node._trustSignalsClient = trustClient(read);
      const [retired, current, next] = [makePeer(), makePeer(), makePeer()];
      retired.metadata = { sellerContract: 'c'.repeat(40) } as PeerInfo['metadata'];
      node._sellerAddressResolver = { resolveSellerAddress: async (peerId: string, metadata?: PeerInfo['metadata']) => metadata?.sellerContract ?? peerId };
      const first = node._enrichPeersWithOnChainStats([retired]);
      await vi.waitFor(() => expect(finish).toHaveLength(1), { interval: 0 });
      vi.setSystemTime(1_700_000_001_000);
      const second = node._enrichPeersWithOnChainStats([current]);
      await vi.waitFor(() => expect(finish).toHaveLength(2), { interval: 0 });
      finish[1]!();
      await second;
      finish[0]!();
      await first;
      await node._enrichPeersWithOnChainStats([next]);

      expect(read).toHaveBeenCalledTimes(2);
      // The slow read answers only for the address it was made for.
      expect([retired, current, next].map((peer) => peer.onChainAgentId)).toEqual([7, 8, 8]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads again when a cached read is from before the clock was set back', async () => {
    vi.useFakeTimers({ now: 1_700_000_000_000 });
    try {
      const node = new AntseedNode({ role: 'buyer' }) as any;
      const read = vi.fn(async (sellers: string[]) => new Map(sellers.map((seller) => [seller, signals()])));
      node._trustSignalsClient = trustClient(read);
      const peer = makePeer();
      await node._enrichPeersWithOnChainStats([peer]);
      vi.setSystemTime(1_700_000_000_000 - 4 * 60_000);
      await node._enrichPeersWithOnChainStats([peer, makePeer()]);
      expect(read).toHaveBeenCalledTimes(1);
      vi.setSystemTime(1_700_000_000_000 - 44 * 60_000);
      await node._enrichPeersWithOnChainStats([peer, makePeer()]);
      expect(read).toHaveBeenCalledTimes(2);
      expect(peer.onChainStatsFetchedAt).toBe(Date.now());
    } finally {
      vi.useRealTimers();
    }
  });

  it('evicts reads dated too far ahead to be used before a usable one', () => {
    const node = new AntseedNode({ role: 'buyer' }) as any;
    const cache = node._onChainStatsCache;
    const now = 1_700_000_000_000;
    const usable = makePeer().peerId;
    cache.set(usable, { signals: signals(), fetchedAt: now, sellerContract: null });
    for (let index = 0; index < 4_095; index += 1) cache.set(`ahead-${index}`, { signals: signals(), fetchedAt: now + 300_001, sellerContract: null });
    node._pruneOnChainStatsCache(now);
    expect([...cache.keys()]).toEqual([usable]);
  });

  describe('a wash verdict from around a step back of the clock', () => {
    const T = 1_700_000_000_000;
    const seller = 'a'.repeat(40);
    const clean = () => ({ signals: new Map([[seller, signals()]]), unregistered: new Set() });
    const flagged = () => ({ signals: new Map([[seller, signals({ washFlagged: true })]]), unregistered: new Set() });
    const washOnly = () => ({ signals: new Map(), unregistered: new Set(), washOnly: new Map([[seller, {}]]) });
    const failed = () => { throw new Error('RPC unavailable'); };
    function reading(...answers: Array<() => unknown>) {
      const node = new AntseedNode({ role: 'buyer' }) as any;
      const readWithMisses = vi.fn(async () => answers.shift()!());
      node._sellerAddressResolver = { resolveSellerAddress: async (peerId: string) => peerId };
      node._trustSignalsClient = { readWithMisses };
      const scoreAt = async (at: number) => { vi.setSystemTime(at); const peer = makePeer(); await node._enrichPeersWithOnChainStats([peer]); return peer.onChainReputationScore; };
      return { readWithMisses, scoreAt };
    }
    afterEach(() => { vi.useRealTimers(); });

    it.each([
      { found: 'after a complete read', before: [[T + 600_000, clean]], after: washOnly },
      { found: 'before the step, after a complete read that is still fresh', before: [[T - 1_000, clean], [T + 600_000, washOnly]], after: null },
      { found: 'by a complete read before the step, when the next read fails', before: [[T + 600_000, flagged]], after: failed },
    ] as Array<{ found: string; before: Array<[number, () => unknown]>; after: (() => unknown) | null }>)('ends with the next clean read when it was found $found', async ({ before, after }) => {
      vi.useFakeTimers({ now: T });
      const { readWithMisses, scoreAt } = reading(...before.map(([, answer]) => answer), ...(after ? [after] : []), clean);
      for (const [at] of before) await scoreAt(at);
      expect(await scoreAt(T)).toBe(0);
      expect(await scoreAt(T + 301_000)).toBeGreaterThan(0);
      expect(readWithMisses).toHaveBeenCalledTimes(before.length + (after ? 2 : 1));
    });

    it('ends with the next clean read when a complete read from before the step ended after it', async () => {
      vi.useFakeTimers({ now: T + 600_000 });
      let release = (): void => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      const { readWithMisses, scoreAt } = reading(() => held.then(clean), washOnly, clean);
      const early = scoreAt(T + 600_000);
      await vi.waitFor(() => expect(readWithMisses).toHaveBeenCalledTimes(1), { interval: 0 });
      expect(await scoreAt(T)).toBe(0);
      vi.setSystemTime(T + 1_000);
      release();
      expect(await early).toBe(0);
      expect(await scoreAt(T + 301_000)).toBeGreaterThan(0);
      expect(readWithMisses).toHaveBeenCalledTimes(3);
    });

    it.each([
      { later: 'the wash verdict', held: clean, ended: washOnly, flaggedAfter: true },
      { later: 'the clean read', held: washOnly, ended: clean, flaggedAfter: false },
    ])('two reads from before the step count in the order they started, also when the first ends last: $later stays', async ({ held, ended, flaggedAfter }) => {
      vi.useFakeTimers({ now: T + 600_000 });
      let release = (): void => {};
      const released = new Promise<void>((resolve) => { release = resolve; });
      const { readWithMisses, scoreAt } = reading(() => released.then(held), ended, failed, clean);
      const early = scoreAt(T + 600_000);
      await vi.waitFor(() => expect(readWithMisses).toHaveBeenCalledTimes(1), { interval: 0 });
      const expected = await scoreAt(T + 601_000);
      expect(expected === 0).toBe(flaggedAfter);
      vi.setSystemTime(T);
      release();
      expect(await early).toBe(expected);
      expect(await scoreAt(T + 1_000)).toBe(expected);
      expect(await scoreAt(T + 2_000)).toBeGreaterThan(0);
      expect(readWithMisses).toHaveBeenCalledTimes(4);
    });
  });

  it('evicts the least recently used read when the cache is full, without making a used one last longer', async () => {
    const node = new AntseedNode({ role: 'buyer' }) as any;
    const cache = node._onChainStatsCache;
    const now = Date.now();
    const used = makePeer();
    cache.set(used.peerId, { signals: signals(), fetchedAt: now - 1_000, sellerContract: null });
    for (let index = 0; index < 4_094; index += 1) cache.set(`other-${index}`, { signals: signals(), fetchedAt: now, sellerContract: null });
    node._trustSignalsClient = trustClient(async (sellers) => new Map(sellers.map((seller) => [seller, signals()])));
    await node._enrichPeersWithOnChainStats([used, makePeer('b'.repeat(40))]);
    expect(cache.get(used.peerId)?.fetchedAt).toBe(now - 1_000);
    expect(cache.has('other-0')).toBe(false);
  });

  it('keeps the last good score when one configured trust call fails, and caches nothing', async () => {
    const node = new AntseedNode({ role: 'buyer' }) as any;
    const usage = '0x' + '44'.repeat(20);
    const iface = new Interface(['function getAgentId(address) view returns (uint256)', 'function currentEpoch() view returns (uint256)',
      'function getAgentStats(uint256) view returns (uint64, uint64, uint256, uint64)', 'function sellerPointsByEpoch(uint256, address) view returns (uint256)',
      'function totalPoolPointsByEpoch(uint256) view returns (uint256)']);
    const results: Record<string, bigint[]> = { getAgentId: [7n], currentEpoch: [22n], getAgentStats: [20n, 0n, 9n, 1n], sellerPointsByEpoch: [1n], totalPoolPointsByEpoch: [4n] };
    let epochFails = false;
    const multicall = new Interface([MULTICALL3_AGGREGATE3]);
    const provider = { getCode: async () => '0x6080', call: async ({ data }: { data: string }) => {
      const [requests] = multicall.decodeFunctionData('aggregate3', data) as unknown as [Array<{ callData: string }>];
      return multicall.encodeFunctionResult('aggregate3', [requests.map(({ callData }) => {
        const { name } = iface.parseTransaction({ data: callData })!;
        return epochFails && name === 'currentEpoch' ? { success: false, returnData: '0x' }
          : { success: true, returnData: iface.encodeFunctionResult(name, results[name]!) };
      })]);
    } } as unknown as AbstractProvider;
    node._trustSignalsClient = new TrustSignalsClient(provider, { sellerRegistry: usage, channels: usage, usageAccounting: usage });
    const good = makePeer();
    await node._enrichPeersWithOnChainStats([good]);
    expect(good.onChainReputationScore).toBeGreaterThan(20);

    epochFails = true;
    const cached = node._onChainStatsCache.get(good.peerId);
    cached.fetchedAt -= ON_CHAIN_STATS_TTL_MS;
    const rediscovered = makePeer();
    await node._enrichPeersWithOnChainStats([rediscovered]);
    expect(rediscovered.onChainReputationScore).toBe(good.onChainReputationScore);
    expect(rediscovered.onChainUsageShareBps).toBe(2_500);
    expect(node._onChainStatsCache.get(good.peerId)).toBe(cached);
  });

  describe('a proven wash trader whose other reads fail', () => {
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
    const NOW = 1_700_000_000_000;
    type Read = { signals?: Record<string, unknown>; wash?: { washShareBps?: number }; until?: Promise<void> };

    /** A node whose next trust reads answer with `reads` in turn; past them, reads fail as a whole. */
    function setup(...reads: Read[]) {
      vi.useFakeTimers({ now: NOW });
      const node = new AntseedNode({ role: 'buyer' }) as any;
      const readWithMisses = vi.fn(async ([seller]: string[]) => {
        const read = reads.shift();
        if (!read) throw new Error('RPC unavailable');
        await read.until;
        return { signals: new Map(read.signals ? [[seller, read.signals]] : []), unregistered: new Set(), ...(read.wash ? { washOnly: new Map([[seller, read.wash]]) } : {}) };
      });
      node._trustSignalsClient = { readWithMisses };
      const enriched = async (peer = makePeer()): Promise<PeerInfo> => { await node._enrichPeersWithOnChainStats([peer]); return peer; };
      return { node, readWithMisses, enriched };
    }

    it('scores a seller 0 at once, and still reads the rest on the next pass', async () => {
      for (const known of [true, false]) {
        const { readWithMisses, enriched } = setup(...(known ? [{ signals: signals() }] : []), { wash: { washShareBps: 4_000 } }, { wash: {} }, {}, { signals: signals() });
        if (known) expect((await enriched()).onChainReputationScore).toBeGreaterThan(30);
        vi.setSystemTime(NOW + ON_CHAIN_STATS_TTL_MS);
        const before = readWithMisses.mock.calls.length;
        const flagged = await enriched();
        expect(flagged).toMatchObject({ onChainWashFlagged: true, onChainWashShareBps: 4_000, onChainReputationScore: 0, onChainWashFetchedAt: NOW + ON_CHAIN_STATS_TTL_MS });
        // The rest is still of the read before, or unread.
        expect(flagged.onChainStatsFetchedAt).toBe(known ? NOW : undefined);
        expect(flagged.onChainChannelCount).toBe(known ? 25 : undefined);
        // Read again at once each time; a read that says nothing keeps the verdict.
        for (const _ of [1, 2]) expect((await enriched()).onChainReputationScore).toBe(0);
        const cleared = await enriched();
        expect(readWithMisses).toHaveBeenCalledTimes(before + 4);
        // A later complete read without the verdict ends it.
        expect(cleared).toMatchObject({ onChainWashFlagged: false, onChainWashShareBps: 0 });
        expect(cleared.onChainReputationScore).toBeGreaterThan(30);
        expect('onChainWashFetchedAt' in cleared).toBe(false);
        await enriched();
        expect(readWithMisses).toHaveBeenCalledTimes(before + 4);
        vi.useRealTimers();
      }
    });

    it('goes by which of two overlapping reads started later', async () => {
      for (const washIsLater of [true, false]) {
        let release = (): void => {};
        const until = new Promise<void>((resolve) => { release = resolve; });
        const [clean, wash]: Read[] = [{ signals: signals() }, { wash: { washShareBps: 4_000 } }];
        const { readWithMisses, enriched } = setup({ ...(washIsLater ? clean : wash), until }, washIsLater ? wash! : clean!);
        const first = enriched();
        await vi.waitFor(() => expect(readWithMisses).toHaveBeenCalledTimes(1));
        vi.setSystemTime(NOW + 1_000);
        const second = await enriched();
        release();
        for (const peer of [await first, second, await enriched()]) {
          expect(peer.onChainWashFlagged).toBe(washIsLater);
          expect(peer.onChainReputationScore! > 0).toBe(!washIsLater);
        }
        // The complete read counts for the rest.
        expect((await enriched()).onChainStatsFetchedAt).toBe(washIsLater ? NOW : NOW + 1_000);
        expect(readWithMisses).toHaveBeenCalledTimes(2);
        vi.useRealTimers();
      }
    });

    it('counts only for the address it was read for', async () => {
      const { enriched } = setup({ wash: { washShareBps: 4_000 } });
      const at = (sellerContract?: string): PeerInfo => ({ ...makePeer(), metadata: { sellerContract } as PeerInfo['metadata'] });
      expect((await enriched(at())).onChainReputationScore).toBe(0);
      expect((await enriched(at('c'.repeat(40)))).onChainWashFlagged).toBeUndefined();
      expect((await enriched(at())).onChainReputationScore).toBe(0);
    });

    it('stays when a slow identity check of the seller ends after it', async () => {
      for (const known of [true, false]) {
        const { node, enriched } = setup(...(known ? [{ signals: signals() }] : [{}]), { wash: {} });
        const peer = makePeer();
        peer.metadata = { peerId: peer.peerId, version: 7, providers: [], region: 'unknown', timestamp: NOW, signature: 's',
          verifications: { github: [{ username: 'octocat' }] } } as unknown as PeerInfo['metadata'];
        await enriched(peer);
        let finish = (_: unknown): void => {};
        const collect = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
        node._identityHistoryCollector = { collect };
        vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
        vi.spyOn(publicJson, 'fetchPublicProof').mockRejectedValue(new Error('offline'));
        const check = node._verifyExternalClaimsForPeer(peer);
        await vi.waitFor(() => expect(collect).toHaveBeenCalled());
        vi.setSystemTime(NOW + ON_CHAIN_STATS_TTL_MS);
        await enriched({ ...makePeer(), metadata: peer.metadata });
        finish({ version: 1, identities: [] });
        expect(await check).toMatchObject({ onChainWashFlagged: true, onChainReputationScore: 0 });
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    });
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

    node.on('peers:discovered', discovered);
    const proofFetch = vi.spyOn(publicJson, 'fetchPublicProof').mockImplementation(fetchMock);
    (node as any)._identityHistoryCollector = githubHistoryCollector();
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

  describe('verified identity and the chain read', () => {
    const claimingPeer = (metadata: Record<string, unknown> = {}): PeerInfo => ({
      ...makePeer(),
      metadata: { peerId: 'a'.repeat(40), verifications: { github: [{ username: 'octocat', repository: 'proof' }] }, ...metadata } as unknown as PeerInfo['metadata'],
    });
    const setup = () => {
      const node = new AntseedNode({ role: 'buyer' }) as any;
      node._identityHistoryCollector = githubHistoryCollector();
      node._sellerAddressResolver = { resolveSellerAddress: async () => 'seller' };
      const verifyIdentity = async (peer: PeerInfo): Promise<void> => {
        const proofFetch = vi.spyOn(publicJson, 'fetchPublicProof').mockResolvedValueOnce(new Response(JSON.stringify({
          type: GITHUB_VERIFICATION_PROOF_TYPE, peerId: peer.peerId, username: 'octocat',
        }), { status: 200 }));
        try {
          await node._verifyExternalClaimsForPeer(peer);
        } finally {
          proofFetch.mockRestore();
        }
        expect(peer.verificationResults?.verified).toBe(true);
      };
      return {
        node,
        chain: (read: () => Promise<Map<string, unknown>>) => { node._trustSignalsClient = trustClient(read); },
        readChain: (peer: PeerInfo): Promise<void> => node._enrichPeersWithOnChainStats([peer]),
        verifyIdentity,
        /** Starts the identity check of `peer`, which waits for the public history of the account until the returned function is called. */
        startIdentityCheck: async (peer: PeerInfo): Promise<() => Promise<void>> => {
          const { collect } = node._identityHistoryCollector;
          let release = (): void => {};
          const held = new Promise<void>((resolve) => { release = resolve; });
          const history = await collect();
          collect.mockClear();
          collect.mockImplementationOnce(async () => { await held; return history; });
          const check = verifyIdentity(peer);
          await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(1));
          return async () => { release(); await check; };
        },
      };
    };
    const down = async () => { throw new Error('RPC down'); };
    const noAgentId = async () => new Map();

    it('does not score the identity alone while the chain read fails', async () => {
      const { chain, readChain, verifyIdentity } = setup();
      chain(down);
      const peer = claimingPeer();
      await readChain(peer);
      await verifyIdentity(peer);
      expect(peer.onChainReputationScore).toBeUndefined();

      chain(async () => new Map([['seller', signals()]]));
      await readChain(peer);
      expect(peer.trust?.identity?.score).toBeGreaterThan(0);
      expect(peer.trust?.power?.score).toBeGreaterThan(0);
    });

    it('scores the identity of a seller without an agent id, whichever check finishes first', async () => {
      const { node, chain, readChain, verifyIdentity } = setup();
      chain(noAgentId);
      const peer = claimingPeer();
      await verifyIdentity(peer);
      expect(peer.trust).toBeUndefined();
      await readChain(peer);
      expect(peer.trust?.identity?.score).toBeGreaterThan(0);

      // Found again: both answers come from the caches.
      const rediscovered = claimingPeer();
      node._attachCachedExternalVerificationResults([rediscovered]);
      await readChain(rediscovered);
      expect(rediscovered.trust?.identity?.score).toBeGreaterThan(0);

      const chainFirst = claimingPeer();
      await readChain(chainFirst);
      await verifyIdentity(chainFirst);
      expect(chainFirst.trust?.identity?.score).toBeGreaterThan(0);
    });

    it('emits the score when "no agent id" is read after the identity check', async () => {
      const { node, chain, verifyIdentity } = setup();
      chain(noAgentId);
      node._started = true;
      const discovered = vi.fn();
      node.on('peers:discovered', discovered);
      const peer = claimingPeer();
      await verifyIdentity(peer);
      node._queuePartialPeerEnrichment([peer]);
      await node._partialPeerEnrichmentChain;
      expect(discovered.mock.calls[0]?.[0]?.[0]?.trust?.identity?.score).toBeGreaterThan(0);
    });

    it('emits a seller whose score was cleared, but not one whose chain read failed', async () => {
      const { node, chain } = setup();
      node._started = true;
      const discovered = vi.fn();
      node.on('peers:discovered', discovered);
      const enrich = async () => {
        node._queuePartialPeerEnrichment([makePeer()]);
        await node._partialPeerEnrichmentChain;
      };
      chain(down);
      await enrich();
      expect(discovered).not.toHaveBeenCalled();
      chain(noAgentId);
      await enrich();
      expect(discovered).toHaveBeenCalledTimes(1);
      const [[[peer]]] = discovered.mock.calls;
      expect({ ...makePeer(), onChainReputationScore: 80, ...peer }.onChainReputationScore).toBeUndefined();
    });

    it.each([
      { miss: 'for another seller contract', sellerContract: '0x' + '1'.repeat(40), ageMs: 0 },
      { miss: 'that has expired', sellerContract: undefined, ageMs: ON_CHAIN_STATS_MISS_TTL_MS },
    ])('does not take a "no agent id" $miss as the answer', async ({ sellerContract, ageMs }) => {
      const { node, chain, readChain, verifyIdentity } = setup();
      chain(noAgentId);
      await readChain(claimingPeer());
      node._onChainStatsCache.get('a'.repeat(40)).fetchedAt -= ageMs;
      chain(down);
      const peer = claimingPeer({ sellerContract });
      await readChain(peer);
      await verifyIdentity(peer);
      expect(peer.trust).toBeUndefined();
    });

    it.each([
      { read: 'a wash verdict', next: { agentId: 0, washFlagged: true }, score: 0 },
      { read: 'no agent id', next: null, score: undefined },
    ])('an identity check that started before the chain said $read ends with that answer', async ({ next, score }) => {
      const { node, chain, readChain, startIdentityCheck } = setup();
      chain(async () => new Map([['seller', signals()]]));
      const slow = claimingPeer();
      await readChain(slow);
      expect(slow.onChainReputationScore).toBeGreaterThan(50);

      const cached = node._onChainStatsCache.get(slow.peerId);
      cached.fetchedAt -= ON_CHAIN_STATS_TTL_MS;
      slow.onChainStatsFetchedAt = cached.fetchedAt;
      const finishIdentityCheck = await startIdentityCheck(slow);
      chain(async () => new Map(next ? [['seller', next]] : []));
      const rescanned = claimingPeer();
      await readChain(rescanned);

      await finishIdentityCheck();
      expect(slow.onChainAgentId).toBeUndefined();
      expect(slow.onChainStatsFetchedAt).toBe(rescanned.onChainStatsFetchedAt);
      if (score === undefined) expect(slow.onChainReputationScore).toBe(slow.trust?.identity?.score);
      else expect(slow.onChainReputationScore).toBe(score);
    });

    it.each([
      { cached: 'a DIFF verdict', entry: { diffServices: ['gpt-4o'], sameServices: [], agent: { sameCount: 0, diffCount: 1, pointsMultiplierBps: 0 } } },
      { cached: 'no verdict', entry: null },
    ])('an identity check that ends after a change of agent id reports $cached read for the new agent, not those of the old one', async ({ entry }) => {
      const { node, chain, readChain, startIdentityCheck } = setup();
      const offering = (): PeerInfo => ({ ...claimingPeer(), providerPricing: { openai: {
        defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'gpt-4o': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } } as PeerInfo['providerPricing'] });
      chain(async () => new Map([['seller', signals({ agentId: 7 })]]));
      const slow = offering();
      await readChain(slow);
      const readAt = Date.now() - ON_CHAIN_STATS_TTL_MS;
      Object.assign(slow, { onChainStatsFetchedAt: readAt, onChainDiffServices: [], onChainSameServices: ['gpt-4o'], onChainVerificationFetchedAt: readAt,
        onChainVerificationStatus: { sameCount: 5, diffCount: 0, pointsMultiplierBps: 12_000 } });
      node._onChainStatsCache.get(slow.peerId).fetchedAt = readAt;
      const finishIdentityCheck = await startIdentityCheck(slow);

      chain(async () => new Map([['seller', signals({ agentId: 8 })]]));
      await readChain(offering());
      if (entry) {
        const fetchedAt = Date.now();
        node._verificationStatusCache.set(8, { agentId: 8, fetchedAt, services: [{ service: 'gpt-4o', fetchedAt, verdict: 'diff' }], status: entry.agent });
      }
      await finishIdentityCheck();
      expect(slow.onChainAgentId).toBe(8);
      expect(slow.onChainSameServices ?? []).toEqual([]);
      expect(slow.onChainDiffServices).toEqual(entry?.diffServices);
      expect(slow.onChainVerificationStatus).toEqual(entry?.agent);
      if (entry) expect(slow.onChainReputationScore).toBe(0);
      else expect(slow.onChainVerificationFetchedAt).toBeUndefined();
    });

    it.each(['a complete read', 'a read that failed otherwise'])('a queued identity check of a peer read before the clock was set back reports the wash and DIFF verdicts found since, the wash verdict by %s', async (found) => {
      const NOW = 1_700_000_000_000;
      vi.useFakeTimers({ now: NOW + 600_000 });
      try {
        const { node, readChain, verifyIdentity } = setup();
        const offering = (): PeerInfo => ({ ...claimingPeer(), providerPricing: { openai: {
          defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'gpt-4o': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } } as PeerInfo['providerPricing'] });
        let penalized = false;
        node._trustSignalsClient = { readWithMisses: async () => penalized && found !== 'a complete read'
          ? { signals: new Map(), unregistered: new Set(), washOnly: new Map([['seller', {}]]) }
          : { signals: new Map([['seller', signals({ agentId: 7, washFlagged: penalized })]]), unregistered: new Set() } };
        node._verificationSignalsClient = { readServiceVerdicts: async () => new Map([[7, penalized
          ? { diff: ['gpt-4o'], same: [], agent: { sameCount: 0, diffCount: 1, pointsMultiplierBps: 9_000 } }
          : { diff: [], same: ['gpt-4o'], agent: { sameCount: 1, diffCount: 0, pointsMultiplierBps: 12_000 } }]]) };
        const queued = offering();
        await readChain(queued);
        expect(queued.onChainReputationScore).toBeGreaterThan(0);

        vi.setSystemTime(NOW);
        penalized = true;
        await readChain(offering());
        await verifyIdentity(queued);
        expect(queued).toMatchObject({ onChainWashFlagged: true, onChainReputationScore: 0, onChainDiffServices: ['gpt-4o'], onChainSameServices: [], onChainVerificationFetchedAt: NOW });
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      { read: 'finds a DIFF verdict', known: true },
      { read: 'finds a DIFF verdict', known: false },
      { read: 'fails', known: true },
    ])('a verdict read of the old agent id that $read after an identity check installed the new one leaves the peer alone (new verdicts known: $known)', async ({ read, known }) => {
      const { node, chain, readChain, startIdentityCheck } = setup();
      const offering = (): PeerInfo => ({ ...claimingPeer(), providerPricing: { openai: {
        defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'gpt-4o': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } } as PeerInfo['providerPricing'] });
      const status = { sameCount: 1, diffCount: 0, pointsMultiplierBps: 12_000 };
      let release!: () => void;
      const paused = new Promise<void>((resolve) => { release = resolve; });
      const reading = vi.fn();
      node._verificationSignalsClient = { readServiceVerdicts: async ([{ agentId }]: Array<{ agentId: number }>) => {
        reading(agentId);
        if (agentId === 8) {
          if (!known) throw new Error('RPC down');
          return new Map([[8, { diff: [], same: ['gpt-4o'], agent: status }]]);
        }
        await paused;
        if (read === 'fails') throw new Error('RPC down');
        return new Map([[7, { diff: ['gpt-4o'], same: [], agent: { sameCount: 0, diffCount: 1, pointsMultiplierBps: 0 } }]]);
      } };
      chain(async () => new Map([['seller', signals({ agentId: 7 })]]));
      const slow = offering();
      const pending = readChain(slow);
      await vi.waitFor(() => expect(reading).toHaveBeenCalledWith(7));

      // Another scan finds the new agent id, and the identity check of the first one takes it over.
      const finishIdentityCheck = await startIdentityCheck(slow);
      node._onChainStatsCache.clear();
      slow.onChainStatsFetchedAt! -= ON_CHAIN_STATS_TTL_MS;
      chain(async () => new Map([['seller', signals({ agentId: 8 })]]));
      await readChain(offering());
      await finishIdentityCheck();
      expect(slow.onChainAgentId).toBe(8);
      const before = structuredClone(slow);
      release();
      await pending;

      expect(slow).toEqual(before);
      expect(slow.onChainDiffServices ?? []).toEqual([]);
      expect(slow.onChainVerificationStatus).toEqual(known ? status : undefined);
      expect(slow.onChainReputationScore).toBeGreaterThan(0);
      // The read still answers for the agent it was made for.
      expect(node._verificationStatusCache.get(7)?.services[0]?.verdict).toBe(read === 'fails' ? undefined : 'diff');
    });

    it.each([
      { seller: 'without an agent id', next: null, diff: [] },
      { seller: 'flagged for wash trading, without an agent id', next: { agentId: 0, washFlagged: true }, diff: [] },
      { seller: 'without an agent id but with a DIFF verdict', next: null, diff: ['model-a'] },
    ])('an identity check that ends late reports no SAME verdict for a seller $seller', async ({ next, diff }) => {
      const { node, chain, readChain, startIdentityCheck } = setup();
      chain(async () => new Map([['seller', signals({ agentId: 7 })]]));
      const slow = claimingPeer();
      await readChain(slow);
      const readAt = Date.now() - ON_CHAIN_STATS_TTL_MS;
      Object.assign(slow, { onChainStatsFetchedAt: readAt, onChainDiffServices: diff, onChainSameServices: ['gpt-4o'], onChainVerificationFetchedAt: readAt,
        onChainVerificationStatus: { sameCount: 5, diffCount: 0, pointsMultiplierBps: 12_000 } });
      node._onChainStatsCache.get(slow.peerId).fetchedAt = readAt;
      const finishIdentityCheck = await startIdentityCheck(slow);

      chain(async () => new Map(next ? [['seller', next]] : []));
      await readChain(claimingPeer());
      await finishIdentityCheck();
      expect(slow.onChainAgentId).toBeUndefined();
      expect(slow.onChainSameServices).toBeUndefined();
      // A DIFF verdict still runs until its read expires, so it keeps the time of that read.
      expect(slow.onChainVerificationFetchedAt).toBe(diff.length > 0 ? readAt : undefined);
      expect(slow.onChainDiffServices ?? []).toEqual(diff);
    });

    it('keeps a proven wash trader at zero when it gives up its agent id', async () => {
      const { node, chain, readChain, verifyIdentity } = setup();
      chain(async () => new Map([['seller', { agentId: 0, washFlagged: true }]]));
      const peer = claimingPeer();
      await readChain(peer);
      await verifyIdentity(peer);
      expect(peer.onChainReputationScore).toBe(0);
      expect(peer.onChainAgentId).toBeUndefined();

      const rediscovered = claimingPeer();
      node._attachCachedExternalVerificationResults([rediscovered]);
      await readChain(rediscovered);
      expect(rediscovered.onChainReputationScore).toBe(0);
    });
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
      claimsKey: (node as any)._externalVerificationClaimsKey(peer),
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
      expect(readServiceVerdicts.mock.calls[1]![0]).toEqual([{ agentId: 7, services: ['a', 'c'] }]);
      expect(first.onChainDiffServices).toEqual(['a']);
      expect(second.onChainDiffServices).toEqual([]);
    });

    it('answers a peer from the last good read after a failed refresh, and says which of its services that read covered', async () => {
      const node = new AntseedNode({ role: 'buyer' });
      (node as any)._trustSignalsClient = trustClient(async (sellers: string[]) => new Map(sellers
        .map((seller) => [seller, signals({ agentId: 7 })])));
      const agent = { sameCount: 1, diffCount: 1, pointsMultiplierBps: 5_000 };
      const readServiceVerdicts = vi.fn(async () => new Map([[7, { diff: ['a'], same: ['b'], agent }]]));
      (node as any)._verificationSignalsClient = { readServiceVerdicts };
      await (node as any)._enrichPeersWithOnChainStats([pricedPeer('a'.repeat(40), ['a', 'b'])]);
      const { fetchedAt } = (node as any)._verificationStatusCache.get(7);

      readServiceVerdicts.mockRejectedValue(new Error('RPC unavailable'));
      const covered = pricedPeer('a'.repeat(40), ['a']);
      const partly = pricedPeer('b'.repeat(40), ['a', 'c']);
      const uncovered = pricedPeer('c'.repeat(40), ['c']);
      await (node as any)._enrichPeersWithOnChainStats([covered, partly, uncovered]);

      expect(readServiceVerdicts).toHaveBeenCalledTimes(2);
      // The multiplier is the agent's own, whatever its sellers list.
      for (const peer of [covered, partly, uncovered]) {
        expect(peer).toMatchObject({ onChainSameServices: [], onChainVerificationFetchedAt: fetchedAt, onChainVerificationStatus: agent });
        expect(peer.trust?.verification?.multiplierBps).toBe(5_000);
      }
      expect([covered, partly, uncovered].map((peer) => peer.onChainDiffServices)).toEqual([['a'], ['a'], []]);
      expect([covered, partly, uncovered].map((peer) => peer.onChainVerificationServices)).toEqual([undefined, ['a'], []]);

      // A read of all its services ends that, and so does having no verdicts at all.
      readServiceVerdicts.mockResolvedValue(new Map([[7, { diff: [], same: ['c'], agent }]]));
      await (node as any)._enrichPeersWithOnChainStats([partly]);
      expect(partly.onChainSameServices).toEqual(['c']);
      expect('onChainVerificationServices' in partly).toBe(false);
      (node as any)._verificationStatusCache.clear();
      readServiceVerdicts.mockRejectedValue(new Error('RPC unavailable'));
      await (node as any)._enrichPeersWithOnChainStats([uncovered]);
      for (const field of ['onChainDiffServices', 'onChainVerificationStatus', 'onChainVerificationFetchedAt', 'onChainVerificationServices'] as const) {
        expect(uncovered[field]).toBeUndefined();
      }
    });

    it('a verdict read that ends after one that started later counts only for the services the later one did not check', async () => {
      vi.useFakeTimers({ now: 1_700_000_000_000 });
      try {
        const node = new AntseedNode({ role: 'buyer' }) as any;
        let finishFirst = (): void => {};
        const readServiceVerdicts = vi.fn()
          .mockImplementationOnce(() => new Promise((resolve) => { finishFirst = () => resolve(new Map([[7, { diff: ['a', 'c'], same: [] }]])); }))
          .mockResolvedValue(new Map([[7, { diff: [], same: ['a'] }]]));
        node._verificationSignalsClient = { readServiceVerdicts };
        const listing = (seed: string, ...services: string[]): PeerInfo => ({ ...pricedPeer(seed.repeat(40), services), onChainAgentId: 7 });
        const [narrow, wide, late, next] = [listing('a', 'a'), listing('b', 'a', 'c'), listing('c', 'a'), listing('d', 'a', 'c')];
        const first = node._enrichPeersWithVerificationStatus([narrow, wide]);
        vi.setSystemTime(1_700_000_001_000);
        await node._enrichPeersWithVerificationStatus([late]);
        finishFirst();
        await first;
        await node._enrichPeersWithVerificationStatus([next]);

        expect(readServiceVerdicts).toHaveBeenCalledTimes(2);
        for (const peer of [narrow, late]) {
          expect(peer).toMatchObject({ onChainDiffServices: [], onChainSameServices: ['a'] });
          expect('onChainAgentVerdicts' in peer).toBe(false);
        }
        for (const peer of [wide, next]) {
          expect(peer).toMatchObject({ onChainDiffServices: ['c'], onChainSameServices: ['a'], onChainVerificationFetchedAt: late.onChainVerificationFetchedAt });
          // Each service keeps the time of its own check.
          expect(Object.fromEntries(peer.onChainAgentVerdicts![0]!.services.map((check) => [check.service, check.fetchedAt])))
            .toEqual({ a: late.onChainVerificationFetchedAt, c: 1_700_000_000_000 });
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('a bonus read before the clock was set back is read again, and does not count when that fails', async () => {
      vi.useFakeTimers({ now: 1_700_000_000_000 });
      try {
        const node = new AntseedNode({ role: 'buyer' }) as any;
        node._trustSignalsClient = trustClient(async (sellers: string[]) => new Map(sellers.map((seller) => [seller, signals({ agentId: 7 })])));
        const readServiceVerdicts = vi.fn(async () => new Map([[7, { diff: [] as string[], same: ['a'], agent: { sameCount: 25, diffCount: 0, pointsMultiplierBps: 15_000 } }]]));
        node._verificationSignalsClient = { readServiceVerdicts };
        const enriched = async () => { const peer = pricedPeer('a'.repeat(40), ['a']); await node._enrichPeersWithOnChainStats([peer]); return peer; };
        expect((await enriched()).trust?.verification?.multiplierBps).toBe(15_000);
        vi.setSystemTime(1_700_000_000_000 - 44 * 60_000);
        readServiceVerdicts.mockResolvedValue(new Map());
        const peer = await enriched();
        expect(readServiceVerdicts).toHaveBeenCalledTimes(2);
        expect(peer.trust?.verification).toBeNull();
        expect(peer.onChainSameServices).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    afterEach(() => { vi.useRealTimers(); });
    const passTime = (ms: number): void => { vi.setSystemTime(Date.now() + ms); };

    /** A node that reads service `a` of agent 7 with `verdicts` as they are at that moment. */
    function verdictNode(verdicts: { diff: string[]; same: string[]; agent: { sameCount: number; diffCount: number; pointsMultiplierBps: number | null } }) {
      vi.useFakeTimers({ now: 1_700_000_000_000 });
      const node = new AntseedNode({ role: 'buyer' }) as any;
      node._trustSignalsClient = trustClient(async (sellers: string[]) => new Map(sellers.map((seller) => [seller, signals({ agentId: 7 })])));
      const readServiceVerdicts = vi.fn(async () => new Map([[7, { ...verdicts, agent: { ...verdicts.agent } }]]));
      node._verificationSignalsClient = { readServiceVerdicts };
      const enriched = async () => { const peer = pricedPeer('a'.repeat(40), ['a']); await node._enrichPeersWithOnChainStats([peer]); return peer; };
      return { readServiceVerdicts, enriched };
    }

    it('does not count a bonus from before a DIFF verdict that was read without the policy rates', async () => {
      const verdicts = { diff: [] as string[], same: ['a'], agent: { sameCount: 25, diffCount: 0, pointsMultiplierBps: 15_000 as number | null } };
      const { enriched } = verdictNode(verdicts);
      expect((await enriched()).trust?.verification?.multiplierBps).toBe(15_000);
      Object.assign(verdicts, { diff: ['a'], same: [], agent: { sameCount: 24, diffCount: 1, pointsMultiplierBps: null } });
      passTime(VERIFICATION_STATUS_TTL_MS);
      for (const peer of [await enriched(), await enriched()]) {
        expect(peer).toMatchObject({ onChainDiffServices: ['a'], onChainVerificationStatus: { sameCount: 24, diffCount: 1, pointsMultiplierBps: 10_000 } });
        expect(peer.trust?.verification).toBeNull();
        expect(peer.onChainReputationScore).toBeGreaterThan(0);
      }
    });

    it('ends an older multiplier on time while the verdicts come from the cache', async () => {
      const verdicts = { diff: [] as string[], same: [] as string[], agent: { sameCount: 0, diffCount: 0, pointsMultiplierBps: 5_000 as number | null } };
      const { readServiceVerdicts, enriched } = verdictNode(verdicts);
      expect((await enriched()).trust?.verification?.multiplierBps).toBe(5_000);
      verdicts.agent.pointsMultiplierBps = null;
      passTime(14.5 * 60_000);
      expect((await enriched()).trust?.verification?.multiplierBps).toBe(5_000);
      passTime(29_999);
      expect((await enriched()).trust?.verification?.multiplierBps).toBe(5_000);
      passTime(1);
      const peer = await enriched();
      expect(readServiceVerdicts).toHaveBeenCalledTimes(2);
      expect(peer.onChainVerificationStatus?.pointsMultiplierBps).toBeNull();
      expect(peer.trust?.verification).toBeNull();
    });

    it('reuses a fresh read and refreshes after the TTL', async () => {
      const readDiffServices = vi.fn(async () => new Map([[7, ['gpt-6.1-sol']]]));
      const node = setup(readDiffServices);
      await (node as any)._enrichPeersWithOnChainStats([pricedPeer('a'.repeat(40), ['gpt-6.1-sol'])]);
      await (node as any)._enrichPeersWithOnChainStats([pricedPeer('a'.repeat(40), ['gpt-6.1-sol'])]);
      expect(readDiffServices).toHaveBeenCalledTimes(1);

      passTime(VERIFICATION_STATUS_TTL_MS + 1);
      await (node as any)._enrichPeersWithOnChainStats([pricedPeer('a'.repeat(40), ['gpt-6.1-sol'])]);
      expect(readDiffServices).toHaveBeenCalledTimes(2);
    });

    it('keeps the last good answer on a failed read, then fails open', async () => {
      const readDiffServices = vi.fn(async () => new Map([[7, ['gpt-6.1-sol']]]));
      const node = setup(readDiffServices);
      await (node as any)._enrichPeersWithOnChainStats([pricedPeer('a'.repeat(40), ['gpt-6.1-sol'])]);

      readDiffServices.mockRejectedValue(new Error('rpc down'));
      passTime(VERIFICATION_STATUS_TTL_MS + 1);
      const stillPenalized = pricedPeer('a'.repeat(40), ['gpt-6.1-sol']);
      await (node as any)._enrichPeersWithOnChainStats([stillPenalized]);
      expect(stillPenalized.onChainDiffServices).toEqual(['gpt-6.1-sol']);

      passTime(VERIFICATION_STATUS_STALE_MAX_MS);
      const failedOpen = pricedPeer('a'.repeat(40), ['gpt-6.1-sol']);
      failedOpen.onChainDiffServices = ['gpt-6.1-sol'];
      await (node as any)._enrichPeersWithOnChainStats([failedOpen]);
      expect(failedOpen.onChainDiffServices).toBeUndefined();
    });
  });
});
