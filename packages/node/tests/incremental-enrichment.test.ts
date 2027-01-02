import { afterEach, describe, expect, it, vi } from 'vitest';
import { AntseedNode, ON_CHAIN_STATS_MISS_TTL_MS, ON_CHAIN_STATS_TTL_MS, VERIFICATION_STATUS_STALE_MAX_MS, VERIFICATION_STATUS_TTL_MS, type PeerInfo } from '../src/node.js';
import { GITHUB_VERIFICATION_PROOF_TYPE } from '../src/discovery/github-verification.js';
import { identityClaimsKey } from '../src/discovery/identity-claims.js';
import * as publicJson from '../src/reputation/public-json.js';
import { Interface } from 'ethers';
import { TrustSignalsClient } from '../src/payments/evm/trust-signals-client.js';
import { fakeMulticallProvider } from './helpers/fake-multicall.js';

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

/**
 * A trust client over a faked Multicall3, for sellers with the agent ids `agentIdOf`. `fails` picks calls that fail in
 * their batch. `onBatch` gets the sellers whose agent id a batch asks for, and fails the whole batch when it throws.
 */
function multicallTrustClient(
  agentIdOf: (seller: string) => bigint,
  { fails = () => false, onBatch }: { fails?: (name: string) => boolean; onBatch?: (sellers: string[]) => void } = {},
): TrustSignalsClient {
  const iface = new Interface(['function getAgentId(address) view returns (uint256)', 'function currentEpoch() view returns (uint256)',
    'function getAgentStats(uint256) view returns (uint64, uint64, uint256, uint64)', 'function sellerPointsByEpoch(uint256, address) view returns (uint256)',
    'function totalPoolPointsByEpoch(uint256) view returns (uint256)']);
  const results: Record<string, bigint[]> = { currentEpoch: [22n], getAgentStats: [20n, 0n, 9n, 1n], sellerPointsByEpoch: [1n], totalPoolPointsByEpoch: [4n] };
  const sellerOf = (args: readonly unknown[]) => String(args[0]).toLowerCase().slice(2);
  const { provider } = fakeMulticallProvider((_, data) => {
    const { name, args } = iface.parseTransaction({ data })!;
    if (fails(name)) throw new Error('HTTP 429');
    return iface.encodeFunctionResult(name, results[name] ?? [agentIdOf(sellerOf(args))]);
  }, { onBatch: (batch) => onBatch?.(batch.map((data) => iface.parseTransaction({ data })!).filter(({ name }) => name === 'getAgentId').map(({ args }) => sellerOf(args))) });
  const contract = '0x' + '44'.repeat(20);
  return new TrustSignalsClient(provider, { sellerRegistry: contract, channels: contract, usageAccounting: contract });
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

  it('shows the previous snapshot after a read that failed as a whole and retries on the next pass', async () => {
    const node = new AntseedNode({ role: 'buyer' }) as any;
    node._trustSignalsClient = trustClient(async (sellers) => new Map(sellers.map((seller) => [seller, signals()])));
    await node._enrichPeersWithOnChainStats([makePeer()]);
    node._onChainStatsCache.get(makePeer().peerId).fetchedAt -= ON_CHAIN_STATS_TTL_MS;
    const failing = vi.fn(async () => { throw new Error('HTTP 429'); });
    node._trustSignalsClient = trustClient(failing);
    for (const reads of [1, 2]) {
      const rediscovered = makePeer();
      await node._enrichPeersWithOnChainStats([rediscovered]);
      expect(rediscovered.onChainAgentId).toBe(123);
      expect(rediscovered.onChainReputationScore).toBeGreaterThan(30);
      expect(failing).toHaveBeenCalledTimes(reads);
    }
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

  it('a read that ends after a later "no agent id" has expired does not count', async () => {
    vi.useFakeTimers({ now: 1_700_000_000_000 });
    try {
      const node = new AntseedNode({ role: 'buyer' }) as any;
      const { read, finish } = heldTrustReads([signals(), null]);
      node._trustSignalsClient = trustClient(read);
      const early = makePeer();
      const first = node._enrichPeersWithOnChainStats([early]);
      await vi.waitFor(() => expect(finish).toHaveLength(1), { interval: 0 });
      const second = node._enrichPeersWithOnChainStats([makePeer()]);
      await vi.waitFor(() => expect(finish).toHaveLength(2), { interval: 0 });
      finish[1]!();
      await second;
      vi.setSystemTime(1_700_000_000_000 + ON_CHAIN_STATS_MISS_TTL_MS);
      finish[0]!();
      await first;
      expect(early.onChainAgentId).toBeUndefined();
      expect(early.onChainReputationScore).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { ends: 'with an answer', fails: false, others: 0 },
    { ends: 'with a failure', fails: true, others: 0 },
    { ends: 'after the full cache dropped the later one', fails: false, others: 4_095 },
  ])('a later "no agent id" clears what an earlier read said, also when it has expired and the slow read ends $ends', async ({ fails, others }) => {
    vi.useFakeTimers({ now: 1_700_000_000_000 });
    try {
      const node = new AntseedNode({ role: 'buyer' }) as any;
      const peers = [makePeer(), makePeer()] as const;
      node._trustSignalsClient = trustClient(async (sellers) => new Map(sellers.map((seller) => [seller, signals()])));
      // One peer already has the earlier read, as after an identity check that took it from the cache.
      await node._enrichPeersWithOnChainStats([peers[0]]);
      expect(peers[0].onChainAgentId).toBe(123);
      vi.setSystemTime(1_700_000_000_000 + ON_CHAIN_STATS_TTL_MS);
      const { read, finish } = heldTrustReads([signals(), null]);
      node._trustSignalsClient = trustClient(async (sellers) => {
        const isFirst = finish.length === 0;
        const answer = await read(sellers);
        if (isFirst && fails) throw new Error('HTTP 429');
        return answer;
      });
      const slow = node._enrichPeersWithOnChainStats([...peers]);
      await vi.waitFor(() => expect(finish).toHaveLength(1), { interval: 0 });
      const later = node._enrichPeersWithOnChainStats([makePeer()]);
      await vi.waitFor(() => expect(finish).toHaveLength(2), { interval: 0 });
      finish[1]!();
      await later;
      vi.setSystemTime(1_700_000_000_000 + ON_CHAIN_STATS_TTL_MS + ON_CHAIN_STATS_MISS_TTL_MS);
      if (others > 0) {
        node._trustSignalsClient = trustClient(async (sellers) => new Map(sellers.map((seller) => [seller, signals()])));
        await node._enrichPeersWithOnChainStats(Array.from({ length: others }, (_, index) => makePeer(index.toString(16).padStart(40, '0'))));
      }
      finish[0]!();
      await slow;
      for (const peer of peers) {
        expect([peer.onChainAgentId, peer.onChainUsageShareBps, peer.onChainReputationScore]).toEqual([undefined, undefined, undefined]);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('an expired "no agent id" still clears what an earlier read said when the next read fails', async () => {
    vi.useFakeTimers({ now: 1_700_000_000_000 });
    try {
      const node = new AntseedNode({ role: 'buyer' }) as any;
      const peer = makePeer();
      node._trustSignalsClient = trustClient(async (sellers) => new Map(sellers.map((seller) => [seller, signals()])));
      await node._enrichPeersWithOnChainStats([peer]);
      vi.setSystemTime(1_700_000_000_000 + ON_CHAIN_STATS_TTL_MS);
      node._trustSignalsClient = trustClient(async () => new Map());
      await node._enrichPeersWithOnChainStats([makePeer()]);
      vi.setSystemTime(1_700_000_000_000 + ON_CHAIN_STATS_TTL_MS + ON_CHAIN_STATS_MISS_TTL_MS);
      node._trustSignalsClient = trustClient(async () => { throw new Error('HTTP 429'); });
      await node._enrichPeersWithOnChainStats([peer]);
      expect([peer.onChainAgentId, peer.onChainReputationScore]).toEqual([undefined, undefined]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { next: 'another agent', agentId: 8 },
    { next: 'no agent id', agentId: undefined },
  ])('drops the verdicts on the agent of a seller once it has $next, also those of a read still under way', async ({ agentId }) => {
    const node = new AntseedNode({ role: 'buyer' }) as any;
    const offering = (): PeerInfo => ({ ...makePeer(), providerPricing: { openai: {
      defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'gpt-4o': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } } as PeerInfo['providerPricing'] });
    const fields = (peer: PeerInfo) => [peer.onChainAgentId, peer.onChainDiffServices, peer.onChainSameServices, peer.onChainVerificationStatus, peer.onChainVerificationFetchedAt];
    const diff = new Map([[7, { diff: ['gpt-4o'], same: [], agent: { sameCount: 0, diffCount: 1, pointsMultiplierBps: 5_000 } }]]);
    const agentIs = (id: number | undefined) => { node._trustSignalsClient = trustClient(async (sellers) => new Map(id ? sellers.map((seller) => [seller, signals({ agentId: id })]) : [])); };
    const expire = (peer: PeerInfo) => { node._onChainStatsCache.clear(); delete peer.onChainStatsFetchedAt; };

    agentIs(7);
    node._verificationSignalsClient = { readServiceVerdicts: vi.fn(async () => diff) };
    const peer = offering();
    await node._enrichPeersWithOnChainStats([peer]);
    expect(peer.onChainDiffServices).toEqual(['gpt-4o']);
    // The verdicts on the next agent cannot be read.
    agentIs(agentId);
    expire(peer);
    node._verificationSignalsClient = { readServiceVerdicts: vi.fn(async () => { throw new Error('HTTP 429'); }) };
    await node._enrichPeersWithOnChainStats([peer]);
    expect(fields(peer)).toEqual([agentId, undefined, undefined, undefined, undefined]);

    agentIs(7);
    node._onChainStatsCache.clear();
    node._verificationStatusCache.clear();
    let answer = (_: unknown): void => {};
    const slowRead = vi.fn(() => new Promise((resolve) => { answer = resolve; }));
    node._verificationSignalsClient = { readServiceVerdicts: slowRead };
    const slow = offering();
    const enriched = node._enrichPeersWithOnChainStats([slow]);
    await vi.waitFor(() => expect(slowRead).toHaveBeenCalled());
    agentIs(agentId);
    expire(slow);
    await node._enrichPeersWithTrustSignals([slow]);
    answer(diff);
    await enriched;
    expect(fields(slow)).toEqual([agentId, undefined, undefined, undefined, undefined]);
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

  it('keeps the last good score when one configured trust call fails, and caches no new stats', async () => {
    const node = new AntseedNode({ role: 'buyer' }) as any;
    let epochFails = false;
    const readSellers: string[] = [];
    node._trustSignalsClient = multicallTrustClient(() => 7n, { fails: (name) => epochFails && name === 'currentEpoch', onBatch: (sellers) => readSellers.push(...sellers) });
    const good = makePeer();
    await node._enrichPeersWithOnChainStats([good]);
    expect(good.onChainReputationScore).toBeGreaterThan(20);

    epochFails = true;
    const cached = node._onChainStatsCache.get(good.peerId);
    cached.fetchedAt -= ON_CHAIN_STATS_TTL_MS;
    // Taken now: the cache may hold the same object afterwards.
    const [expiredAt, cachedSignals] = [cached.fetchedAt, { ...cached.signals }];
    const rediscovered = makePeer();
    await node._enrichPeersWithOnChainStats([rediscovered]);
    expect(rediscovered.onChainReputationScore).toBe(good.onChainReputationScore);
    expect(rediscovered.onChainUsageShareBps).toBe(2_500);
    expect(node._onChainStatsCache.get(good.peerId)).toMatchObject({ signals: cachedSignals, fetchedAt: expiredAt });

    // So the next pass reads the seller again.
    epochFails = false;
    const next = makePeer();
    await node._enrichPeersWithOnChainStats([next]);
    expect(readSellers).toEqual([good.peerId, good.peerId, good.peerId]);
    expect(next.onChainStatsFetchedAt).toBeGreaterThan(expiredAt);
    expect(node._onChainStatsCache.get(good.peerId).fetchedAt).toBe(next.onChainStatsFetchedAt);
  });

  it('applies the verdicts on an agent whose stats call fails, without a score, and reads the stats again on the next pass', async () => {
    const node = new AntseedNode({ role: 'buyer' }) as any;
    let failing = 'getAgentStats';
    const batches: string[][] = [];
    node._trustSignalsClient = multicallTrustClient(() => 7n, { fails: (name) => name === failing, onBatch: (sellers) => { if (sellers.length > 0) batches.push(sellers); } });
    const readServiceVerdicts = vi.fn(async () => new Map([[7, { diff: ['gpt-4o'], same: [], agent: { sameCount: 0, diffCount: 1, pointsMultiplierBps: 5_000 } }]]));
    node._verificationSignalsClient = { readServiceVerdicts };
    node._identityHistoryCollector = githubHistoryCollector();
    const offering = async (): Promise<PeerInfo> => ({ ...makePeer(), providerPricing: { openai: {
      defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'gpt-4o': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } } as PeerInfo['providerPricing'],
      // A verified identity alone must not become the score either.
      verificationResults: { verified: true, checkedAtMs: Date.now(), domains: [], github: [{ username: 'octocat', repository: 'proof', peerId: 'a'.repeat(40), verified: true, checkedAtMs: Date.now() }],
        identityHistory: await node._identityHistoryCollector.collect() } });
    const discovered = vi.fn();
    node.on('peers:discovered', discovered);
    node._started = true;
    node._queuePartialPeerEnrichment([await offering()]);
    await node._partialPeerEnrichmentChain;

    expect(readServiceVerdicts).toHaveBeenCalledWith([{ agentId: 7, services: ['gpt-4o'] }]);
    const [[[cold]]] = discovered.mock.calls as [[[PeerInfo]]];
    expect(cold).toMatchObject({ onChainAgentId: 7, onChainDiffServices: ['gpt-4o'], onChainVerificationStatus: { diffCount: 1 } });
    expect([cold.onChainStatsFetchedAt, cold.onChainReputationScore, cold.trust]).toEqual([undefined, undefined, undefined]);

    // The next pass reads the seller again, and the verdict counts in its score.
    failing = '';
    const next = await offering();
    await node._enrichPeersWithOnChainStats([next]);
    expect(batches).toHaveLength(2);
    expect(next.trust?.verification).toMatchObject({ multiplierBps: 5_000, diffCount: 1 });

    // Another agent id ends what was read for the one before, also when the rest of that read fails.
    failing = 'getAgentStats';
    node._trustSignalsClient = multicallTrustClient(() => 8n, { fails: (name) => name === failing });
    node._onChainStatsCache.get(next.peerId).fetchedAt -= ON_CHAIN_STATS_TTL_MS;
    const moved = await offering();
    await node._enrichPeersWithOnChainStats([moved]);
    expect([moved.onChainAgentId, moved.onChainDiffServices, moved.onChainChannelCount, moved.onChainReputationScore]).toEqual([8, undefined, undefined, undefined]);
  });

  it.each([8, 0])('keeps the agent id %i of a read that otherwise failed when a complete read that started earlier ends last', async (agentId) => {
    const node = new AntseedNode({ role: 'buyer' }) as any;
    let release = (): void => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const readWithMisses = vi.fn()
      .mockImplementationOnce(async ([seller]: string[]) => { await held; return { signals: new Map([[seller, signals()]]), unregistered: new Set() }; })
      .mockImplementationOnce(async ([seller]: string[]) => ({ signals: new Map(), unregistered: new Set(), agentIds: new Map([[seller, agentId]]) }))
      .mockRejectedValue(new Error('RPC unavailable'));
    node._trustSignalsClient = { readWithMisses };
    const enriched = async (): Promise<PeerInfo> => { const peer = makePeer(); await node._enrichPeersWithOnChainStats([peer]); return peer; };
    const slow = enriched();
    const later = await enriched();
    release();
    for (const peer of [later, await slow, await enriched()]) {
      expect(peer.onChainAgentFetchedAt).toEqual(expect.any(Number));
      expect([peer.onChainAgentId, peer.onChainStatsFetchedAt, peer.onChainReputationScore]).toEqual([agentId || undefined, undefined, undefined]);
    }
    expect(readWithMisses).toHaveBeenCalledTimes(3);
  });

  describe('overlapping reads of a seller of which a later one only confirmed the agent id', () => {
    type Answer = { signals?: Record<string, unknown>; unregistered?: boolean; agentId?: number; wash?: boolean };

    /** Starts one read of the same seller per answer, and ends them in the order of `ends`. Later reads fail. */
    async function overlapping(answers: Answer[], ends: number[]) {
      const node = new AntseedNode({ role: 'buyer' }) as any;
      const releases: Array<() => void> = [];
      const readWithMisses = vi.fn(async ([seller]: string[]) => {
        const answer = answers[releases.length];
        if (!answer) throw new Error('RPC unavailable');
        await new Promise<void>((resolve) => { releases.push(resolve); });
        return { signals: new Map(answer.signals ? [[seller, answer.signals]] : []), unregistered: new Set(answer.unregistered ? [seller] : []),
          ...(answer.agentId === undefined ? {} : { agentIds: new Map([[seller, answer.agentId]]) }), ...(answer.wash ? { washOnly: new Map([[seller, { washShareBps: 4_000 }]]) } : {}) };
      });
      node._trustSignalsClient = { readWithMisses };
      const enriched = async (): Promise<PeerInfo> => { const peer = makePeer(); await node._enrichPeersWithOnChainStats([peer]); return peer; };
      const reads = answers.map(() => enriched());
      const peers: PeerInfo[] = [];
      for (const index of ends) { releases[index]!(); peers.push(await reads[index]!); }
      return { node, peers, enriched, readWithMisses };
    }

    it('keeps the stats and score of a complete read that ends last, also for the next pass', async () => {
      const { peers: [idOnly, complete], enriched, readWithMisses } = await overlapping([{ signals: signals() }, { agentId: 123 }], [1, 0]);
      expect([idOnly!.onChainAgentId, idOnly!.onChainReputationScore]).toEqual([123, undefined]);
      for (const peer of [complete!, await enriched()]) {
        expect(peer).toMatchObject({ onChainAgentId: 123, onChainChannelCount: 25, onChainStatsFetchedAt: expect.any(Number) });
        expect(peer.onChainReputationScore).toBeGreaterThan(30);
        // A buyer that already has the later report must not take this one for an older one.
        expect(peer.onChainReadSequence).toBe(idOnly!.onChainReadSequence);
      }
      expect(readWithMisses).toHaveBeenCalledTimes(2);
    });

    it.each([
      { seller: 'a registered seller', clean: { signals: signals() }, agentId: 123, channels: 25 },
      { seller: 'a seller without an agent id', clean: { unregistered: true }, agentId: 0, channels: undefined },
    ])('keeps the later wash verdict on $seller, and the next pass reads again', async ({ clean, agentId, channels }) => {
      const { node, peers: [, complete], enriched, readWithMisses } = await overlapping([clean, { agentId, wash: true }], [1, 0]);
      for (const peer of [complete!, await enriched()]) {
        expect(peer).toMatchObject({ onChainWashFlagged: true, onChainWashShareBps: 4_000, onChainReputationScore: 0, onChainStatsFetchedAt: expect.any(Number) });
        expect([peer.onChainAgentId, peer.onChainChannelCount]).toEqual([agentId || undefined, channels]);
      }
      expect(node._washVerdicts.size).toBe(1);
      expect(readWithMisses).toHaveBeenCalledTimes(3);
    });

    it('does not replace a still later complete read, in the cache or on the seller', async () => {
      const { peers, enriched } = await overlapping([{ signals: signals() }, { agentId: 123 }, { signals: signals({ channelCount: 40 }) }], [1, 2, 0]);
      for (const peer of [...peers.slice(1), await enriched()]) expect([peer.onChainChannelCount, peer.onChainReadSequence]).toEqual([40, 3]);
    });

    it.each([{ ends: [2, 0, 1] }, { ends: [2, 1, 0] }])('gives way to the complete read that started last of two (they end as $ends)', async ({ ends }) => {
      const flagged = signals({ washFlagged: true, washShareBps: 4_000, channelCount: 30 });
      const { peers, enriched } = await overlapping([{ signals: signals() }, { signals: flagged }, { agentId: 123 }], ends);
      for (const peer of [peers.at(-1)!, await enriched()]) expect([peer.onChainChannelCount, peer.onChainWashFlagged, peer.onChainReputationScore]).toEqual([30, true, 0]);
    });

    it.each([
      { verdict: 'a read that otherwise failed', flagged: { wash: true } },
      { verdict: 'a read that also confirmed the agent before', flagged: { wash: true, agentId: 123 } },
      { verdict: 'a complete read of the agent before', flagged: { signals: signals({ washFlagged: true, washShareBps: 4_000 }) } },
    ])('keeps the agent id, and the wash verdict of $verdict that ends last', async ({ flagged }) => {
      // Also for a still earlier clean read that ends after both.
      for (const answers of [[flagged, { agentId: 8 }], [{ signals: signals({ agentId: 8 }) }, flagged, { agentId: 8 }]]) {
        const { node, peers, enriched } = await overlapping(answers, answers.length === 2 ? [1, 0] : [2, 1, 0]);
        for (const peer of [...peers.slice(1), await enriched()]) {
          expect(peer).toMatchObject({ onChainAgentId: 8, onChainWashFlagged: true, onChainWashShareBps: 4_000, onChainReputationScore: 0 });
          expect(peer.onChainReadSequence).toBe(answers.length);
        }
        expect(node._washVerdicts.size).toBe(1);
      }
    });

    it.each([{ ends: [0, 2, 1] }, { ends: [2, 1, 0] }, { ends: [2, 0, 1] }])('keeps the stats of the agent confirmed last when a read of another agent overlaps (they end as $ends)', async ({ ends }) => {
      const { peers, enriched } = await overlapping([{ signals: signals() }, { signals: signals({ agentId: 8, channelCount: 40 }) }, { agentId: 123 }], ends);
      for (const peer of [peers.at(-1)!, await enriched()]) {
        expect([peer.onChainAgentId, peer.onChainChannelCount, peer.onChainReadSequence]).toEqual([123, 25, 3]);
        expect(peer.onChainReputationScore).toBeGreaterThan(30);
      }
    });

    it('keeps the later stats when the first read ends after the confirmation', async () => {
      const { peers, enriched } = await overlapping([{ signals: signals() }, { signals: signals({ channelCount: 40 }) }, { agentId: 123 }], [1, 2, 0]);
      for (const peer of [...peers, await enriched()]) expect(peer.onChainChannelCount).toBe(40);
      expect(peers.at(-1)!.onChainReadSequence).toBe(3);
    });
  });

  it('clears the sybil warning about the agent before when the agent changes, and keeps it for the same agent', async () => {
    for (const agentId of [123, 8]) {
      const node = new AntseedNode({ role: 'buyer' }) as any;
      const peer = { ...makePeer(), onChainAgentId: 123, onChainSybilRisk: 0.8, onChainSybilFlags: ['ghosts'] };
      node._trustSignalsClient = trustClient(async ([seller]) => new Map([[seller!, signals({ agentId })]]));
      await node._enrichPeersWithOnChainStats([peer]);
      expect([peer.onChainAgentId, peer.onChainSybilRisk, peer.onChainSybilFlags]).toEqual(agentId === 123 ? [123, 0.8, ['ghosts']] : [8, undefined, undefined]);
    }
  });

  it('clears the score of a seller that gave up its agent id when the second round trip fails for another seller', async () => {
    const node = new AntseedNode({ role: 'buyer' }) as any;
    const [gone, kept] = ['a'.repeat(40), 'b'.repeat(40)] as const;
    let hasFailed = false;
    const asked: string[][] = [];
    node._trustSignalsClient = multicallTrustClient((seller) => (seller === kept ? 8n : hasFailed ? 0n : 7n), { onBatch: (sellers) => {
      if (sellers.length > 0) asked.push(sellers);
      else if (hasFailed) throw new Error('HTTP 429');
    } });
    const before = [makePeer(gone), makePeer(kept)];
    await node._enrichPeersWithOnChainStats(before);
    for (const peer of before) expect(peer.onChainReputationScore).toBeGreaterThan(0);

    hasFailed = true;
    for (const read of node._onChainStatsCache.values()) read.fetchedAt -= ON_CHAIN_STATS_TTL_MS;
    const after = [makePeer(gone), makePeer(kept)];
    await node._enrichPeersWithOnChainStats(after);
    expect(after.map((peer) => [peer.onChainAgentId, peer.onChainReputationScore])).toEqual([[undefined, undefined], [8, before[1]!.onChainReputationScore]]);
    // Only the seller whose read failed is read again.
    await node._enrichPeersWithOnChainStats([makePeer(gone), makePeer(kept)]);
    expect(asked).toEqual([[gone, kept], [gone, kept], [kept]]);
  });

  describe('a proven wash trader whose other reads fail', () => {
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
    const NOW = 1_700_000_000_000;
    type Read = { signals?: Record<string, unknown>; wash?: { washShareBps?: number }; agentId?: number; until?: Promise<void> };

    /** A node whose next trust reads answer with `reads` in turn; past them, reads fail as a whole. */
    function setup(...reads: Read[]) {
      vi.useFakeTimers({ now: NOW });
      const node = new AntseedNode({ role: 'buyer' }) as any;
      const readWithMisses = vi.fn(async ([seller]: string[]) => {
        const read = reads.shift();
        if (!read) throw new Error('RPC unavailable');
        await read.until;
        return { signals: new Map(read.signals ? [[seller, read.signals]] : []), unregistered: new Set(), ...(read.wash ? { washOnly: new Map([[seller, read.wash]]) } : {}),
          ...(read.agentId === undefined ? {} : { agentIds: new Map([[seller, read.agentId]]) }) };
      });
      node._trustSignalsClient = { readWithMisses };
      const enriched = async (peer = makePeer()): Promise<PeerInfo> => { await node._enrichPeersWithOnChainStats([peer]); return peer; };
      return { node, readWithMisses, enriched };
    }

    it('scores a seller 0 at once, and still reads the rest on the next pass', async () => {
      for (const known of [true, false]) {
        const { node, readWithMisses, enriched } = setup(...(known ? [{ signals: signals() }] : []), { wash: { washShareBps: 4_000 } }, { signals: signals() });
        if (known) expect((await enriched()).onChainReputationScore).toBeGreaterThan(30);
        const cached = node._onChainStatsCache.get('a'.repeat(40));
        vi.setSystemTime(NOW + ON_CHAIN_STATS_TTL_MS);
        const before = readWithMisses.mock.calls.length;
        const flagged = await enriched();
        expect(flagged).toMatchObject({ onChainWashFlagged: true, onChainWashShareBps: 4_000, onChainReputationScore: 0, onChainWashFetchedAt: NOW + ON_CHAIN_STATS_TTL_MS });
        // The rest is still of the read before, or unread, and is read again at once.
        expect(flagged.onChainStatsFetchedAt).toBe(known ? NOW : undefined);
        expect(flagged.onChainChannelCount).toBe(known ? 25 : undefined);
        expect(node._onChainStatsCache.get('a'.repeat(40))).toBe(cached);
        vi.setSystemTime(NOW + ON_CHAIN_STATS_TTL_MS + 1_000);
        const cleared = await enriched(flagged);
        expect(readWithMisses).toHaveBeenCalledTimes(before + 2);
        // A later complete read without the verdict ends it.
        expect(cleared).toMatchObject({ onChainWashFlagged: false, onChainWashShareBps: 0 });
        expect(cleared.onChainReputationScore).toBeGreaterThan(30);
        expect(cleared.onChainWashFetchedAt).toBeUndefined();
        vi.useRealTimers();
      }
    });

    it('does not count once a complete read that started later has answered', async () => {
      let release = (): void => {};
      const until = new Promise<void>((resolve) => { release = resolve; });
      const { readWithMisses, enriched } = setup({ wash: {}, until }, { signals: signals() });
      const slow = enriched();
      await vi.waitFor(() => expect(readWithMisses).toHaveBeenCalledTimes(1));
      vi.setSystemTime(NOW + 1_000);
      const later = await enriched();
      release();
      for (const peer of [await slow, later]) {
        expect(peer).toMatchObject({ onChainWashFlagged: false, onChainStatsFetchedAt: NOW + 1_000 });
        expect(peer.onChainReputationScore).toBeGreaterThan(30);
      }
    });

    it.each([0, 20])('stays when a complete read that started %i ms earlier ends after it, and the rest is read again', async (gapMs) => {
      let release = (): void => {};
      const until = new Promise<void>((resolve) => { release = resolve; });
      const { readWithMisses, enriched } = setup({ signals: signals(), until }, { wash: { washShareBps: 4_000 } });
      const slow = enriched();
      await vi.waitFor(() => expect(readWithMisses).toHaveBeenCalledTimes(1));
      vi.setSystemTime(NOW + gapMs);
      const flagged = await enriched();
      release();
      vi.setSystemTime(NOW + 1_000);
      for (const peer of [flagged, await slow, await enriched()]) {
        expect(peer).toMatchObject({ onChainWashFlagged: true, onChainWashShareBps: 4_000, onChainReputationScore: 0, onChainWashFetchedAt: NOW + gapMs });
      }
      expect(readWithMisses).toHaveBeenCalledTimes(3);
    });

    it.each([
      { clean: 'started together with the verdict and ended after it', isOverlapping: true },
      { clean: 'was read before the verdict', isOverlapping: false },
    ])('does not give way to a clean score which $clean when the full cache drops it', async ({ isOverlapping }) => {
      vi.useFakeTimers({ now: NOW });
      const node = new AntseedNode({ role: 'buyer' }) as any;
      const seller = makePeer().peerId;
      let release = (): void => {};
      let until = isOverlapping ? new Promise<void>((resolve) => { release = resolve; }) : undefined;
      let answer: 'clean' | 'wash' | 'down' = 'clean';
      node._sellerAddressResolver = { resolveSellerAddress: async (peerId: string) => peerId };
      node._trustSignalsClient = { readWithMisses: vi.fn(async (sellers: string[]) => {
        const mine = answer;
        const held = until;
        until = undefined;
        await held;
        if (mine === 'down') throw new Error('RPC unavailable');
        return { signals: new Map(mine === 'clean' ? sellers.map((address) => [address, signals()]) : []), unregistered: new Set(),
          ...(mine === 'wash' ? { washOnly: new Map(sellers.map((address) => [address, {}])) } : {}) };
      }) };
      const enriched = async (peer = makePeer()): Promise<PeerInfo> => { await node._enrichPeersWithOnChainStats([peer]); return peer; };
      const clean = enriched();
      await vi.waitFor(() => expect(node._trustSignalsClient.readWithMisses).toHaveBeenCalledTimes(1), { interval: 0 });
      if (!isOverlapping) {
        await clean;
        vi.setSystemTime(NOW + ON_CHAIN_STATS_TTL_MS);
      }
      answer = 'wash';
      expect((await enriched()).onChainReputationScore).toBe(0);
      release();
      if (isOverlapping) expect((await clean).onChainReputationScore).toBe(0);
      await node._enrichPeersWithOnChainStats(Array.from({ length: 4_095 }, (_, index) => makePeer(index.toString(16).padStart(40, '0'))));
      expect(node._washVerdicts.size).toBe(4_096);
      answer = 'down';
      for (const _ of [1, 2]) expect((await enriched()).onChainReputationScore ?? 0).toBe(0);
      expect(node._washVerdicts.has(seller)).toBe(false);
      expect(node._washVerdicts.size).toBeLessThan(4_096);
    });

    it.each([8, 0])('stays when a read that otherwise failed confirms the agent id %i, until a complete read', async (agentId) => {
      for (const flagged of [{ signals: signals({ washFlagged: true, washShareBps: 4_000 }) }, { wash: { washShareBps: 4_000 }, agentId: 123 }]) {
        const { enriched } = setup(flagged, { agentId }, {}, { signals: signals({ agentId: 8 }) });
        expect(await enriched()).toMatchObject({ onChainAgentId: 123, onChainReputationScore: 0 });
        for (const _ of ['confirmed', 'failed as a whole']) {
          vi.setSystemTime(Date.now() + ON_CHAIN_STATS_TTL_MS);
          const moved = await enriched();
          expect(moved).toMatchObject({ onChainWashFlagged: true, onChainWashShareBps: 4_000, onChainReputationScore: 0 });
          expect([moved.onChainAgentId, moved.onChainChannelCount]).toEqual([agentId || undefined, undefined]);
        }
        const complete = await enriched();
        expect(complete).toMatchObject({ onChainAgentId: 8, onChainWashFlagged: false });
        expect(complete.onChainReputationScore).toBeGreaterThan(30);
        vi.useRealTimers();
      }
    });

    it('does not outlast a stop of the node, also when its read was still under way', async () => {
      for (const isUnderWay of [false, true]) {
        let release = (): void => {};
        const until = isUnderWay ? new Promise<void>((resolve) => { release = resolve; }) : undefined;
        const { node, readWithMisses, enriched } = setup({ wash: {}, until });
        const client = node._trustSignalsClient;
        node._started = true;
        const before = enriched();
        await vi.waitFor(() => expect(readWithMisses).toHaveBeenCalledTimes(1));
        if (!isUnderWay) expect((await before).onChainReputationScore).toBe(0);
        await node.stop();
        release();
        await before;
        // Started again, with a chain that does not answer.
        node._trustSignalsClient = client;
        const after = await enriched();
        expect([after.onChainWashFlagged, after.onChainReputationScore]).toEqual([undefined, undefined]);
        expect([node._washVerdicts.size, node._openChainReads.size]).toEqual([0, 0]);
        vi.useRealTimers();
      }
    });

    it('has no share when that was not read, instead of the one of the clean read before', async () => {
      const { enriched } = setup({ signals: signals({ washShareBps: 0 }) }, { wash: {} });
      expect((await enriched()).onChainWashShareBps).toBe(0);
      vi.setSystemTime(NOW + ON_CHAIN_STATS_TTL_MS);
      const flagged = await enriched();
      expect(flagged.onChainWashFlagged).toBe(true);
      expect(flagged.onChainWashShareBps).toBeUndefined();
    });

    it('stays while the next reads fail, also when the identity of the seller is checked', async () => {
      const { node, readWithMisses, enriched } = setup({ signals: signals() }, { wash: {} });
      expect((await enriched()).onChainReputationScore).toBeGreaterThan(30);
      vi.setSystemTime(NOW + ON_CHAIN_STATS_TTL_MS);
      expect(await enriched()).toMatchObject({ onChainWashFlagged: true, onChainReputationScore: 0 });
      const claiming = makePeer();
      claiming.metadata = { peerId: claiming.peerId, verifications: { github: [{ username: 'octocat', repository: 'proof' }] } } as unknown as PeerInfo['metadata'];
      node._identityHistoryCollector = { collect: vi.fn(async () => ({ version: 1, identities: [] })) };
      vi.spyOn(publicJson, 'fetchPublicProof').mockResolvedValue(new Response(JSON.stringify({ type: GITHUB_VERIFICATION_PROOF_TYPE, peerId: claiming.peerId, username: 'octocat' }), { status: 200 }));
      // The check alone finds the verdict, and so does the next failed read.
      expect(await node._verifyExternalClaimsForPeer(claiming)).toMatchObject({ onChainWashFlagged: true, onChainReputationScore: 0 });
      expect(await enriched()).toMatchObject({ onChainWashFlagged: true, onChainReputationScore: 0 });
      expect(readWithMisses).toHaveBeenCalledTimes(3);
      // It was read for another address than the one this seller contract is paid at.
      expect((await enriched({ ...makePeer(), metadata: { sellerContract: 'c'.repeat(40) } as PeerInfo['metadata'] })).onChainWashFlagged).toBeUndefined();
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
      expect(peer.onChainStatsFetchedAt).toBeGreaterThan(0);
      expect(peer.onChainReputationScore).toBeUndefined();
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
      claimsKey: identityClaimsKey(peer),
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

    it('keeps the verdicts of the read that started last when an earlier one ends after it', async () => {
      vi.useFakeTimers({ now: 1_700_000_000_000, toFake: ['Date'] });
      try {
        const answers: Array<(diff: string[]) => void> = [];
        const node = setup(vi.fn(() => new Promise<Map<number, string[]>>((resolve) => { answers.push((diff) => resolve(new Map([[7, diff]]))); })));
        const enrich = async (services: string[], reads: number) => {
          const peer = pricedPeer('a'.repeat(40), services);
          const enriched = (node as any)._enrichPeersWithOnChainStats([peer]) as Promise<void>;
          await vi.waitFor(() => expect(answers).toHaveLength(reads), { interval: 0 });
          return { peer, enriched };
        };
        const slow = await enrich(['a', 'b', 'c'], 1);
        vi.setSystemTime(1_700_000_001_000);
        const later = await enrich(['a', 'b'], 2);
        vi.setSystemTime(1_700_000_002_000);
        answers[1]!(['a']);
        await later.enriched;
        answers[0]!(['b', 'c']);
        await slow.enriched;
        const next = await enrich(['a', 'b', 'c'], 2);
        await next.enriched;

        expect(later.peer.onChainDiffServices).toEqual(['a']);
        // Only the earlier read asked for `c`.
        for (const { peer } of [slow, next]) expect(peer.onChainDiffServices).toEqual(['a', 'c']);
        // Dated by the start of the read.
        for (const { peer } of [later, slow, next]) expect(peer.onChainVerificationFetchedAt).toBe(1_700_000_001_000);
      } finally {
        vi.useRealTimers();
      }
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
});
