import { afterEach, describe, it, expect, vi } from 'vitest';
import { Wallet } from 'ethers';
import { DEFAULT_LOOKUP_CONFIG, PeerLookup, type LookupConfig } from '../src/discovery/peer-lookup.js';
import { HttpMetadataResolver } from '../src/discovery/http-metadata-resolver.js';
import { encodeMetadataForSigning } from '../src/discovery/metadata-codec.js';
import { signData } from '../src/p2p/identity.js';
import {
  ANTSEED_WILDCARD_TOPIC,
  SUBNET_COUNT,
  peerTopic,
  subnetOf,
  subnetTopic,
  topicToInfoHash,
} from '../src/discovery/dht-node.js';
import type { DHTNode } from '../src/discovery/dht-node.js';
import type { MetadataResolver, PeerEndpoint } from '../src/discovery/metadata-resolver.js';
import { METADATA_VERSION, MIN_SUPPORTED_METADATA_VERSION, type PeerMetadata, type ProviderAnnouncement } from '../src/discovery/peer-metadata.js';
import { AntseedNode } from '../src/node.js';

// These tests answer the metadata request through the global fetch; metadata-request.test.ts makes real ones.
vi.mock('../src/discovery/unpooled-http.js', () => ({
  fetchUnpooled: (url: string, init: RequestInit) => fetch(url, init),
}));

function buildMetadata(overrides?: Partial<PeerMetadata>): PeerMetadata {
  return {
    peerId: 'a'.repeat(40) as any,
    version: METADATA_VERSION,
    providers: [
      {
        provider: 'anthropic',
        services: ['claude-3-opus'],
        defaultPricing: {
          inputUsdPerMillion: 15,
          outputUsdPerMillion: 75,
        },
        maxConcurrency: 10,
        currentLoad: 1,
      },
    ],
    region: 'test',
    timestamp: Date.now(),
    signature: 'b'.repeat(130),
    ...overrides,
  };
}

describe('PeerLookup', () => {
  describe.each([MIN_SUPPORTED_METADATA_VERSION, METADATA_VERSION])('a signed v%i listing with names buyers cannot match', (version) => {
    const price = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
    const offer = (provider: string, services: string[], extra: Partial<ProviderAnnouncement> = {}): ProviderAnnouncement =>
      ({ provider, services, defaultPricing: price, maxConcurrency: 1, currentLoad: 0, ...extra });
    /** The peer a buyer routes to after it looked the seller up and checked its signature. */
    const discovered = async (providers: ProviderAnnouncement[], tamper: Partial<PeerMetadata> = {}) => {
      const wallet = Wallet.createRandom();
      const unsigned = buildMetadata({ version, peerId: wallet.address.slice(2).toLowerCase() as any, providers, signature: '' });
      const signature = Buffer.from(signData(wallet, encodeMetadataForSigning(unsigned))).toString('hex');
      const lookup = new PeerLookup({
        ...DEFAULT_LOOKUP_CONFIG,
        dht: { lookup: async () => [{ host: '192.0.2.1', port: 6882 }] } as unknown as DHTNode,
        metadataResolver: { resolve: async () => ({ ...unsigned, signature, ...tamper }) },
      });
      const [result] = await lookup.findByPeerId(unsigned.peerId);
      return result ? new AntseedNode({ role: 'buyer' })['_lookupResultToPeerInfo'](result) : null;
    };

    it('keeps the other providers and leaves out the one named with a comma', async () => {
      const peer = await discovered([offer('open,ai', ['model-a']), offer('anthropic', ['model-b'])]);
      expect(peer?.providers).toEqual(['anthropic']);
      expect(Object.keys(peer!.providerPricing!)).toEqual(['anthropic']);
      expect(peer!.metadata!.providers.map((p) => p.provider)).toEqual(['anthropic']);
      expect(peer!.defaultInputUsdPerMillion).toBe(1);
    });

    it('leaves out every spelling of a provider name that has several, and keeps one that only a padded name resembles', async () => {
      const peer = await discovered([offer('openai', ['model-a']), offer('OpenAI', ['model-a']), offer('anthropic', ['model-b']), offer(' anthropic ', ['model-b']), offer('Venice', ['model-c']), offer('Venice', ['model-d'])]);
      expect(peer?.providers).toEqual(['anthropic', 'Venice', 'Venice']);
    });

    it('leaves out one service and what describes it, and a provider left with no service', async () => {
      const described = { servicePricing: { 'model-a': price, 'model-b ': price }, serviceApiProtocols: { 'model-a': ['openai-chat-completions' as const], 'model-b ': ['openai-chat-completions' as const] } };
      const peer = await discovered([
        offer('openai', ['model-a', 'model-b '], described),
        // An empty service list would read as "any service".
        offer('anthropic', ['model-c ']),
        offer('venice', [], { serviceApiProtocols: described.serviceApiProtocols }),
      ]);
      expect(peer?.providers).toEqual(['openai', 'venice']);
      const [openai, venice] = peer!.metadata!.providers;
      expect(openai!.services).toEqual(['model-a']);
      expect([openai!.servicePricing, openai!.serviceApiProtocols, venice!.serviceApiProtocols].map((map) => Object.keys(map!))).toEqual([['model-a'], ['model-a'], ['model-a']]);
      expect(Object.keys(peer!.providerPricing!['openai']!.services!)).toEqual(['model-a']);
    });

    it('is still dropped when its signature does not cover what it lists', async () => {
      expect(await discovered([offer('open,ai', ['model-a']), offer('anthropic', ['model-b'])], { providers: [offer('anthropic', ['model-b'])] })).toBeNull();
    });
  });

  it('findAll fans out across every subnet (and the wildcard) and unions the results', async () => {
    // Build a synthetic network where each subnet topic returns one unique
    // endpoint, plus the wildcard topic returns one legacy endpoint that
    // wasn't sharded yet. We verify the union and fan-out shape.
    const subnetEndpoints: Record<string, PeerEndpoint> = {};
    for (let i = 0; i < SUBNET_COUNT; i++) {
      subnetEndpoints[topicToInfoHash(subnetTopic(i)).toString('hex')] = {
        host: `10.0.${i}.1`,
        port: 6882,
      };
    }
    const wildcardEndpoint: PeerEndpoint = { host: '10.99.99.1', port: 6882 };
    const wildcardHashHex = topicToInfoHash(ANTSEED_WILDCARD_TOPIC).toString('hex');

    const lookupMany = vi.fn(async (hashes: Buffer[]) => {
      const merged: PeerEndpoint[] = [];
      for (const hash of hashes) {
        const hex = hash.toString('hex');
        if (hex === wildcardHashHex) merged.push(wildcardEndpoint);
        const ep = subnetEndpoints[hex];
        if (ep) merged.push(ep);
      }
      return merged;
    });
    const lookup = vi.fn(async (hash: Buffer) => lookupMany([hash]));
    const dht = { lookup, lookupMany } as unknown as DHTNode;

    const resolve = vi.fn(async () => buildMetadata());
    const metadataResolver: MetadataResolver = { resolve };
    const peerLookup = new PeerLookup({
      dht,
      metadataResolver,
      requireValidSignature: false,
      allowStaleMetadata: true,
      maxAnnouncementAgeMs: 60_000,
      maxResults: 1000,
    });

    const results = await peerLookup.findAll();
    expect(lookup).toHaveBeenCalledTimes(SUBNET_COUNT + 1);
    expect(results).toHaveLength(SUBNET_COUNT + 1);
    const hosts = results.map((r) => r.host).sort();
    const expectedHosts = [
      ...Array.from({ length: SUBNET_COUNT }, (_, i) => `10.0.${i}.1`),
      wildcardEndpoint.host,
    ].sort();
    expect(hosts).toEqual(expectedHosts);
  });

  it('findAll queries the wildcard first, then subnet topics in order', async () => {
    // The wildcard runs alone first to warm the local DHT routing table
    // with nodes that already know about Antseed traffic; subsequent
    // per-subnet lookups converge much faster against that hot cache.
    // If this ordering regresses, sequential subnet lookups go back to
    // converging slowly on a cold routing table.
    const lookup = vi.fn(async (_hash: Buffer): Promise<PeerEndpoint[]> => []);
    const dht = { lookup } as unknown as DHTNode;
    const peerLookup = new PeerLookup({
      dht,
      metadataResolver: { resolve: vi.fn() },
      requireValidSignature: false,
      allowStaleMetadata: true,
      maxAnnouncementAgeMs: 60_000,
      maxResults: 1000,
      maxFindAllDhtDurationMs: Number.POSITIVE_INFINITY,
    });
    await peerLookup.findAll();

    expect(lookup).toHaveBeenCalledTimes(SUBNET_COUNT + 1);
    const calls = lookup.mock.calls.map(([h]) => (h as Buffer).toString('hex'));
    expect(calls[0]).toBe(topicToInfoHash(ANTSEED_WILDCARD_TOPIC).toString('hex'));
    for (let i = 0; i < SUBNET_COUNT; i++) {
      expect(calls[i + 1]).toBe(topicToInfoHash(subnetTopic(i)).toString('hex'));
    }
  });

  it('findAll honors the foreground DHT budget and resumes from the next subnet', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    const capturedHashes: Buffer[] = [];
    const lookup = vi.fn(async (hash: Buffer) => {
      capturedHashes.push(hash);
      vi.setSystemTime(Date.now() + 10_000);
      return [] as PeerEndpoint[];
    });
    const dht = { lookup } as unknown as DHTNode;
    const peerLookup = new PeerLookup({
      dht,
      metadataResolver: { resolve: vi.fn() },
      requireValidSignature: false,
      allowStaleMetadata: true,
      maxAnnouncementAgeMs: 60_000,
      maxResults: 1000,
      maxFindAllDhtDurationMs: 20_000,
    });

    await peerLookup.findAll();
    await peerLookup.findAll();

    const calls = capturedHashes.map((h) => h.toString('hex'));
    expect(calls).toEqual([
      topicToInfoHash(ANTSEED_WILDCARD_TOPIC).toString('hex'),
      topicToInfoHash(subnetTopic(0)).toString('hex'),
      topicToInfoHash(subnetTopic(1)).toString('hex'),
      topicToInfoHash(ANTSEED_WILDCARD_TOPIC).toString('hex'),
      topicToInfoHash(subnetTopic(2)).toString('hex'),
      topicToInfoHash(subnetTopic(3)).toString('hex'),
    ]);
  });

  it('findAllExhaustive emits metadata partials for non-empty batches', async () => {
    const wildcardPeer: PeerEndpoint = { host: '10.99.99.1', port: 6882 };
    const subnetPeer: PeerEndpoint = { host: '10.0.7.1', port: 6882 };
    const wildcardHashHex = topicToInfoHash(ANTSEED_WILDCARD_TOPIC).toString('hex');
    const subnet7HashHex = topicToInfoHash(subnetTopic(7)).toString('hex');
    const lookup = vi.fn(async (hash: Buffer) => {
      const hex = hash.toString('hex');
      if (hex === wildcardHashHex) return [wildcardPeer];
      if (hex === subnet7HashHex) return [subnetPeer];
      return [] as PeerEndpoint[];
    });
    const dht = { lookup } as unknown as DHTNode;
    const resolve = vi.fn(async (peer: PeerEndpoint) => buildMetadata({
      peerId: peer.host === wildcardPeer.host ? 'a'.repeat(40) as any : 'b'.repeat(40) as any,
    }));
    const peerLookup = new PeerLookup({
      dht,
      metadataResolver: { resolve },
      requireValidSignature: false,
      allowStaleMetadata: true,
      maxAnnouncementAgeMs: 60_000,
      maxResults: 1000,
    });

    const partials: Array<{ count: number; phase: string; subnet?: number }> = [];
    const results = await peerLookup.findAllExhaustive((batch, context) => {
      partials.push({ count: batch.length, phase: context.phase, subnet: context.subnet });
    });

    expect(partials).toEqual([
      { count: 1, phase: 'wildcard' },
      { count: 1, phase: 'subnet', subnet: 7 },
    ]);
    expect(results).toHaveLength(2);
  });

  it('findAllExhaustive fetches an endpoint once when the wildcard and its subnet both return it', async () => {
    const peer: PeerEndpoint = { host: '10.0.3.1', port: 6882 };
    const wildcardHashHex = topicToInfoHash(ANTSEED_WILDCARD_TOPIC).toString('hex');
    const subnet3HashHex = topicToInfoHash(subnetTopic(3)).toString('hex');
    const lookup = vi.fn(async (hash: Buffer) => {
      const hex = hash.toString('hex');
      return hex === wildcardHashHex || hex === subnet3HashHex ? [peer] : [] as PeerEndpoint[];
    });
    const resolve = vi.fn(async () => buildMetadata());
    const peerLookup = new PeerLookup({
      dht: { lookup } as unknown as DHTNode,
      metadataResolver: { resolve },
      requireValidSignature: false,
      allowStaleMetadata: true,
      maxAnnouncementAgeMs: 60_000,
      maxResults: 1000,
    });

    const results = await peerLookup.findAllExhaustive(() => undefined);

    expect(resolve).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(1);
  });

  it('findAllExhaustive looks up every subnet without waiting for slow metadata fetches', async () => {
    const peer: PeerEndpoint = { host: '10.99.99.1', port: 6882 };
    const wildcardHashHex = topicToInfoHash(ANTSEED_WILDCARD_TOPIC).toString('hex');
    const lookup = vi.fn(async (hash: Buffer) => (hash.toString('hex') === wildcardHashHex ? [peer] : [] as PeerEndpoint[]));
    let releaseMetadata!: () => void;
    const metadataGate = new Promise<void>((resolveGate) => { releaseMetadata = resolveGate; });
    const resolve = vi.fn(async () => {
      await metadataGate;
      return buildMetadata();
    });
    const peerLookup = new PeerLookup({
      dht: { lookup } as unknown as DHTNode,
      metadataResolver: { resolve },
      requireValidSignature: false,
      allowStaleMetadata: true,
      maxAnnouncementAgeMs: 60_000,
      maxResults: 1000,
    });
    const partials: string[] = [];

    const sweep = peerLookup.findAllExhaustive((batch, context) => {
      partials.push(`${context.phase}:${batch.length}`);
    });
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(SUBNET_COUNT + 1));
    expect(partials).toEqual([]);
    releaseMetadata();

    expect(await sweep).toHaveLength(1);
    expect(partials).toEqual(['wildcard:1']);
  });

  it('findAllExhaustive queries the exact set of subnet + wildcard topics announcer-side advertises', async () => {
    // Symmetry guard: the announcer chooses `subnetTopic(subnetOf(peerId))`
    // and the wildcard; the buyer must query every subnet topic plus the
    // wildcard, with no extras and no missing entries. If a future change
    // diverges the two sides (e.g. announcer adopts a new SUBNET_COUNT but
    // lookup is left behind), this test fails immediately.
    const capturedHashes: Buffer[] = [];
    const lookup = vi.fn(async (hash: Buffer) => {
      capturedHashes.push(hash);
      return [] as PeerEndpoint[];
    });
    const dht = { lookup } as unknown as DHTNode;

    const peerLookup = new PeerLookup({
      dht,
      metadataResolver: { resolve: vi.fn() },
      requireValidSignature: false,
      allowStaleMetadata: true,
      maxAnnouncementAgeMs: 60_000,
      maxResults: 1000,
    });
    await peerLookup.findAllExhaustive();

    const expectedHashes = new Set<string>([
      topicToInfoHash(ANTSEED_WILDCARD_TOPIC).toString('hex'),
      ...Array.from({ length: SUBNET_COUNT }, (_, i) =>
        topicToInfoHash(subnetTopic(i)).toString('hex'),
      ),
    ]);
    const queriedHashes = new Set(capturedHashes.map((h) => h.toString('hex')));
    expect(queriedHashes).toEqual(expectedHashes);
    expect(capturedHashes).toHaveLength(SUBNET_COUNT + 1);
  });

  it('findAllExhaustive covers every subnetOf(peerId) the announcer might pick, across the full byte space', async () => {
    // Property-style: for any peerId, the subnet the announcer would publish
    // under (subnetTopic(subnetOf(peerId))) must be in the set of topics
    // exhaustive discovery asks the DHT about. Combined with the symmetry test
    // above, this pins down the contract: announcer + lookup agree for every
    // possible peerId.
    const capturedHashes: Buffer[] = [];
    const lookup = vi.fn(async (hash: Buffer) => {
      capturedHashes.push(hash);
      return [] as PeerEndpoint[];
    });
    const dht = { lookup } as unknown as DHTNode;
    const peerLookup = new PeerLookup({
      dht,
      metadataResolver: { resolve: vi.fn() },
      requireValidSignature: false,
      allowStaleMetadata: true,
      maxAnnouncementAgeMs: 60_000,
      maxResults: 1000,
    });
    await peerLookup.findAllExhaustive();

    const queriedHashes = new Set(capturedHashes.map((h) => h.toString('hex')));
    for (let byte = 0; byte < 256; byte++) {
      const peerId = byte.toString(16).padStart(2, '0') + 'a'.repeat(38);
      const announcedHashHex = topicToInfoHash(subnetTopic(subnetOf(peerId))).toString('hex');
      expect(queriedHashes.has(announcedHashHex)).toBe(true);
    }
  });

  it('findAll deduplicates a peer that appears on multiple topics (subnet + wildcard)', async () => {
    // Sellers running this build announce on both a subnet AND the wildcard
    // during the transition. The sequential `lookup` returns the same
    // endpoint from each topic, and the resolver must collapse it via the
    // host:port dedup before issuing metadata fetches.
    const shared: PeerEndpoint = { host: '10.0.7.1', port: 6882 };
    const lookup = vi.fn(async () => [shared]);
    const dht = { lookup } as unknown as DHTNode;

    const resolve = vi.fn(async () => buildMetadata());
    const metadataResolver: MetadataResolver = { resolve };
    const peerLookup = new PeerLookup({
      dht,
      metadataResolver,
      requireValidSignature: false,
      allowStaleMetadata: true,
      maxAnnouncementAgeMs: 60_000,
      maxResults: 1000,
    });

    const results = await peerLookup.findAll();
    expect(lookup).toHaveBeenCalledTimes(SUBNET_COUNT + 1);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(1);
    expect(results[0]?.host).toBe(shared.host);
  });

  it('findByPeerId looks up the per-peer topic and filters out spoofed metadata', async () => {
    const targetId = 'a'.repeat(40);
    const otherId = 'b'.repeat(40);

    const honest: PeerEndpoint = { host: '34.10.10.10', port: 6882 };
    const liar: PeerEndpoint = { host: '5.5.5.5', port: 6882 };
    const expectedHashHex = topicToInfoHash(peerTopic(targetId)).toString('hex');

    const lookup = vi.fn(async (hash: Buffer) => {
      if (hash.toString('hex') === expectedHashHex) return [honest, liar];
      return [];
    });
    const dht = { lookup } as unknown as DHTNode;

    const resolve = vi.fn(async (peer: PeerEndpoint) => {
      // Honest peer serves metadata that matches the requested id; the
      // liar announces under the same per-peer topic but serves a
      // different identity — PeerLookup must drop it.
      if (peer.host === honest.host) return buildMetadata({ peerId: targetId as any });
      if (peer.host === liar.host) return buildMetadata({ peerId: otherId as any });
      return null;
    });
    const metadataResolver: MetadataResolver = { resolve };
    const config: LookupConfig = {
      dht,
      metadataResolver,
      requireValidSignature: false,
      allowStaleMetadata: true,
      maxAnnouncementAgeMs: 60_000,
      maxResults: 50,
    };
    const peerLookup = new PeerLookup(config);

    const results = await peerLookup.findByPeerId(targetId);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(1);
    expect(results[0]?.host).toBe(honest.host);
    expect(results[0]?.metadata.peerId).toBe(targetId);
  });

  it('findByPeerId applies maxResults after filtering matching metadata', async () => {
    const targetId = 'a'.repeat(40);
    const otherId = 'b'.repeat(40);

    const liar: PeerEndpoint = { host: '5.5.5.5', port: 6882 };
    const honest: PeerEndpoint = { host: '34.10.10.10', port: 6882 };
    const lookup = vi.fn(async () => [liar, honest]);
    const dht = { lookup } as unknown as DHTNode;

    const resolve = vi.fn(async (peer: PeerEndpoint) => {
      if (peer.host === liar.host) return buildMetadata({ peerId: otherId as any });
      if (peer.host === honest.host) return buildMetadata({ peerId: targetId as any });
      return null;
    });
    const metadataResolver: MetadataResolver = { resolve };
    const peerLookup = new PeerLookup({
      dht,
      metadataResolver,
      requireValidSignature: false,
      allowStaleMetadata: true,
      maxAnnouncementAgeMs: 60_000,
      maxResults: 1,
    });

    const results = await peerLookup.findByPeerId(targetId);
    expect(results).toHaveLength(1);
    expect(results[0]?.host).toBe(honest.host);
  });

  it('findByPeerId returns empty for invalid input without hitting the DHT', async () => {
    const lookup = vi.fn();
    const dht = { lookup } as unknown as DHTNode;
    const metadataResolver: MetadataResolver = { resolve: vi.fn() };
    const peerLookup = new PeerLookup({
      dht,
      metadataResolver,
      requireValidSignature: false,
      allowStaleMetadata: true,
      maxAnnouncementAgeMs: 60_000,
      maxResults: 50,
    });

    expect(await peerLookup.findByPeerId('')).toEqual([]);
    expect(await peerLookup.findByPeerId('   ')).toEqual([]);
    expect(await peerLookup.findByPeerId('not-a-peer')).toEqual([]);
    expect(await peerLookup.findByPeerId('a'.repeat(39))).toEqual([]);
    expect(await peerLookup.findByPeerId('g'.repeat(40))).toEqual([]);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('accepts still-supported v10 metadata from older sellers', async () => {
    const targetId = 'a'.repeat(40);
    const endpoint: PeerEndpoint = { host: '34.10.10.10', port: 6882 };
    const lookup = vi.fn(async () => [endpoint]);
    const dht = { lookup } as unknown as DHTNode;
    const resolve = vi.fn(async () => buildMetadata({ peerId: targetId as any, version: 10 }));
    const metadataResolver: MetadataResolver = { resolve };
    const peerLookup = new PeerLookup({
      dht,
      metadataResolver,
      requireValidSignature: false,
      allowStaleMetadata: true,
      maxAnnouncementAgeMs: 60_000,
      maxResults: 50,
    });

    const results = await peerLookup.findByPeerId(targetId);

    expect(results).toHaveLength(1);
    expect(results[0]?.metadata.version).toBe(10);
  });

  it('drops metadata announcing an unsupported version', async () => {
    const targetId = 'a'.repeat(40);
    const endpoint: PeerEndpoint = { host: '34.10.10.10', port: 6882 };
    const lookup = vi.fn(async () => [endpoint]);
    const dht = { lookup } as unknown as DHTNode;
    const resolve = vi.fn(async () => buildMetadata({ peerId: targetId as any, version: 99 }));
    const metadataResolver: MetadataResolver = { resolve };
    const peerLookup = new PeerLookup({
      dht,
      metadataResolver,
      requireValidSignature: false,
      allowStaleMetadata: true,
      maxAnnouncementAgeMs: 60_000,
      maxResults: 50,
    });

    const results = await peerLookup.findByPeerId(targetId);

    expect(results).toHaveLength(0);
  });

  it('preserves metadata publicAddress so callers can prefer it over the DHT source host', async () => {
    const peers: PeerEndpoint[] = [{ host: '34.134.97.133', port: 6882 }];
    const lookup = vi.fn(async () => peers);
    const dht = { lookup } as unknown as DHTNode;

    const resolve = vi.fn(async () => buildMetadata({ publicAddress: '34.27.100.162:6882' }));
    const metadataResolver: MetadataResolver = { resolve };
    const config: LookupConfig = {
      dht,
      metadataResolver,
      requireValidSignature: false,
      allowStaleMetadata: true,
      maxAnnouncementAgeMs: 60_000,
      maxResults: 50,
    };
    const peerLookup = new PeerLookup(config);

    const results = await peerLookup.findAll();
    expect(results).toHaveLength(1);
    expect(results[0]?.host).toBe('34.134.97.133');
    expect(results[0]?.port).toBe(6882);
    expect(results[0]?.metadata.publicAddress).toBe('34.27.100.162:6882');
  });
});

function buildSignedMetadata(
  wallet: Wallet,
  overrides?: Partial<PeerMetadata>,
): PeerMetadata {
  const peerId = wallet.address.slice(2).toLowerCase() as PeerMetadata['peerId'];
  const metadata = buildMetadata({
    peerId,
    signature: '',
    ...overrides,
  });
  const sig = signData(wallet, encodeMetadataForSigning(metadata));
  metadata.signature = Buffer.from(sig).toString('hex');
  return metadata;
}

describe('PeerLookup metadata freshness', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('rejects stale signed metadata replayed with a forged matching HTTP Date header', async () => {
    vi.useFakeTimers();
    const nowMs = new Date('2026-06-01T12:00:00.000Z').getTime();
    vi.setSystemTime(nowMs);

    const wallet = Wallet.createRandom();
    const staleTimestamp = nowMs - 24 * 60 * 60 * 1000;
    const staleSigned = buildSignedMetadata(wallet, { timestamp: staleTimestamp });
    const forgedDateHeader = new Date(staleTimestamp + 1_000).toUTCString();

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(staleSigned), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        date: forgedDateHeader,
      },
    })));

    const endpoint: PeerEndpoint = { host: '203.0.113.10', port: 6882 };
    const metadataResolver = new HttpMetadataResolver({ timeoutMs: 1_000, failureCooldownMs: 0 });
    const peerLookup = new PeerLookup({
      ...DEFAULT_LOOKUP_CONFIG,
      dht: { lookup: vi.fn(async () => [endpoint]) } as unknown as DHTNode,
      metadataResolver,
      requireValidSignature: true,
      allowStaleMetadata: false,
    });

    const resolved = await metadataResolver.resolve(endpoint);
    expect(resolved).not.toBeNull();
    const freshness = peerLookup.getMetadataFreshness(resolved!);
    expect(freshness.stale).toBe(true);
    expect(freshness.reference).toBe('client');
    expect(freshness.ageMs).toBe(24 * 60 * 60 * 1000);
    expect(freshness.clockSkewSuspected).toBe(true);
    expect(peerLookup.isStale(resolved!)).toBe(true);

    const results = await peerLookup.findByPeerId(staleSigned.peerId);
    expect(results).toEqual([]);
  });

  it('rejects future-dated signed metadata beyond the clock-skew tolerance', async () => {
    vi.useFakeTimers();
    const nowMs = new Date('2026-06-01T12:00:00.000Z').getTime();
    vi.setSystemTime(nowMs);

    const wallet = Wallet.createRandom();
    const futureTimestamp = nowMs + 60 * 60 * 1000;
    const futureSigned = buildSignedMetadata(wallet, { timestamp: futureTimestamp });
    const forgedDateHeader = new Date(futureTimestamp + 1_000).toUTCString();

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(futureSigned), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        date: forgedDateHeader,
      },
    })));

    const endpoint: PeerEndpoint = { host: '203.0.113.11', port: 6882 };
    const metadataResolver = new HttpMetadataResolver({ timeoutMs: 1_000, failureCooldownMs: 0 });
    const peerLookup = new PeerLookup({
      ...DEFAULT_LOOKUP_CONFIG,
      dht: { lookup: vi.fn(async () => [endpoint]) } as unknown as DHTNode,
      metadataResolver,
      requireValidSignature: true,
      allowStaleMetadata: false,
    });

    const withoutDate = { ...futureSigned, resolvedAtMs: nowMs };
    expect(peerLookup.getMetadataFreshness(withoutDate)).toMatchObject({
      stale: true,
      reference: 'client',
      ageMs: -60 * 60 * 1000,
      clockSkewSuspected: false,
    });
    expect(peerLookup.isStale(withoutDate)).toBe(true);

    const resolved = await metadataResolver.resolve(endpoint);
    expect(resolved).not.toBeNull();
    expect(peerLookup.getMetadataFreshness(resolved!)).toMatchObject({
      stale: true,
      reference: 'client',
      ageMs: -60 * 60 * 1000,
      clockSkewSuspected: true,
    });

    const results = await peerLookup.findByPeerId(futureSigned.peerId);
    expect(results).toEqual([]);
  });

  it('suspects clock skew after dropping signed metadata only for its timestamp, until a seller is accepted', async () => {
    // The buyer's clock is an hour behind a seller that signed its announcement just now.
    vi.useFakeTimers();
    const sellerNowMs = new Date('2026-06-01T12:00:00.000Z').getTime();
    vi.setSystemTime(sellerNowMs - 60 * 60 * 1000);
    const wallet = Wallet.createRandom();
    const serve = (body: string, status = 200) => vi.stubGlobal('fetch', vi.fn(async () => new Response(body, {
      status,
      headers: { 'content-type': 'application/json' },
    })));
    const peerLookup = new PeerLookup({
      ...DEFAULT_LOOKUP_CONFIG,
      dht: { lookup: vi.fn(async () => [{ host: '203.0.113.13', port: 6882 }]) } as unknown as DHTNode,
      metadataResolver: new HttpMetadataResolver({ timeoutMs: 1_000, failureCooldownMs: 0 }),
    });
    serve(JSON.stringify(buildSignedMetadata(wallet, { timestamp: sellerNowMs })));
    expect(peerLookup.clockSkewSuspected).toBe(false);

    expect(await peerLookup.findAll()).toEqual([]);
    expect(peerLookup.clockSkewSuspected).toBe(true);

    // A failed fetch did not recheck the announcement: the suspicion stays.
    serve('nope', 500);
    expect(await peerLookup.findAll()).toEqual([]);
    expect(peerLookup.clockSkewSuspected).toBe(true);

    serve(JSON.stringify(buildSignedMetadata(wallet, { timestamp: Date.now() })));
    expect(await peerLookup.findAll()).toHaveLength(1);
    expect(peerLookup.clockSkewSuspected).toBe(false);
  });

  it('accepts fresh metadata within bounds and enforces exact age and future-skew boundaries', async () => {
    vi.useFakeTimers();
    const nowMs = new Date('2026-06-01T12:00:00.000Z').getTime();
    vi.setSystemTime(nowMs);

    const maxAgeMs = 30 * 60 * 1000;
    const maxSkewMs = 5 * 60 * 1000;
    const wallet = Wallet.createRandom();
    const endpoint: PeerEndpoint = { host: '203.0.113.12', port: 6882 };

    const freshWithSkewedDate = buildSignedMetadata(wallet, {
      timestamp: nowMs - 10_000,
      resolvedAtMs: nowMs,
      serverDateMs: nowMs - 2 * 60 * 60 * 1000,
    });
    const peerLookup = new PeerLookup({
      ...DEFAULT_LOOKUP_CONFIG,
      dht: { lookup: vi.fn(async () => [endpoint]) } as unknown as DHTNode,
      metadataResolver: { resolve: vi.fn(async () => freshWithSkewedDate) },
      requireValidSignature: true,
      allowStaleMetadata: false,
      maxAnnouncementAgeMs: maxAgeMs,
      maxClientServerClockSkewMs: maxSkewMs,
    });

    expect(peerLookup.getMetadataFreshness(freshWithSkewedDate)).toMatchObject({
      stale: false,
      reference: 'client',
      ageMs: 10_000,
      clockSkewSuspected: true,
    });
    expect(await peerLookup.findByPeerId(freshWithSkewedDate.peerId)).toHaveLength(1);

    expect(peerLookup.isStale(buildMetadata({ timestamp: nowMs - maxAgeMs, resolvedAtMs: nowMs }))).toBe(false);
    expect(peerLookup.isStale(buildMetadata({ timestamp: nowMs - maxAgeMs - 1, resolvedAtMs: nowMs }))).toBe(true);
    expect(peerLookup.isStale(buildMetadata({ timestamp: nowMs + maxSkewMs, resolvedAtMs: nowMs }))).toBe(false);
    expect(peerLookup.isStale(buildMetadata({ timestamp: nowMs + maxSkewMs + 1, resolvedAtMs: nowMs }))).toBe(true);
    expect(peerLookup.isStale(buildMetadata({ timestamp: Number.NaN, resolvedAtMs: nowMs }))).toBe(true);
  });

  it('treats non-finite and non-number metadata timestamps as stale', () => {
    const nowMs = new Date('2026-06-01T12:00:00.000Z').getTime();
    const peerLookup = new PeerLookup({
      ...DEFAULT_LOOKUP_CONFIG,
      dht: { lookup: vi.fn(async () => []) } as unknown as DHTNode,
      metadataResolver: { resolve: vi.fn(async () => null) },
      requireValidSignature: false,
      allowStaleMetadata: false,
    });

    for (const badTimestamp of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      String(nowMs),
      null,
      undefined,
    ]) {
      const freshness = peerLookup.getMetadataFreshness(
        buildMetadata({ timestamp: badTimestamp as unknown as number, resolvedAtMs: nowMs }),
      );
      expect(freshness.stale).toBe(true);
      expect(freshness.reference).toBe('client');
      expect(Number.isNaN(freshness.ageMs)).toBe(true);
    }
  });
});
