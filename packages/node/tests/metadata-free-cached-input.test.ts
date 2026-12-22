import { describe, expect, it } from 'vitest';
import { Wallet } from 'ethers';
import { signData, verifySignature } from '@antseed/protocol';
import { decodeMetadata, encodeMetadata, encodeMetadataForSigning, getMetadataCodec, negotiateMetadataVersion, SERVED_METADATA_VERSIONS } from '../src/discovery/metadata-codec.js';
import { freeCachedInputField } from '../src/discovery/metadata/fields/free-cached-input.js';
import { MetadataReader, MetadataWriter } from '../src/discovery/metadata/wire.js';
import { validateMetadata } from '../src/discovery/metadata-validator.js';
import { FREE_CACHED_INPUT_METADATA_VERSION, METADATA_VERSION, mergeProviderAnnouncements, type PeerMetadata, type ProviderAnnouncement } from '../src/discovery/peer-metadata.js';

/** A seller whose default and `model-a` prices bill cache hits at 0, `model-b` at $0.05 and `model-c` at the input price. */
function freeCacheMetadata(version = METADATA_VERSION): PeerMetadata {
  return {
    peerId: 'a'.repeat(40) as PeerMetadata['peerId'],
    version,
    region: 'us-east-1',
    timestamp: 1_700_000_000_000,
    signature: 'b'.repeat(130),
    providers: [{
      provider: 'openai',
      services: ['model-a', 'model-b', 'model-c'],
      defaultPricing: { inputUsdPerMillion: 0.5, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0 },
      servicePricing: {
        'model-a': { inputUsdPerMillion: 1, outputUsdPerMillion: 4, cachedInputUsdPerMillion: 0 },
        'model-b': { inputUsdPerMillion: 1, outputUsdPerMillion: 4, cachedInputUsdPerMillion: 0.05 },
        'model-c': { inputUsdPerMillion: 1, outputUsdPerMillion: 4 },
      },
      maxConcurrency: 10,
      currentLoad: 0,
    }],
  };
}

const pricesOf = (metadata: PeerMetadata) => {
  const provider = metadata.providers[0]!;
  return { defaults: provider.defaultPricing, services: { ...provider.servicePricing } };
};

describe('free cached input in peer metadata', () => {
  it('is v20, served to buyers that ask for it', () => {
    expect(METADATA_VERSION).toBeGreaterThanOrEqual(20);
    expect(FREE_CACHED_INPUT_METADATA_VERSION).toBe(20);
    expect(SERVED_METADATA_VERSIONS).toContain(20);
    expect(negotiateMetadataVersion(20)).toBe(20);
    expect(negotiateMetadataVersion(19)).toBe(19);
  });

  it('round-trips a cached-input price of 0 apart from none, default and per service', () => {
    const original = freeCacheMetadata();
    expect(validateMetadata(original)).toEqual([]);
    const decoded = decodeMetadata(encodeMetadata(original));
    expect(pricesOf(decoded)).toEqual(pricesOf(original));
    expect(decoded.providers[0]!.servicePricing!['model-c']).not.toHaveProperty('cachedInputUsdPerMillion');
    expect(encodeMetadataForSigning(decoded)).toEqual(encodeMetadataForSigning(original));
    // Buyers merge it into the pricing they bill by, still free.
    const merged = mergeProviderAnnouncements(decoded.providers).providerPricing['openai']!;
    expect(merged.defaults.cachedInputUsdPerMillion).toBe(0);
    expect(merged.services!['model-a']!.cachedInputUsdPerMillion).toBe(0);
    expect(merged.services!['model-c']!.cachedInputUsdPerMillion).toBeUndefined();
  });

  it('signs a free cached-input price apart from none', () => {
    const original = freeCacheMetadata();
    const wallet = new Wallet(Wallet.createRandom().privateKey);
    const signature = signData(wallet, encodeMetadataForSigning(original));
    expect(verifySignature(wallet.address.slice(2), signature, encodeMetadataForSigning(original))).toBe(true);
    // A copy that drops the 0 (billing cache hits at the input price) no longer verifies.
    const dropped = structuredClone(original);
    delete dropped.providers[0]!.servicePricing!['model-a']!.cachedInputUsdPerMillion;
    expect(verifySignature(wallet.address.slice(2), signature, encodeMetadataForSigning(dropped))).toBe(false);
    const droppedDefault = structuredClone(original);
    delete droppedDefault.providers[0]!.defaultPricing.cachedInputUsdPerMillion;
    expect(verifySignature(wallet.address.slice(2), signature, encodeMetadataForSigning(droppedDefault))).toBe(false);
  });

  for (const version of [12, 18, 19]) {
    it(`keeps the v${version} bytes and decoding, where 0 and none are one price`, () => {
      const older = getMetadataCodec(version).fromLatest(freeCacheMetadata());
      expect(older.version).toBe(version);
      const none = structuredClone(older);
      delete none.providers[0]!.defaultPricing.cachedInputUsdPerMillion;
      delete none.providers[0]!.servicePricing!['model-a']!.cachedInputUsdPerMillion;
      expect(encodeMetadataForSigning(older)).toEqual(encodeMetadataForSigning(none));
      const decoded = decodeMetadata(encodeMetadata(older));
      expect(decoded.providers[0]!.defaultPricing).not.toHaveProperty('cachedInputUsdPerMillion');
      expect(decoded.providers[0]!.servicePricing!['model-a']).not.toHaveProperty('cachedInputUsdPerMillion');
      expect(decoded.providers[0]!.servicePricing!['model-b']!.cachedInputUsdPerMillion).toBeCloseTo(0.05);
    });
  }

  it('refuses a flag a decoder cannot apply to a price', () => {
    const ctx = { version: 20, wideServiceCounts: true };
    const provider = (): ProviderAnnouncement => ({
      provider: 'openai', services: ['model-a'],
      defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 4, cachedInputUsdPerMillion: 0.1 },
      servicePricing: { 'model-a': { inputUsdPerMillion: 1, outputUsdPerMillion: 4 } },
      maxConcurrency: 1, currentLoad: 0,
    });
    const decode = (write: (writer: MetadataWriter) => void) => {
      const writer = new MetadataWriter();
      write(writer);
      const bytes = writer.finish();
      freeCachedInputField.decode(new MetadataReader(bytes, bytes.length), provider(), ctx);
    };
    expect(() => decode((w) => { w.u8(2); w.u16(0); })).toThrow(/Invalid free cached input flag/);
    // The default announces a cached-input price of its own.
    expect(() => decode((w) => { w.u8(1); w.u16(0); })).toThrow(/default price/);
    // A service without its own price, and one named twice.
    expect(() => decode((w) => { w.u8(0); w.u16(1); w.utf8('model-z'); })).toThrow(/model-z/);
    expect(() => decode((w) => { w.u8(0); w.u16(2); w.utf8('model-a'); w.utf8('model-a'); })).toThrow(/model-a/);
    expect(() => decode((w) => { w.u8(0); w.u16(1); w.utf8('model-a'); })).not.toThrow();
  });
});
