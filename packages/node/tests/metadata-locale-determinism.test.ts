import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { Wallet } from 'ethers';
import { encodeMetadataForSigning, getMetadataCodec, verifyAndDecodeMetadataBytes } from '../src/discovery/metadata-codec.js';
import { validateMetadata } from '../src/discovery/metadata-validator.js';
import { PeerAnnouncer } from '../src/discovery/announcer.js';
import { DEFAULT_LOOKUP_CONFIG, PeerLookup } from '../src/discovery/peer-lookup.js';
import { HttpMetadataResolver } from '../src/discovery/http-metadata-resolver.js';
import { DHTNode } from '../src/discovery/dht-node.js';
import { ConnectionManager, parseAcceptsBinaryMetadata } from '../src/p2p/connection-manager.js';
import { identityFromPrivateKeyHex, signData, verifySignature } from '../src/p2p/identity.js';
import { SellerRequestHandler } from '../src/seller-request-handler.js';
import { announcedPrice, computeOneOffChannelPlan } from '@antseed/protocol';
import { bytesToHex, hexToBytes } from '@antseed/protocol/signing';
import { estimateUnitRequestCost } from '@antseed/buyer-core';
import { toPeerId } from '../src/types/peer.js';
import type { PeerMetadata } from '../src/discovery/peer-metadata.js';

// Signed metadata service maps are ordered with the signing host's historical
// locale-sensitive `localeCompare` sort. Because that order changes with the
// host's ICU collation, a buyer re-encoding the JSON it received could build a
// signing body that is a byte permutation of the one the seller signed — same
// length, same bytes, different order — and reject otherwise valid signatures
// (issue #1678: a Windows host with Thai collation rejected every signature
// from a seller whose host collation matched code-unit order for these names).
//
// Sellers keep signing with the historical ordering, so existing signed bytes
// and legacy seller/buyer pairs are unchanged. Buyers now verify against both
// the historical ordering and a deterministic code-unit ordering of the same
// document; each candidate is a genuine ecrecover check against the expected
// peer identity.

// Synthetic service names whose code-unit and Thai-collation ordering differ.
// Code-unit: hyphen (0x2d) sorts before dot (0x2e) and uppercase before
// lowercase; the Thai collation ignores punctuation and orders digits before
// letters, flipping the pairs below.
const SERVICE_PRICING = {
  'test-1.1-alpha': { inputUsdPerMillion: 1.1, outputUsdPerMillion: 2.2, cachedInputUsdPerMillion: 0.1 },
  'test-1-beta': { inputUsdPerMillion: 1.2, outputUsdPerMillion: 2.4, cachedInputUsdPerMillion: 0.2 },
  'test-2.5-gamma': { inputUsdPerMillion: 2.5, outputUsdPerMillion: 5, cachedInputUsdPerMillion: 0.25 },
  'test-2-6-delta': { inputUsdPerMillion: 2.6, outputUsdPerMillion: 5.2, cachedInputUsdPerMillion: 0.26 },
  T1: { inputUsdPerMillion: 3, outputUsdPerMillion: 6, cachedInputUsdPerMillion: 0.3 },
  t1: { inputUsdPerMillion: 3.1, outputUsdPerMillion: 6.2, cachedInputUsdPerMillion: 0.31 },
};
const CODE_UNIT_ORDER = [
  'T1', 't1', 'test-1-beta', 'test-1.1-alpha', 'test-2-6-delta', 'test-2.5-gamma',
];
const CODE_UNIT_UNIT_BILLING_ORDER = ['test-1.1-alpha', 'test-2.5-gamma'];

function doc(version: number, peerId = 'ab'.repeat(20)): PeerMetadata {
  return {
    peerId,
    version,
    region: 'test-region-1',
    timestamp: 1_700_000_000_000,
    displayName: 'synthetic-test-seller',
    publicAddress: '203.0.113.10:16882',
    verifications: { domains: [{ domain: 'example.com', methods: ['dns-txt'] }] },
    capabilities: ['tcp-enc.v1', 'signed-sdp.v1'],
    onChainChannelCount: 12,
    onChainGhostCount: 3,
    providers: [{
      provider: 'example-provider',
      services: Object.keys(SERVICE_PRICING),
      maxConcurrency: 8,
      currentLoad: 2,
      defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.5 },
      servicePricing: SERVICE_PRICING,
      serviceCategories: {
        'test-1.1-alpha': ['chat'], 'test-1-beta': ['chat'],
        'test-2.5-gamma': ['coding'], 'test-2-6-delta': ['coding'],
      },
      serviceApiProtocols: Object.fromEntries(Object.keys(SERVICE_PRICING).map(k => [
        k,
        (k === 'test-1.1-alpha' || k === 'test-2.5-gamma')
          ? ['openai-chat-completions', 'openai-images']
          : ['openai-chat-completions'],
      ])),
      serviceUnitBillingModels: {
        'test-1.1-alpha': { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0.04 }] } },
        'test-2.5-gamma': { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0.02 }] } },
      },
    }],
    signature: '',
  } as unknown as PeerMetadata;
}

function loadFixture(version: 12 | 17): PeerMetadata {
  return JSON.parse(readFileSync(
    fileURLToPath(new URL(`./fixtures/metadata-locale-determinism-v${version}.json`, import.meta.url)),
    'utf8',
  )) as PeerMetadata;
}

function lookup(): PeerLookup {
  return new PeerLookup({
    ...DEFAULT_LOOKUP_CONFIG,
    dht: new DHTNode({ peerId: '00'.repeat(20), port: 0, bootstrapNodes: [] }),
  });
}

describe('signed service-map ordering', () => {
  for (const version of [12, 17] as const) {
    it(`writes code-unit order when the verifier requests it (v${version})`, () => {
      const body = encodeMetadataForSigning(doc(version), { serviceOrder: 'code-unit' });
      const decoded = getMetadataCodec(version).decode(
        (() => {
          const withSignature = new Uint8Array(body.length + 65);
          withSignature.set(body, 0);
          return withSignature;
        })(),
      );
      const provider = decoded.providers[0]!;
      expect(Object.keys(provider.servicePricing ?? {})).toEqual(CODE_UNIT_ORDER);
      expect(Object.keys(provider.serviceCategories ?? {}))
        .toEqual(CODE_UNIT_ORDER.filter(name => name !== 'T1' && name !== 't1'));
      expect(Object.keys(provider.serviceApiProtocols ?? {})).toEqual(CODE_UNIT_ORDER);
      expect(Object.keys(provider.serviceUnitBillingModels ?? {})).toEqual(CODE_UNIT_UNIT_BILLING_ORDER);
    });

    it(`keeps the historical host-localeCompare order by default (v${version})`, () => {
      const body = encodeMetadataForSigning(doc(version));
      const legacyOrder = Object.keys(SERVICE_PRICING).sort((a, b) => a.localeCompare(b));
      const decoded = getMetadataCodec(version).decode(
        (() => {
          const withSignature = new Uint8Array(body.length + 65);
          withSignature.set(body, 0);
          return withSignature;
        })(),
      );
      expect(Object.keys(decoded.providers[0]!.servicePricing ?? {})).toEqual(legacyOrder);
    });

    it(`re-encodes byte-identically after a JSON round-trip (v${version})`, () => {
      const metadata = doc(version);
      const signedBytes = encodeMetadataForSigning(metadata, { serviceOrder: 'code-unit' });
      const reserialized = JSON.parse(JSON.stringify(metadata)) as PeerMetadata;
      expect(encodeMetadataForSigning(reserialized, { serviceOrder: 'code-unit' })).toEqual(signedBytes);
    });
  }

  it('produces distinct legacy and code-unit bodies for collation-sensitive names', () => {
    const metadata = doc(17);
    const legacy = encodeMetadataForSigning(metadata);
    const canonical = encodeMetadataForSigning(metadata, { serviceOrder: 'code-unit' });
    expect(legacy.length).toBe(canonical.length);
    expect(Buffer.from(legacy).equals(Buffer.from(canonical))).toBe(false);
  });

  it('verifies a legacy same-locale signature', async () => {
    const wallet = new Wallet(Wallet.createRandom().privateKey);
    const metadata = doc(17, wallet.address.slice(2).toLowerCase());
    const signature = signData(wallet, encodeMetadataForSigning(metadata));
    metadata.signature = Buffer.from(signature).toString('hex');
    expect(verifySignature(metadata.peerId, signature, encodeMetadataForSigning(metadata))).toBe(true);
    expect(await lookup().verifyMetadataSignature(metadata)).toBe(true);
  });

  it('verifies a code-unit signature through the compatibility candidate', async () => {
    const wallet = new Wallet(Wallet.createRandom().privateKey);
    const metadata = doc(17, wallet.address.slice(2).toLowerCase());
    const signature = signData(wallet, encodeMetadataForSigning(metadata, { serviceOrder: 'code-unit' }));
    metadata.signature = Buffer.from(signature).toString('hex');
    expect(await lookup().verifyMetadataSignature(metadata)).toBe(true);
  });
});

describe('issue #1678 regression: synthetic seller fixtures verify', () => {
  for (const version of [12, 17] as const) {
    it(`verifies the synthetic v${version} seller response`, async () => {
      const metadata = loadFixture(version);
      expect(metadata.version).toBe(version);
      expect(metadata.peerId).toMatch(/^[0-9a-f]{40}$/);
      expect(validateMetadata(metadata)).toEqual([]);
      expect(await lookup().verifyMetadataSignature(metadata)).toBe(true);
    });

    it(`rejects tampered v${version} bodies and signatures`, () => {
      const metadata = loadFixture(version);
      const body = encodeMetadataForSigning(metadata);
      const flippedBody = Uint8Array.from(body);
      flippedBody[flippedBody.length - 1] ^= 0x01;
      expect(verifySignature(metadata.peerId, hexToBytes(metadata.signature!), flippedBody)).toBe(false);
      const badSignature = Uint8Array.from(hexToBytes(metadata.signature!));
      badSignature[0] ^= 0x01;
      expect(verifySignature(metadata.peerId, badSignature, body)).toBe(false);
    });

    it(`rejects a v${version} document whose peer identity does not match the signature`, async () => {
      const metadata = loadFixture(version);
      const misattributed = { ...metadata, peerId: 'cd'.repeat(20) };
      expect(await lookup().verifyMetadataSignature(misattributed)).toBe(false);
    });
  }
});

describe('cross-locale seller-to-relay binary metadata', () => {
  it('verifies seller-supplied wire bytes across English seller and Swedish relay collations', async () => {
    const enCollator = new Intl.Collator('en-US');
    const svCollator = new Intl.Collator('sv-SE');
    const wallet = new Wallet(Wallet.createRandom().privateKey);
    const peerId = toPeerId(wallet.address.slice(2).toLowerCase());

    const unsigned: PeerMetadata = {
      peerId,
      version: 12,
      region: 'us-east-1',
      timestamp: Date.now(),
      providers: [{
        provider: 'openai',
        services: ['model-a', 'model-ä', 'model-z'],
        defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
        // Deliberately non-sorted insertion order so only the seller's en-US binary bytes verify under sv-SE.
        servicePricing: {
          'model-z': { inputUsdPerMillion: 3, outputUsdPerMillion: 4 },
          'model-a': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
          'model-ä': { inputUsdPerMillion: 5, outputUsdPerMillion: 6 },
        },
        maxConcurrency: 4,
        currentLoad: 0,
      }],
      signature: '',
    };

    const manager = new ConnectionManager();
    const localeSpy = vi.spyOn(String.prototype, 'localeCompare').mockImplementation(function (this: string, other: string) {
      return enCollator.compare(this, other);
    });
    try {
      const signedBody = encodeMetadataForSigning(unsigned);
      const signedMetadata: PeerMetadata = {
        ...unsigned,
        signature: bytesToHex(signData(wallet, signedBody)),
      };
      manager.setMetadataProvider(() => signedMetadata);
      await manager.startListening({ peerId, host: '127.0.0.1', port: 0 });
      const port = manager.getListeningPort()!;

      // Fetcher/relay opts into binary wire bytes and runs under Swedish collation (model-a, model-z, model-ä).
      const resolver = new HttpMetadataResolver({ preferBinary: true });
      // Seller builds binary bytes using its own locale (en-US) on the first binary request, cached per signature.
      const resolved = await resolver.resolveRaw({ host: '127.0.0.1', port });
      expect(resolved?.rawBytes).toBeInstanceOf(Uint8Array);

      // Now verify under Swedish collation where neither sv-SE nor code-unit matches en-US's (model-a, model-ä, model-z).
      localeSpy.mockImplementation(function (this: string, other: string) {
        return svCollator.compare(this, other);
      });
      const peerLookup = new PeerLookup({
        ...DEFAULT_LOOKUP_CONFIG,
        dht: new DHTNode({ peerId: '00'.repeat(20), port: 0, bootstrapNodes: [] }),
        metadataResolver: {
          resolve: async () => resolved!.metadata,
          resolveRaw: async () => resolved,
        },
      });
      // Internal _validateResolvedMetadata via findPeers-equivalent lookup using resolveRaw:
      const result = await (peerLookup as unknown as {
        _resolveSinglePeer(peer: { host: string; port: number }): Promise<{ metadata: PeerMetadata; signedMetadataBytes?: Uint8Array } | null>;
      })._resolveSinglePeer({ host: '127.0.0.1', port });

      expect(result).not.toBeNull();
      expect(result?.metadata.peerId).toBe(peerId);
      expect(result?.signedMetadataBytes).toBe(resolved!.rawBytes);
      expect(verifyAndDecodeMetadataBytes(result!.signedMetadataBytes!)?.peerId).toBe(peerId);
    } finally {
      localeSpy.mockRestore();
      await manager.stopListening();
    }
  });

  it('preserves exact paid-video one-off payment plans across native default JSON and opt-in binary discovery', async () => {
    const wallet = new Wallet(Wallet.createRandom().privateKey);
    const peerId = toPeerId(wallet.address.slice(2).toLowerCase());
    const firstSignCap = 5_000_000n;
    const thresholdBps = 2_000n;

    const makeVideoMetadata = (priceUsd: number): PeerMetadata => {
      const unsigned: PeerMetadata = {
        peerId,
        version: 20,
        region: 'us-east-1',
        timestamp: Date.now(),
        providers: [{
          provider: 'video-provider',
          services: ['veo-3'],
          defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
          serviceApiProtocols: { 'veo-3': ['venice-video'] },
          serviceUnitBillingModels: {
            'veo-3': {
              'venice-video': {
                version: 1,
                components: [{ unit: 'video_generations', priceUsd }],
              },
            },
          },
          maxConcurrency: 4,
          currentLoad: 0,
        }],
        signature: '',
      };
      return {
        ...unsigned,
        signature: bytesToHex(signData(wallet, encodeMetadataForSigning(unsigned))),
      };
    };

    const billingContext = {
      sellerPeerId: peerId,
      provider: 'video-provider',
      service: 'veo-3',
      serviceApiProtocol: 'venice-video' as const,
    };
    const billingUsage = { units: { video_generations: 1 } };

    const manager = new ConnectionManager();
    await manager.startListening({ peerId, host: '127.0.0.1', port: 0 });
    const port = manager.getListeningPort()!;
    try {
      // 1. Sub-micro-USDC precision price ($1.23456749 -> 1,234,567 micro-USDC; float32 rounds to $1.2345675 -> 1,234,568).
      const highPrecisionMeta = makeVideoMetadata(1.23456749);
      const sellerModel = highPrecisionMeta.providers[0]!.serviceUnitBillingModels!['veo-3']!['venice-video']!;
      const sellerCost = estimateUnitRequestCost(sellerModel, billingContext, billingUsage);
      expect(sellerCost).toBe(1_234_567n);
      const sellerPlan = computeOneOffChannelPlan(sellerCost, firstSignCap, thresholdBps);

      manager.setMetadataProvider(() => highPrecisionMeta);

      // Default native discovery requests JSON and preserves the exact micro-USDC plan.
      const nativeResolver = new HttpMetadataResolver();
      const nativeResolved = await nativeResolver.resolveRaw({ host: '127.0.0.1', port });
      expect(nativeResolved?.rawBytes).toBeUndefined();
      const nativeModel = nativeResolved!.metadata.providers[0]!.serviceUnitBillingModels!['veo-3']!['venice-video']!;
      expect(computeOneOffChannelPlan(estimateUnitRequestCost(nativeModel, billingContext, billingUsage), firstSignCap, thresholdBps))
        .toEqual(sellerPlan);

      // Even opt-in binary discovery falls back to JSON rather than serving a lossy float32 price.
      const binaryResolver = new HttpMetadataResolver({ preferBinary: true });
      const binaryResolved = await binaryResolver.resolveRaw({ host: '127.0.0.1', port });
      expect(binaryResolved?.rawBytes).toBeUndefined();
      const binaryModel = binaryResolved!.metadata.providers[0]!.serviceUnitBillingModels!['veo-3']!['venice-video']!;
      expect(computeOneOffChannelPlan(estimateUnitRequestCost(binaryModel, billingContext, billingUsage), firstSignCap, thresholdBps))
        .toEqual(sellerPlan);

      // PeerLookup preserves the exact JSON price for native buyers AND omits lossy reconstructed bytes.
      const dht = new DHTNode({ peerId: '00'.repeat(20), port: 0, bootstrapNodes: [] });
      vi.spyOn(dht, 'lookup').mockResolvedValue([{ host: '127.0.0.1', port }]);
      const precisionLookup = new PeerLookup({
        ...DEFAULT_LOOKUP_CONFIG,
        dht,
        metadataResolver: binaryResolver,
      });
      const [highPrecisionResult] = await precisionLookup.findByPeerId(peerId);
      expect(highPrecisionResult).toBeDefined();
      expect(highPrecisionResult!.signedMetadataBytes).toBeUndefined();
      const lookupModel = highPrecisionResult!.metadata.providers[0]!.serviceUnitBillingModels!['veo-3']!['venice-video']!;
      expect(computeOneOffChannelPlan(estimateUnitRequestCost(lookupModel, billingContext, billingUsage), firstSignCap, thresholdBps))
        .toEqual(sellerPlan);

      // 2. Float32-exact price ($0.25) serves binary cleanly to opt-in callers and yields the exact same plan.
      const exactFloatMeta = makeVideoMetadata(0.25);
      const exactCost = estimateUnitRequestCost(
        exactFloatMeta.providers[0]!.serviceUnitBillingModels!['veo-3']!['venice-video']!,
        billingContext,
        billingUsage,
      );
      const exactPlan = computeOneOffChannelPlan(exactCost, firstSignCap, thresholdBps);
      manager.setMetadataProvider(() => exactFloatMeta);
      const exactBinaryResolved = await binaryResolver.resolveRaw({ host: '127.0.0.1', port });
      expect(exactBinaryResolved?.rawBytes).toBeInstanceOf(Uint8Array);
      const exactBinaryModel = exactBinaryResolved!.metadata.providers[0]!.serviceUnitBillingModels!['veo-3']!['venice-video']!;
      expect(computeOneOffChannelPlan(estimateUnitRequestCost(exactBinaryModel, billingContext, billingUsage), firstSignCap, thresholdBps))
        .toEqual(exactPlan);
      const [exactLookupResult] = await precisionLookup.findByPeerId(peerId);
      expect(exactLookupResult?.signedMetadataBytes).toBeInstanceOf(Uint8Array);

      // 3. Manually constructed un-normalized token rate ($49.999999 -> float32 rounds to $50)
      //    declines binary on ConnectionManager, preserves exact JSON, and omits lossy bytes in PeerLookup.
      const lossyTokenUnsigned: PeerMetadata = {
        peerId,
        version: 20,
        region: 'us-east-1',
        timestamp: Date.now(),
        providers: [{
          provider: 'openai',
          services: ['gpt-4o'],
          defaultPricing: { inputUsdPerMillion: 49.999999, outputUsdPerMillion: 2 },
          servicePricing: {
            'gpt-4o': { inputUsdPerMillion: 49.999999, outputUsdPerMillion: 2 },
          },
          maxConcurrency: 4,
          currentLoad: 0,
        }],
        signature: '',
      };
      const lossyTokenMeta: PeerMetadata = {
        ...lossyTokenUnsigned,
        signature: bytesToHex(signData(wallet, encodeMetadataForSigning(lossyTokenUnsigned))),
      };
      manager.setMetadataProvider(() => lossyTokenMeta);
      const tokenResolved = await binaryResolver.resolveRaw({ host: '127.0.0.1', port });
      expect(tokenResolved?.rawBytes).toBeUndefined();
      expect(tokenResolved?.metadata.providers[0]?.defaultPricing.inputUsdPerMillion).toBe(49.999999);
      const [tokenLookupResult] = await precisionLookup.findByPeerId(peerId);
      expect(tokenLookupResult?.signedMetadataBytes).toBeUndefined();
      expect(tokenLookupResult?.metadata.providers[0]?.defaultPricing.inputUsdPerMillion).toBe(49.999999);
    } finally {
      await manager.stopListening();
    }
  });

  it('normalizes seller announcements and seller billing onto canonical announcedPrice end-to-end', async () => {
    const identity = identityFromPrivateKeyHex('44'.repeat(32));
    const dht = new DHTNode({ peerId: identity.peerId, port: 0, bootstrapNodes: [] });
    vi.spyOn(dht, 'announce').mockResolvedValue();

    const rawPriceUsd = 1.23456749;
    const rawTokenRate = 49.999999;
    const canonicalUnitPrice = announcedPrice(rawPriceUsd);
    const canonicalTokenRate = announcedPrice(rawTokenRate);
    const pricingEntry = {
      defaults: { inputUsdPerMillion: rawTokenRate, outputUsdPerMillion: 2 },
      services: { 'veo-3': { inputUsdPerMillion: rawTokenRate, outputUsdPerMillion: 2 } },
    };
    const unitBillingModels = {
      'veo-3': {
        'venice-video': {
          version: 1 as const,
          components: [{ unit: 'video_generations' as const, priceUsd: rawPriceUsd }],
        },
      },
    };

    const announcer = new PeerAnnouncer({
      identity,
      dht,
      providers: [{
        provider: 'video-provider',
        services: ['veo-3'],
        serviceApiProtocols: { 'veo-3': ['venice-video'] },
        serviceUnitBillingModels: unitBillingModels,
        maxConcurrency: 4,
        pricing: pricingEntry,
      }],
      region: 'us-east-1',
      pricing: new Map([['video-provider', pricingEntry]]),
      offerings: [{
        capability: 'inference',
        name: 'video-batch',
        description: 'batch video',
        pricing: { unit: 'request', pricePerUnit: rawPriceUsd, currency: 'USD' },
      }],
      reannounceIntervalMs: 60_000,
      signalingPort: 6882,
    });
    await announcer.announce();

    const announced = announcer.getLatestMetadata()!;
    expect(announced.providers[0]!.defaultPricing.inputUsdPerMillion).toBe(canonicalTokenRate);
    expect(announced.providers[0]!.servicePricing!['veo-3']!.inputUsdPerMillion).toBe(canonicalTokenRate);
    expect(announced.providers[0]!.serviceUnitBillingModels!['veo-3']!['venice-video']!.components[0]!.priceUsd)
      .toBe(canonicalUnitPrice);
    expect(announced.offerings?.[0]?.pricing.pricePerUnit).toBe(canonicalUnitPrice);

    // SellerRequestHandler bills using the exact same canonical announcedPrice values.
    const mockProvider = {
      name: 'video-provider',
      services: ['veo-3'],
      pricing: pricingEntry,
      serviceApiProtocols: { 'veo-3': ['venice-video' as const] },
      serviceUnitBillingModels: unitBillingModels,
      maxConcurrency: 4,
      handleRequest: vi.fn(),
      getCapacity: () => ({ current: 0, max: 4 }),
    };
    const handler = new SellerRequestHandler({
      identity,
      providers: [mockProvider],
      sellerPaymentManager: null,
      sessionTracker: null,
      channelsClient: null,
      announcer,
      emit: () => true,
    });
    const billingContext = {
      sellerPeerId: identity.peerId,
      provider: 'video-provider',
      service: 'veo-3',
      serviceApiProtocol: 'venice-video' as const,
    };
    const sellerModel = handler.resolveProviderUnitBillingModel(mockProvider, billingContext)!;
    const sellerPricing = handler.resolveProviderPricing(mockProvider, {
      requestId: 'req-1',
      method: 'POST',
      path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({ model: 'veo-3' })),
    });
    expect(sellerPricing.inputUsdPerMillion).toBe(canonicalTokenRate);
    expect(sellerModel.components[0]!.priceUsd).toBe(canonicalUnitPrice);

    // Binary metadata delivery succeeds cleanly and yields the exact same one-off channel plan.
    const manager = new ConnectionManager();
    manager.setMetadataProvider((version) => announcer.getMetadataForVersion(version));
    await manager.startListening({ peerId: identity.peerId, host: '127.0.0.1', port: 0 });
    try {
      const resolver = new HttpMetadataResolver({ preferBinary: true });
      const resolved = await resolver.resolveRaw({ host: '127.0.0.1', port: manager.getListeningPort()! });
      expect(resolved?.rawBytes).toBeInstanceOf(Uint8Array);
      const verified = verifyAndDecodeMetadataBytes(resolved!.rawBytes!)!;
      const buyerModel = verified.providers[0]!.serviceUnitBillingModels!['veo-3']!['venice-video']!;
      const usage = { units: { video_generations: 1 } };
      const sellerCost = estimateUnitRequestCost(sellerModel, billingContext, usage);
      const buyerCost = estimateUnitRequestCost(buyerModel, billingContext, usage);
      expect(sellerCost).toBe(1_234_568n);
      expect(buyerCost).toBe(sellerCost);
      expect(computeOneOffChannelPlan(buyerCost, 5_000_000n, 2_000n))
        .toEqual(computeOneOffChannelPlan(sellerCost, 5_000_000n, 2_000n));
    } finally {
      await manager.stopListening();
    }
  });

  it('falls back cleanly to JSON when a custom metadata provider returns a non-wire-shaped object on binary request', async () => {
    const wallet = new Wallet(Wallet.createRandom().privateKey);
    const peerId = toPeerId(wallet.address.slice(2).toLowerCase());
    const customDoc = {
      peerId,
      signature: 'a'.repeat(130),
      providers: [null],
      customField: 'json-only',
    };
    const manager = new ConnectionManager();
    manager.setMetadataProvider(() => customDoc);
    await manager.startListening({ peerId, host: '127.0.0.1', port: 0 });
    const port = manager.getListeningPort()!;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/metadata`, {
        headers: { accept: 'application/octet-stream, application/json' },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('application/json');
      expect(await res.json()).toEqual(customDoc);
    } finally {
      await manager.stopListening();
    }
  });

  it('keeps sellers with maxConcurrency >= 65536 discoverable by falling back from lossy u16 binary to JSON', async () => {
    const wallet = new Wallet(Wallet.createRandom().privateKey);
    const peerId = toPeerId(wallet.address.slice(2).toLowerCase());
    const unsigned: PeerMetadata = {
      peerId,
      version: 20,
      region: 'us-east-1',
      timestamp: Date.now(),
      providers: [{
        provider: 'openai',
        services: ['gpt-4o'],
        defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
        maxConcurrency: 65536,
        currentLoad: 0,
      }],
      signature: '',
    };
    const signed: PeerMetadata = {
      ...unsigned,
      signature: bytesToHex(signData(wallet, encodeMetadataForSigning(unsigned))),
    };

    const manager = new ConnectionManager();
    manager.setMetadataProvider(() => signed);
    await manager.startListening({ peerId, host: '127.0.0.1', port: 0 });
    const port = manager.getListeningPort()!;
    try {
      const resolver = new HttpMetadataResolver({ preferBinary: true });
      const resolved = await resolver.resolveRaw({ host: '127.0.0.1', port });
      expect(resolved).not.toBeNull();
      // Must serve JSON rather than u16-wrapped binary (where 65536 becomes 0 and fails validation).
      expect(resolved?.rawBytes).toBeUndefined();
      expect(resolved?.metadata.providers[0]?.maxConcurrency).toBe(65536);

      const peerLookup = new PeerLookup({
        ...DEFAULT_LOOKUP_CONFIG,
        dht: new DHTNode({ peerId: '00'.repeat(20), port: 0, bootstrapNodes: [] }),
        metadataResolver: resolver,
      });
      const result = await (peerLookup as unknown as {
        _resolveSinglePeer(peer: { host: string; port: number }): Promise<{ metadata: PeerMetadata } | null>;
      })._resolveSinglePeer({ host: '127.0.0.1', port });
      expect(result?.metadata.peerId).toBe(peerId);
      expect(result?.metadata.providers[0]?.maxConcurrency).toBe(65536);
    } finally {
      await manager.stopListening();
    }
  });

  it('honors Accept q=0 binary opt-outs and sets Vary headers on metadata responses', async () => {
    expect(parseAcceptsBinaryMetadata(Buffer.from('Accept: application/octet-stream\r\n\r\n'))).toBe(true);
    expect(parseAcceptsBinaryMetadata(Buffer.from('Accept: application/json, application/octet-stream;q=0.5\r\n\r\n'))).toBe(true);
    expect(parseAcceptsBinaryMetadata(Buffer.from('Accept: application/json, application/octet-stream;q=0\r\n\r\n'))).toBe(false);
    expect(parseAcceptsBinaryMetadata(Buffer.from('Accept: application/octet-stream; q=0.000\r\n\r\n'))).toBe(false);
    expect(parseAcceptsBinaryMetadata(Buffer.from('Accept: application/octet-stream-custom\r\n\r\n'))).toBe(false);
    expect(parseAcceptsBinaryMetadata(Buffer.from('Accept: */*\r\n\r\n'))).toBe(false);

    const wallet = new Wallet(Wallet.createRandom().privateKey);
    const peerId = toPeerId(wallet.address.slice(2).toLowerCase());
    const unsigned: PeerMetadata = {
      peerId,
      version: 20,
      region: 'us-east-1',
      timestamp: Date.now(),
      providers: [{
        provider: 'openai',
        services: ['gpt-4o'],
        defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
        maxConcurrency: 4,
        currentLoad: 0,
      }],
      signature: '',
    };
    const signed: PeerMetadata = {
      ...unsigned,
      signature: bytesToHex(signData(wallet, encodeMetadataForSigning(unsigned))),
    };

    const manager = new ConnectionManager();
    manager.setMetadataProvider(() => signed);
    await manager.startListening({ peerId, host: '127.0.0.1', port: 0 });
    const port = manager.getListeningPort()!;
    try {
      const optOutRes = await fetch(`http://127.0.0.1:${port}/metadata`, {
        headers: { accept: 'application/json, application/octet-stream;q=0' },
      });
      expect(optOutRes.status).toBe(200);
      expect(optOutRes.headers.get('content-type')).toBe('application/json');
      expect(optOutRes.headers.get('vary')).toBe('Accept, X-Antseed-Metadata-Version');
      expect(((await optOutRes.json()) as PeerMetadata).peerId).toBe(peerId);

      const optInRes = await fetch(`http://127.0.0.1:${port}/metadata`, {
        headers: { accept: 'application/octet-stream, application/json' },
      });
      expect(optInRes.status).toBe(200);
      expect(optInRes.headers.get('content-type')).toBe('application/octet-stream');
      expect(optInRes.headers.get('vary')).toBe('Accept, X-Antseed-Metadata-Version');
      const binBytes = new Uint8Array(await optInRes.arrayBuffer());
      expect(verifyAndDecodeMetadataBytes(binBytes)?.peerId).toBe(peerId);
    } finally {
      await manager.stopListening();
    }
  });
});
