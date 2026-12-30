import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { Wallet } from 'ethers';
import { PeerAnnouncer, type AnnouncerConfig } from '../src/discovery/announcer.js';
import { decodeMetadata, encodeMetadata, encodeMetadataForSigning, getMetadataCodec } from '../src/discovery/metadata-codec.js';
import { MAX_METADATA_SIZE, validateMetadata } from '../src/discovery/metadata-validator.js';
import { MAX_METADATA_HTTP_RESPONSE_SIZE } from '../src/discovery/http-metadata-resolver.js';
import { PeerLookup } from '../src/discovery/peer-lookup.js';
import { mergeProviderAnnouncements, type PeerMetadata, type ServiceTokenPricing } from '../src/discovery/peer-metadata.js';
import { hexToBytes, verifySignature } from '../src/p2p/identity.js';
import { toPeerId } from '../src/types/peer.js';

const FLAT = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
const EXTENDED: ServiceTokenPricing = {
  inputUsdPerMillion: 3, outputUsdPerMillion: 15, cachedInputUsdPerMillion: 0, cacheWriteUsdPerMillion: 3.75,
  contextTiers: [
    { aboveInputTokens: 200_000, inputUsdPerMillion: 6, outputUsdPerMillion: 22.5, cachedInputUsdPerMillion: 0, cacheWriteUsdPerMillion: 7.5 },
    { aboveInputTokens: 1_000_000, inputUsdPerMillion: 12, outputUsdPerMillion: 45 },
  ],
};

function seller(version = 22): PeerMetadata {
  return {
    peerId: 'a'.repeat(40) as PeerMetadata['peerId'], version, region: 'us', timestamp: 1_700_000_000_000, signature: 'b'.repeat(130),
    providers: [{
      provider: 'openai', services: ['flat', 'long'], defaultPricing: FLAT, servicePricing: { flat: FLAT, long: EXTENDED },
      serviceCategories: { long: ['coding'] }, maxConcurrency: 1, currentLoad: 0,
    }],
  };
}

const fieldsOf = (metadata: PeerMetadata) => validateMetadata(metadata).map((error) => error.field);

describe('metadata v22: cache-write prices and context tiers', () => {
  it('round-trips every price, a tier price of 0 apart from none', () => {
    expect(validateMetadata(seller())).toEqual([]);
    const decoded = decodeMetadata(encodeMetadata(seller()));
    expect(decoded.providers[0]!.servicePricing).toEqual({ flat: FLAT, long: EXTENDED });
    // Buyers price by the merged announcements.
    expect(mergeProviderAnnouncements(decoded.providers).providerPricing['openai']!.services!['long']).toEqual(EXTENDED);
  });

  it('refuses binary entries that no seller writes', () => {
    const plain = seller();
    plain.providers[0]!.servicePricing!['long'] = { ...FLAT, cacheWriteUsdPerMillion: 7.25 };
    const hex = Buffer.from(encodeMetadata(plain)).toString('hex');
    // "long", flags 1, the f32 of 7.25 and no tiers.
    const entry = '046c6f6e67' + '01' + '40e80000' + '00';
    expect(hex.split(entry)).toHaveLength(2);
    // A cached price beside the one in the service's base prices, and an entry that adds no price.
    for (const change of ['046c6f6e67' + '02' + '40e80000' + '00', '046c6f6e67' + '00' + '00']) {
      expect(() => decodeMetadata(Buffer.from(hex.replace(entry, change), 'hex'))).toThrow('Extended token pricing of service "long"');
    }
  });

  it('signs every one of them', () => {
    const bytes = Buffer.from(encodeMetadataForSigning(seller()));
    const altered: Array<(pricing: any) => void> = [
      (pricing) => { delete pricing.cacheWriteUsdPerMillion; },
      (pricing) => { pricing.contextTiers.pop(); },
      (pricing) => { pricing.contextTiers[0].aboveInputTokens += 1; },
      (pricing) => { pricing.contextTiers[0].inputUsdPerMillion = 7; },
      (pricing) => { delete pricing.contextTiers[0].cachedInputUsdPerMillion; },
      (pricing) => { delete pricing.contextTiers[0].cacheWriteUsdPerMillion; },
    ];
    for (const alter of altered) {
      const copy = structuredClone(seller());
      alter(copy.providers[0]!.servicePricing!['long']);
      expect(Buffer.from(encodeMetadataForSigning(copy)).equals(bytes), alter.toString()).toBe(false);
    }
  });

  it('refuses them on an older document, whose signature does not cover them', () => {
    expect(Buffer.from(encodeMetadataForSigning(seller(20))).equals(Buffer.from(encodeMetadataForSigning({
      ...seller(20), providers: [{ ...seller().providers[0]!, servicePricing: { flat: FLAT, long: { inputUsdPerMillion: 3, outputUsdPerMillion: 15, cachedInputUsdPerMillion: 0 } } }],
    })))).toBe(true);
    expect(fieldsOf(seller(20))).toEqual(['providers[0].servicePricing.long']);
  });

  it('refuses them on default prices, on a service the provider does not list, and out of bounds', () => {
    const with_ = (change: Partial<PeerMetadata['providers'][number]>): PeerMetadata => ({ ...seller(), providers: [{ ...seller().providers[0]!, ...change }] });
    expect(fieldsOf(with_({ defaultPricing: { ...FLAT, cacheWriteUsdPerMillion: 1 } as never }))).toContain('providers[0].defaultPricing');
    expect(fieldsOf(with_({ services: ['flat'], serviceCategories: undefined }))).toContain('providers[0].servicePricing.long');
    expect(fieldsOf(with_({ servicePricing: { long: { ...EXTENDED, contextTiers: [] } } }))).toContain('providers[0].servicePricing.long');
    // Beside a provider whose name differs only in case; several upstreams of one name are one provider.
    const beside = (provider: string) => ({ ...seller(), providers: [...seller().providers, { ...seller().providers[0]!, provider, servicePricing: { flat: FLAT, long: FLAT } }] });
    expect(fieldsOf(beside('OpenAI'))).toEqual(['providers[0].servicePricing.long']);
    expect(fieldsOf(beside('openai'))).toEqual([]);
    expect(fieldsOf(with_({ servicePricing: { long: { ...EXTENDED, contextTiers: [{ ...EXTENDED.contextTiers![0]!, inputUsdPerMillion: 2.9 }] } } }))).toContain('providers[0].servicePricing.long');
    // Signed like a service without a cached-input price, which bills cache hits at its input price.
    expect(fieldsOf(with_({ servicePricing: { long: { ...EXTENDED, cachedInputUsdPerMillion: 1e-46 } } }))).toContain('providers[0].servicePricing.long');
  });

  const image = { version: 1 as const, components: [{ unit: 'output_images' as const, priceUsd: 0.04 }] };
  const perUnit: Array<[string, Partial<PeerMetadata['providers'][number]>]> = [
    ['images', { serviceApiProtocols: { long: ['openai-images'] } }],
    ['images, with their price', { serviceApiProtocols: { long: ['openai-images'] }, serviceUnitBillingModels: { long: { 'openai-images': image } } }],
    ['speech and chat', { serviceApiProtocols: { long: ['openai-audio-speech', 'openai-chat-completions'] } }],
    ['video', { serviceApiProtocols: { long: ['fal-video'] } }],
  ];
  it.each(perUnit)('refuses them on a service that sells %s, and a flat price there not', (_name, change) => {
    const listing = (long: ServiceTokenPricing): PeerMetadata => ({ ...seller(), providers: [{ ...seller().providers[0]!, ...change, servicePricing: { flat: FLAT, long } }] });
    const messages = (long: ServiceTokenPricing) => validateMetadata(listing(long)).map(({ message }) => message).filter((message) => message.includes('billed per unit'));
    expect([messages(EXTENDED).length, messages(FLAT).length]).toEqual([1, 0]);
  });

  it.each([20, 21])('leaves such a service out of a v%i document, with every entry for it, and drops a provider left with none', (version) => {
    const latest = seller();
    latest.providers = [...latest.providers, { provider: 'only-long', services: ['long'], defaultPricing: FLAT, servicePricing: { long: EXTENDED }, maxConcurrency: 1, currentLoad: 0 }];
    const older = getMetadataCodec(version).fromLatest(latest);
    expect(older.providers).toHaveLength(1);
    expect(older.providers[0]).toMatchObject({ provider: 'openai', services: ['flat'], servicePricing: { flat: FLAT } });
    expect(older.providers[0]!.serviceCategories).toBeUndefined();
    expect(validateMetadata(older)).toEqual([]);
  });

  async function announce(services: string[], prices: Record<string, ServiceTokenPricing>, more: Partial<AnnouncerConfig> = {}): Promise<PeerAnnouncer> {
    const wallet = new Wallet('0x' + randomBytes(32).toString('hex'));
    const announcer = new PeerAnnouncer({
      identity: { peerId: toPeerId(wallet.address.slice(2).toLowerCase()), privateKey: new Uint8Array(32), wallet } as never,
      dht: { announce: async () => undefined } as never,
      providers: [{ provider: 'openai', services, maxConcurrency: 4 }],
      region: 'us',
      pricing: new Map([['openai', { defaults: FLAT, services: prices }]]),
      reannounceIntervalMs: 60_000,
      signalingPort: 0,
      ...more,
    } satisfies AnnouncerConfig);
    await announcer.refreshMetadata();
    return announcer;
  }

  it('serves each buyer the version it asks for, signed', async () => {
    const announcer = await announce(['flat', 'long'], { flat: FLAT, long: EXTENDED });
    for (const [requested, version, services] of [[22, 22, ['flat', 'long']], [21, 21, ['flat']], [20, 20, ['flat']], [undefined, 12, ['flat']]] as const) {
      const received = JSON.parse(JSON.stringify(announcer.getMetadataForVersion(requested))) as PeerMetadata;
      expect(received.version).toBe(version);
      expect(received.providers[0]!.services).toEqual(services);
      expect(verifySignature(received.peerId, hexToBytes(received.signature), encodeMetadataForSigning(received))).toBe(true);
    }
  });

  const tooDear: Array<[string, number, ServiceTokenPricing]> = [
    ['a tier', 10, { ...FLAT, contextTiers: [{ aboveInputTokens: 32_000, inputUsdPerMillion: 10.1, outputUsdPerMillion: 2 }] }],
    ['a cache-write price', 2, { ...FLAT, cacheWriteUsdPerMillion: 2.1 }],
  ];
  it.each(tooDear)('neither announces %s above %i times its base price nor reads one from a seller, not even at its base price', async (_name, times, dear) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const announced = (await announce(['flat', 'long'], { flat: FLAT, long: dear })).getMetadataForVersion(22);
    expect(announced?.providers[0]!.services ?? []).not.toContain('long');
    expect(warn.mock.calls.join()).toContain(`must be at most ${times} times`);
    warn.mockRestore();

    const found = async (long: ServiceTokenPricing) => {
      const metadata = decodeMetadata(encodeMetadata({ ...seller(), providers: [{ ...seller().providers[0]!, servicePricing: { flat: FLAT, long } }] }));
      const lookup = new PeerLookup({
        dht: { lookup: async () => [{ host: '192.0.2.1', port: 6882 }] } as never, metadataResolver: { resolve: async () => metadata },
        requireValidSignature: false, allowStaleMetadata: true, maxAnnouncementAgeMs: 60_000, maxResults: 50,
      });
      return (await lookup.findByPeerId(metadata.peerId)).length;
    };
    expect([await found(EXTENDED), await found(dear)]).toEqual([1, 0]);
  });

  it('announces the services a provider lists when it keeps the price of one it does not', async () => {
    const announcer = await announce(['long'], { long: EXTENDED, paused: EXTENDED });
    const served = announcer.getMetadataForVersion(22)!;
    expect(served.version).toBe(22);
    expect(served.providers[0]!.servicePricing).toEqual({ long: EXTENDED });
  });

  // [the limit, its bytes, a document's bytes, how many services have four tiers, how many providers only flat prices]
  it.each([
    ['JSON', MAX_METADATA_HTTP_RESPONSE_SIZE, (document: PeerMetadata) => Buffer.byteLength(JSON.stringify(document)), 335, 1],
    ['signed document', MAX_METADATA_SIZE, (document: PeerMetadata) => encodeMetadata(document).length, 40, 5],
  ])('serves the newest version up to the last byte of the %s limit, and the older one from the next', async (_name, limit, sizeOf, tiered, flatProviders) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const four = { ...EXTENDED, contextTiers: [1, 2, 3, 4].map((n) => ({ ...EXTENDED.contextTiers![0]!, aboveInputTokens: n * 100_000 })) };
    const long = Array.from({ length: tiered }, (_, i) => `long-${i}`);
    const names = (count: number) => Array.from({ length: count }, (_, i) => String(i).padStart(58, '0'));
    /** The document with `count` services more at the last provider and `letters` more in the seller's name. */
    const listing = (count: number, letters = 0) => announce([], Object.fromEntries(long.map((name) => [name, four])), {
      displayName: 'A'.repeat(1 + letters),
      providers: [{ provider: 'openai', services: ['flat', ...long], maxConcurrency: 4 }, ...Array.from({ length: flatProviders }, (_, i) => (
        { provider: `flat-${i}`, services: names(i < flatProviders - 1 ? 480 : count), pricing: { defaults: FLAT }, maxConcurrency: 4 }))],
    });
    const served = async (count: number, letters = 0) => (await listing(count, letters)).getMetadataForVersion(22)!;
    const [one, two] = [sizeOf(await served(1)), sizeOf(await served(2))];
    const count = 1 + Math.floor((limit - one) / (two - one));
    const letters = (limit - one) % (two - one);
    const [atLimit, tooLarge] = [await served(count, letters), await listing(count, letters + 1)];
    // A busy seller builds a new document several times a second: it is warned once.
    await tooLarge.refreshMetadata();
    expect(warn.mock.calls.map(([message]) => String(message))).toEqual([expect.stringMatching(/v22: /)]);
    const above = tooLarge.getMetadataForVersion(22)!;
    expect([atLimit.version, sizeOf(atLimit), above.version]).toEqual([22, limit, 21]);
    expect(above.providers[0]!.services).toEqual(['flat']);
    warn.mockRestore();
  });
});
