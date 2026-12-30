import { randomBytes } from 'node:crypto';
import { Wallet } from 'ethers';
import { describe, expect, it } from 'vitest';
import { AntseedNode } from '../src/node.js';
import type { DHTNode } from '../src/discovery/dht-node.js';
import { decodeMetadata, encodeMetadata, encodeMetadataForSigning } from '../src/discovery/metadata-codec.js';
import { DEFAULT_LOOKUP_CONFIG, PeerLookup, type LookupResult } from '../src/discovery/peer-lookup.js';
import { METADATA_VERSION, type PeerMetadata, type ProviderAnnouncement } from '../src/discovery/peer-metadata.js';
import { routableSavedPeer } from '../src/index.js';
import { buildNetworkServiceOffers } from '../src/discovery/service-catalog.js';
import { findRoutingService } from '@antseed/protocol/routing';
import { signData } from '../src/p2p/identity.js';
import { toPeerId, type PeerInfo } from '../src/types/peer.js';
import { bytesToHex } from '../src/utils/hex.js';

const price = (usd: number) => ({ inputUsdPerMillion: usd, outputUsdPerMillion: usd });

function upstream(provider: string, services: string[], extra: Partial<ProviderAnnouncement> = {}): ProviderAnnouncement {
  return { provider, services, defaultPricing: price(1), maxConcurrency: 1, currentLoad: 0, ...extra };
}

/** What a buyer finds of a listing that a seller without today's name rules signed in this version. */
async function discover(version: number, providers: ProviderAnnouncement[]): Promise<{ result: LookupResult; peer: PeerInfo; node: AntseedNode; lookup: PeerLookup } | null> {
  const wallet = new Wallet(`0x${bytesToHex(randomBytes(32))}`);
  const unsigned: PeerMetadata = {
    peerId: toPeerId(wallet.address.slice(2).toLowerCase()),
    version,
    providers,
    region: 'test',
    timestamp: Date.now(),
    signature: '',
  };
  const signed: PeerMetadata = { ...unsigned, signature: bytesToHex(signData(wallet, encodeMetadataForSigning(unsigned))) };
  const lookup = new PeerLookup({
    ...DEFAULT_LOOKUP_CONFIG,
    dht: { lookup: async () => [{ host: '127.0.0.1', port: 6882 }] } as unknown as DHTNode,
    metadataResolver: { resolve: async () => decodeMetadata(encodeMetadata(signed)) },
    requireValidSignature: true,
  });
  const [result] = await lookup.findByPeerId(signed.peerId);
  if (!result) return null;
  const node = new AntseedNode({ role: 'buyer' });
  Object.assign(node, { _peerLookup: lookup, _startBackgroundPeerDiscoverySweep: () => {} });
  const peer = await node.findPeer(signed.peerId);
  return { result, peer: peer!, node, lookup };
}

const offered = (peer: PeerInfo) => buildNetworkServiceOffers([peer]).map((offer) => `${offer.provider}/${offer.serviceId}`);

describe.each([10, 12, METADATA_VERSION])('a buyer reading a v%i listing signed without the name rules', (version) => {
  it('finds a service whose name has visible characters a header can carry', async () => {
    const found = await discover(version, [upstream('openai', ['café-model', 'model-a'])]);
    expect(offered(found!.peer)).toEqual(['openai/café-model', 'openai/model-a']);
  });

  it('leaves out only the services it cannot match, and keeps the signed document as it was', async () => {
    const bad = [' model-b', 'model-b ', 'model\u0000b', 'model-b\u200b', 'model\u00adb', 'model\u00a0b', 'mod\u0435l-b'];
    const providers = [
      upstream('openai', ['model-a', ...bad], { servicePricing: Object.fromEntries(['model-a', ...bad].map((service) => [service, price(2)])) }),
      upstream('any', [], { serviceApiProtocols: { 'model-c': ['openai-chat-completions'], 'model-d ': ['openai-chat-completions'] } }),
      upstream('all-bad', ['model-e ']),
      upstream('two,names', ['model-f']),
      upstream(' padded', ['model-g']),
    ];
    const found = await discover(version, providers);
    expect(offered(found!.peer)).toEqual(['openai/model-a', 'any/model-c']);
    // A provider left without services would read as one that serves every model.
    expect(found!.peer.providers).toEqual(['openai', 'any']);
    // Callers get the document the seller signed, and beside it the part of it a buyer can route to.
    for (const peer of [found!.peer, ...await found!.node.discoverPeers()]) {
      expect(await found!.lookup.verifyMetadataSignature(peer.metadata!)).toBe(true);
      expect(peer.metadata!.providers.map((p) => p.provider)).toEqual(providers.map((p) => p.provider));
      expect(peer.announcements!.map((p) => p.services)).toEqual([['model-a'], []]);
      expect(offered(peer)).toEqual(['openai/model-a', 'any/model-c']);
    }
    expect(await found!.node.discoverPeers('model-a')).toHaveLength(1);
    expect(await found!.node.discoverPeers('model-b ')).toEqual([]);
  });

  it('leaves out providers whose names differ only in letter case, since either price could apply', async () => {
    const found = await discover(version, [
      upstream('openai', ['model-a']),
      upstream('OpenAI', ['model-a'], { defaultPricing: price(50) }),
      upstream('Anthropic', ['model-b'], { defaultPricing: price(3) }),
      upstream('Anthropic', ['model-c'], { defaultPricing: price(3) }),
    ]);
    expect(offered(found!.peer)).toEqual(['Anthropic/model-b', 'Anthropic/model-c']);
    expect(found!.peer.defaultInputUsdPerMillion).toBe(3);
  });

  it('leaves out routing services a request cannot address, also when only one of them has a name it can match', async () => {
    const irp = (...services: string[]) => ({ serviceApiProtocols: Object.fromEntries(services.map((service) => [service, ['irp-suggest' as const]])) });
    for (const providers of [
      [upstream('router', ['route ', 'route'], irp('route ', 'route')), upstream('openai', ['model-a'])],
      [upstream('router ', ['other'], irp('other')), upstream('router', ['route'], irp('route')), upstream('openai', ['model-a'])],
      [upstream('any', [], irp('other')), upstream('router', ['route'], irp('route')), upstream('openai', ['model-a'])],
      [upstream('any', [], irp('other')), upstream('openai', ['model-a'])],
    ]) {
      const { peer } = (await discover(version, providers))!;
      expect(peer.metadata!.providers).toHaveLength(providers.length);
      expect(peer.providers).toEqual(['openai']);
      expect(findRoutingService(peer.providerServiceApiProtocols, 'irp-suggest')).toBeNull();
    }
    const { peer } = (await discover(version, [upstream('router', ['route', 'model-b'], irp('route')), upstream('openai', ['model-a'])]))!;
    expect(findRoutingService(peer.providerServiceApiProtocols, 'irp-suggest')).toEqual({ provider: 'router', serviceId: 'route' });
  });

  it('offers nothing from a provider without a service list when every service it describes is left out', async () => {
    const found = await discover(version, [upstream('OpenAI', [], { serviceApiProtocols: { 'model-a ': ['openai-chat-completions'] } })]);
    expect(offered(found!.peer)).toEqual([]);
    expect(found!.peer.providers).toEqual([]);
    // One that describes no service still stands for its own name.
    expect(offered((await discover(version, [upstream('OpenAI', [])]))!.peer)).toEqual(['OpenAI/OpenAI']);
  });

  it('keeps finding other sellers when one listing holds values that are not names', async () => {
    const node = new AntseedNode({ role: 'buyer' }) as unknown as { _lookupResultsToPeerInfos(results: LookupResult[]): Promise<PeerInfo[]> };
    const good = await discover(version, [upstream('openai', ['model-a'])]);
    const malformed = [
      [upstream('openai', [12, 'model-b'] as never)],
      [upstream('openai', [null] as never)],
      [upstream('openai', 'model-b' as never)],
      [upstream('openai', { length: 0 } as never)],
      [upstream(12 as never, ['model-b'])],
      { length: 0 } as never,
    ];
    for (const providers of malformed) {
      const bad = { ...good!.result, metadata: { ...good!.result.metadata, peerId: toPeerId('b'.repeat(40)), providers } };
      const peers = await node._lookupResultsToPeerInfos([bad, good!.result]);
      expect(peers.map((peer) => peer.peerId)).toEqual(expect.arrayContaining([good!.peer.peerId, 'b'.repeat(40)]));
    }
  });
});

it('a saved peer keeps the load of its first provider only while that provider is kept', () => {
  const saved = (first: string): PeerInfo => ({
    peerId: toPeerId('ab'.repeat(20)), lastSeen: 1, providers: [first, 'other'], maxConcurrency: 4, currentLoad: 3,
    providerPricing: { [first]: { defaults: price(1), services: { 'model-a': price(1) } }, other: { defaults: price(2), services: { 'model-b': price(2) } } },
  });
  const load = ({ providers, maxConcurrency, currentLoad }: PeerInfo) => [providers, maxConcurrency, currentLoad];
  expect(load(routableSavedPeer(saved('openai')))).toEqual([['openai', 'other'], 4, 3]);
  expect(load(routableSavedPeer(saved('openai ')))).toEqual([['other'], undefined, undefined]);
});

it('a saved peer keeps the price of a provider its price list spells in another letter case', () => {
  const pricing = { defaults: price(5), services: { 'model-a': price(20) } };
  const saved: PeerInfo = {
    peerId: toPeerId('ab'.repeat(20)), lastSeen: 1, providers: ['a', 'b'], providerPricing: { A: pricing, b: { defaults: price(1) } },
    providerServiceApiProtocols: { a: { services: { 'model-a': ['openai-chat-completions'] } } },
  };
  expect({ ...routableSavedPeer(saved).providerPricing }).toEqual({ a: pricing, b: { defaults: price(1) } });
});
