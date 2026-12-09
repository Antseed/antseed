import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decodeMetadata, encodeMetadata, encodeMetadataForSigning, getMetadataCodec, SERVED_METADATA_VERSIONS } from '../src/discovery/metadata-codec.js';
import { MAX_SERVICE_NAME_LENGTH, validateMetadata } from '../src/discovery/metadata-validator.js';
import type { PeerMetadata, ProviderAnnouncement } from '../src/discovery/peer-metadata.js';
import { normalizedServicePricing } from '../src/discovery/announcer.js';
import { withoutExtendedTokenPricing } from '../src/discovery/metadata-codec.js';
import { MAX_TOKEN_PRICING_EXT_SERVICE_NAME_BYTES } from '../src/discovery/metadata/fields/service-token-pricing-ext.js';
import { MetadataWriter } from '../src/discovery/metadata/wire.js';

// Every field each version knows. The v10-v12 hashes are of the bytes the
// codec signed before it was split into per-version files, v13's of the bytes
// it signed when v14 was added, v14's of the bytes it signed before v15 (speech)
// was added, v15's of the bytes it signed when v15 was added, and v16-v18's of
// the bytes they signed when v19 (reasoning efforts) was added, and v19's of the
// bytes it signed when v20 (extended token pricing) was added: buyers verify
// those exact bytes, so they must never change.
const fixture = (version: number): PeerMetadata => {
  const metadata = {
    peerId: "ab".repeat(20), version: 12, region: "eu-west-1", timestamp: 1_700_000_000_000,
    displayName: "Seller Ü", publicAddress: "1.2.3.4:6882", sellerContract: "cd".repeat(20),
    capabilities: ["tcp-enc.v1", "signed-sdp.v1"],
    onChainChannelCount: 12, onChainGhostCount: 3,
    verifications: { domains: [{ domain: "example.com", methods: ["dns-txt"] }], github: [{ username: "foo", repository: "bar" }] },
    offerings: [{ capability: "inference", name: "x", description: "d", services: ["m1"], pricing: { unit: "token", pricePerUnit: 1.5, currency: "USD" } }],
    providers: [{
      provider: "openai", services: ["m1", "m2", "vid", "img"],
      defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.5 },
      servicePricing: { m2: { inputUsdPerMillion: 3, outputUsdPerMillion: 4, cachedInputUsdPerMillion: 1 } },
      serviceCategories: { m1: ["coding", "chat"], m2: ["privacy"] },
      serviceApiProtocols: { m1: ["openai-chat-completions", "anthropic-messages"], img: ["openai-images"] },
      serviceUnitBillingModels: { img: { "openai-images": { version: 1, components: [{ unit: "output_images", priceUsd: 0.04 }] } } },
      serviceCapabilities: { m1: { contextWindow: 200000, maxOutputTokens: 8000, inputs: ["text", "image"], reasoning: true, toolUse: true, structuredOutput: false, supportedParameters: ["seed"] },
        vid: { video: { durationsSeconds: [5, 10], resolutions: ["720p"], aspectRatios: ["16:9"], audio: true } } },
      maxConcurrency: 8, currentLoad: 2,
    }, { provider: "anthropic", services: [], defaultPricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }, maxConcurrency: 1, currentLoad: 0 }],
    signature: "",
  } as any;
  metadata.version = version;
  if (version >= 13) {
    metadata.providers[0].serviceHealth = {
      m1: { status: "failing", checkedAt: 1_700_000_000_000, source: "probe", failingSince: 1_699_999_000_000, consecutiveFailures: 3, reason: "timeout", httpStatus: 504 },
      m2: { status: "healthy", checkedAt: 1_700_000_000_000, source: "traffic" },
    };
  }
  if (version >= 14) {
    metadata.providers[0].servicePerformance = {
      m1: { requests: 312, successRate: 0.97, firstTokenMsP50: 420, firstTokenMsP90: 900, tokensPerSecondP50: 78 },
    };
  }
  if (version >= 15) {
    const provider = metadata.providers[0];
    provider.services = [...provider.services, "tts"];
    provider.serviceApiProtocols = { ...provider.serviceApiProtocols, tts: ["openai-audio-speech"] };
    provider.serviceUnitBillingModels = {
      ...provider.serviceUnitBillingModels,
      tts: { "openai-audio-speech": { version: 1, components: [{ unit: "input_characters", priceUsd: 0.0000625 }] } },
    };
    provider.serviceCapabilities = {
      ...provider.serviceCapabilities,
      tts: { inputs: ["text"], outputs: ["audio"], speech: { voices: ["af_sky", "am_adam"], formats: ["mp3", "wav"], customVoices: false } },
    };
  }
  if (version >= 19) {
    metadata.providers[0].serviceCapabilities.m1.reasoningEfforts = ["medium", "high", "low"];
    metadata.providers[0].serviceCapabilities.m2 = { reasoning: true, reasoningEfforts: [] };
  }
  if (version >= 20) {
    metadata.providers[0].servicePricing.m2 = {
      ...metadata.providers[0].servicePricing.m2,
      cacheWriteUsdPerMillion: 3.75,
      contextTiers: [
        { aboveInputTokens: 200_000, inputUsdPerMillion: 6, outputUsdPerMillion: 8, cachedInputUsdPerMillion: 2 },
        { aboveInputTokens: 1_000_000, inputUsdPerMillion: 12, outputUsdPerMillion: 16, cacheWriteUsdPerMillion: 15 },
      ],
    };
  }
  if (version < 12) {
    metadata.providers = metadata.providers.map((provider: any) => {
      const { serviceCapabilities: _capabilities, ...rest } = provider;
      if (version < 11) delete rest.serviceUnitBillingModels;
      return rest;
    });
  }
  return metadata as PeerMetadata;
};

const GOLDEN_SHA256: Record<number, string> = {
  10: '27b3c5f031f632d8a6eef35c00bd70dcc7dbdc0adbff17f55a956c5a790ed252',
  11: '8bd42ef2d8fd886b718c42800ef0573c63230cff0a111573db1945ea43f96bb2',
  12: 'a5dbd0ef1380cfe1bd9ed16586540de4600c41039d3eb0e76b9758211b084a3d',
  13: '45e7d04a3a58a03f9781c393002828b8064434c7e741de5eb25896488ebab271',
  14: 'd48dc14ae24fb892f42f8110f570b95dbd2e01280e1e3fef77d372b39926883b',
  15: 'cab523457500cbb9d3967bc65d5a69bf609767aa6987cc853141c62cffe87bfa',
  16: '6ebdd60ba436f239f101614f2b49edf1f1327637840d04902c8066c0b75ac0f0',
  17: '625ea49bf482f02259ec87e5a9fc5d9201dc8161f402465f81216baa3f7f6efe',
  18: 'c1d6da3bd6d583d2c1e5546faad13af66e91ef8380df9d1291c2066199fd18a6',
  19: '6f878eb25c152a3a8cf16e618334f8e250310caf01c3c5f7114ce932fc47916b',
  20: 'cc7ef0bcf44d4859fd24706396ad3045f6be2111a7a0c8f26612c15c1cb96163',
};

describe('metadata signing bytes', () => {
  for (const [version, hash] of Object.entries(GOLDEN_SHA256)) {
    it(`keeps the v${version} signed bytes`, () => {
      expect(createHash('sha256').update(encodeMetadataForSigning(fixture(Number(version)))).digest('hex')).toBe(hash);
    });
  }

  it('serves old buyers a v12 document without failing services, still listing a wildcard provider', () => {
    const latest = fixture(13);
    latest.providers[0]!.serviceHealth = { m1: { status: 'failing', reason: 'timeout' }, m2: { status: 'healthy' } };
    latest.providers[1]!.serviceHealth = undefined;
    const legacy = getMetadataCodec(12).fromLatest(latest);
    expect(legacy.providers.map((provider) => [provider.provider, provider.services])).toEqual([
      ['openai', ['m2', 'vid', 'img']],
      ['anthropic', []],
    ]);
    expect(legacy.providers[0]!.serviceHealth).toBeUndefined();
  });

  // Every version a seller serves, built from one newest document that uses
  // every field, protocol and unit: each must pass its own version's checks
  // and survive its own codec unchanged.
  for (const version of SERVED_METADATA_VERSIONS) {
    it(`builds a valid v${version} document from the newest metadata`, () => {
      const latest = { ...fixture(15), signature: 'ab'.repeat(65) };
      latest.providers = [...latest.providers, {
        // A wildcard provider that describes a speech service and a chat one.
        provider: 'wild', services: [], defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
        serviceApiProtocols: { chat: ['openai-chat-completions'], voice: ['openai-audio-speech'] },
        serviceUnitBillingModels: { voice: { 'openai-audio-speech': { version: 1, components: [{ unit: 'input_characters', priceUsd: 0.00001 }] } } },
        serviceCapabilities: { voice: { speech: { voices: ['alloy'] } } },
        maxConcurrency: 1, currentLoad: 0,
      }];
      expect(validateMetadata(latest)).toEqual([]);
      const document = getMetadataCodec(version).fromLatest(latest);
      expect(document.version).toBe(version);
      expect(validateMetadata(document)).toEqual([]);
      const decoded = decodeMetadata(encodeMetadata(document));
      expect(decoded.version).toBe(version);
      expect(encodeMetadataForSigning(decoded)).toEqual(encodeMetadataForSigning(document));
      const speech = document.providers.some((provider) =>
        Object.values(provider.serviceApiProtocols ?? {}).some((protocols) => protocols.includes('openai-audio-speech')));
      expect(speech).toBe(version >= 15);
      expect(document.providers.find((provider) => provider.provider === 'wild')?.services).toEqual([]);
    });
  }

  it('round-trips service names that collide with Object.prototype', () => {
    const latest = fixture(13);
    const odd = JSON.parse('{"__proto__": {"status": "failing", "reason": "timeout"}, "constructor": {"status": "healthy"}}');
    latest.providers[0]!.services = [...latest.providers[0]!.services, '__proto__', 'constructor'];
    latest.providers[0]!.serviceHealth = odd;
    latest.signature = 'ab'.repeat(65);
    const bytes = encodeMetadataForSigning(latest);
    const decoded = decodeMetadata(encodeMetadata(latest));
    expect(Object.keys(decoded.providers[0]!.serviceHealth ?? {})).toEqual(['__proto__', 'constructor']);
    expect(encodeMetadataForSigning(decoded)).toEqual(bytes);
  });
});

describe('metadata v20: extended token pricing', () => {
  const signed = (metadata: PeerMetadata): PeerMetadata => ({ ...metadata, signature: 'ab'.repeat(65) });

  it('round-trips cache-write prices and context tiers', () => {
    const source = signed(fixture(20));
    expect(validateMetadata(source)).toEqual([]);
    const decoded = decodeMetadata(encodeMetadata(source));
    expect(decoded.providers[0]!.servicePricing).toEqual(source.providers[0]!.servicePricing);
    expect(encodeMetadataForSigning(decoded)).toEqual(encodeMetadataForSigning(source));
  });

  it('leaves an extended service, with every entry for it, out of v19 and keeps the rest', () => {
    const latest = signed(fixture(20));
    const v19 = getMetadataCodec(19).fromLatest(latest);
    const provider = v19.providers[0]!;
    expect(provider.services).toEqual(['m1', 'vid', 'img', 'tts']);
    expect(provider.servicePricing).toBeUndefined();
    expect(provider.serviceCategories).toEqual({ m1: ['coding', 'chat'] });
    expect(provider.serviceHealth).toEqual({ m1: latest.providers[0]!.serviceHealth!.m1 });
    expect(Object.keys(provider.serviceCapabilities ?? {})).not.toContain('m2');
    expect(validateMetadata(signed(v19))).toEqual([]);
    const v20 = getMetadataCodec(20).fromLatest(latest);
    expect(v20.providers[0]!.services).toContain('m2');
    expect(v20.providers[0]!.servicePricing?.m2?.contextTiers).toHaveLength(2);
  });

  it('keeps a service whose cache-write price is its input price in v19', () => {
    const latest = signed(fixture(19));
    latest.providers[0]!.servicePricing = { m2: { inputUsdPerMillion: 3, outputUsdPerMillion: 4, cacheWriteUsdPerMillion: 3 } };
    expect(getMetadataCodec(19).fromLatest(latest).providers[0]!.services).toContain('m2');
    // The announcer normalises it away, so v20 carries no extension for it either.
    const normalized = normalizedServicePricing('openai', ['m2'], { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: latest.providers[0]!.servicePricing });
    expect(normalized).toEqual({ m2: { inputUsdPerMillion: 3, outputUsdPerMillion: 4 } });
  });

  it('withoutExtendedTokenPricing drops extended services and a provider left with none', () => {
    const latest = signed(fixture(20));
    latest.providers = [...latest.providers, {
      provider: 'only-tiers', services: ['big'], defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
      servicePricing: { big: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, contextTiers: [{ aboveInputTokens: 10, inputUsdPerMillion: 2, outputUsdPerMillion: 4 }] } },
      maxConcurrency: 1, currentLoad: 0,
    }];
    const stripped = withoutExtendedTokenPricing(latest);
    expect(stripped.providers.map((provider) => provider.provider)).toEqual(['openai', 'anthropic']);
    expect(stripped.providers[0]!.services).not.toContain('m2');
    expect(stripped.version).toBe(20);
  });

  describe('refuses extensions on a wildcard or unlisted service (D11) and on a free base (D12)', () => {
    const tiers = [{ aboveInputTokens: 1000, inputUsdPerMillion: 2, outputUsdPerMillion: 4 }];
    const cases: Array<[string, ProviderAnnouncement]> = [
      ['a wildcard provider', {
        provider: 'p', services: [], defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
        servicePricing: { m: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, contextTiers: tiers } }, maxConcurrency: 1, currentLoad: 0,
      }],
      ['an unlisted service', {
        provider: 'p', services: ['other'], defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
        servicePricing: { m: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cacheWriteUsdPerMillion: 1.25 } }, maxConcurrency: 1, currentLoad: 0,
      }],
      ['a free base price', {
        provider: 'p', services: ['m'], defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
        servicePricing: { m: { inputUsdPerMillion: 0, outputUsdPerMillion: 0, contextTiers: tiers } }, maxConcurrency: 1, currentLoad: 0,
      }],
    ];
    for (const [name, provider] of cases) {
      it(`${name}: announcer and validateMetadata`, () => {
        expect(() => normalizedServicePricing(provider.provider, provider.services, { defaults: provider.defaultPricing, services: provider.servicePricing })).toThrow();
        const document = signed({ ...fixture(20), providers: [provider] });
        expect(validateMetadata(document).length).toBeGreaterThan(0);
      });
    }

    it('extended provider defaults: announcer and validateMetadata', () => {
      const defaults = { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cacheWriteUsdPerMillion: 1.25 };
      expect(() => normalizedServicePricing('p', ['m'], { defaults })).toThrow(/defaults/);
      const document = signed({ ...fixture(20), providers: [{ provider: 'p', services: ['m'], defaultPricing: defaults, maxConcurrency: 1, currentLoad: 0 }] });
      expect(validateMetadata(document).map((error) => error.field)).toContain('providers[0].defaultPricing');
    });

    it('accepts a cached price above the input price at the base level, as before', () => {
      const document = signed({ ...fixture(20), providers: [{
        provider: 'p', services: ['m'], defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
        servicePricing: { m: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 1.5 } }, maxConcurrency: 1, currentLoad: 0,
      }] });
      expect(validateMetadata(document)).toEqual([]);
    });
  });

  it('bounds service names by the validator limit', () => {
    expect(MAX_TOKEN_PRICING_EXT_SERVICE_NAME_BYTES).toBe(MAX_SERVICE_NAME_LENGTH);
  });

  describe('decoding refuses every out-of-bounds extension block', () => {
    const LONG = 'x'.repeat(65);
    const MAX_NAME = 'y'.repeat(64);
    // One provider whose services all have flat prices, so the v20 body carries
    // an empty extension block ([count:u16] = 0000) a test can replace.
    const base = (services: string[] = ['a', 'b', 'free', LONG, MAX_NAME]): PeerMetadata => signed({
      peerId: 'ab'.repeat(20), version: 20, region: 'r', timestamp: 1, signature: '',
      providers: [{
        provider: 'p', services, defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
        servicePricing: {
          a: { inputUsdPerMillion: 3, outputUsdPerMillion: 4 },
          b: { inputUsdPerMillion: 3, outputUsdPerMillion: 4 },
          free: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
          unlisted: { inputUsdPerMillion: 3, outputUsdPerMillion: 4 },
          [LONG]: { inputUsdPerMillion: 3, outputUsdPerMillion: 4 },
          [MAX_NAME]: { inputUsdPerMillion: 3, outputUsdPerMillion: 4 },
        },
        // 0x0102: a first load byte that is not 0, so the empty block is easy to find.
        maxConcurrency: 0x0102, currentLoad: 0,
      }],
    });

    /** The document's bytes with its extension block replaced by what `write` writes. */
    function withBlock(write: (w: MetadataWriter) => void, metadata = base()): Uint8Array {
      const v20 = getMetadataCodec(20).encodeBody(metadata);
      const v19 = getMetadataCodec(19).encodeBody({ ...metadata, version: 19 });
      let at = 1;
      while (v20[at] === v19[at]) at += 1;
      expect([v20[at], v20[at + 1]]).toEqual([0, 0]);
      const w = new MetadataWriter();
      write(w);
      const block = w.finish();
      const out = new Uint8Array(v20.length - 2 + block.length + 65);
      out.set(v20.subarray(0, at), 0);
      out.set(block, at);
      out.set(v20.subarray(at + 2), at + block.length);
      return out;
    }
    type Tier = { above: number; presence?: number; input?: number; output?: number; cached?: number; cacheWrite?: number };
    function entry(w: MetadataWriter, name: string, presence: number, cacheWrite?: number, tiers?: Tier[], tierCount?: number): void {
      w.utf8(name);
      w.u8(presence);
      if (cacheWrite !== undefined) w.f32(cacheWrite);
      if (tiers) {
        w.u8(tierCount ?? tiers.length);
        for (const tier of tiers) {
          w.u32(tier.above);
          const tp = tier.presence ?? ((tier.cached !== undefined ? 1 : 0) | (tier.cacheWrite !== undefined ? 2 : 0));
          w.u8(tp);
          w.f32(tier.input ?? 6);
          w.f32(tier.output ?? 8);
          if (tier.cached !== undefined) w.f32(tier.cached);
          if (tier.cacheWrite !== undefined) w.f32(tier.cacheWrite);
        }
      }
    }
    const one = (write: (w: MetadataWriter) => void) => withBlock((w) => { w.u16(1); write(w); });
    const decode = (bytes: Uint8Array) => decodeMetadata(bytes);

    it('accepts a well-formed block (control)', () => {
      const bytes = withBlock((w) => {
        w.u16(3);
        entry(w, 'a', 3, 3.75, [{ above: 200_000, cached: 0 }, { above: 10_000_000, cacheWrite: 15 }]);
        entry(w, 'b', 1, 0);
        entry(w, MAX_NAME, 2, undefined, [{ above: 1 }]);
      });
      const decoded = decode(bytes);
      const pricing = decoded.providers[0]!.servicePricing!;
      expect(pricing.a).toEqual({
        inputUsdPerMillion: 3, outputUsdPerMillion: 4, cacheWriteUsdPerMillion: 3.75,
        contextTiers: [
          { aboveInputTokens: 200_000, inputUsdPerMillion: 6, outputUsdPerMillion: 8, cachedInputUsdPerMillion: 0 },
          { aboveInputTokens: 10_000_000, inputUsdPerMillion: 6, outputUsdPerMillion: 8, cacheWriteUsdPerMillion: 15 },
        ],
      });
      expect(pricing.b).toEqual({ inputUsdPerMillion: 3, outputUsdPerMillion: 4, cacheWriteUsdPerMillion: 0 });
      // The decoded document signs the same bytes it came from.
      expect(encodeMetadataForSigning(decoded)).toEqual(bytes.subarray(0, bytes.length - 65));
    });

    const refused: Array<[string, () => Uint8Array]> = [
      ['unknown presence bits', () => one((w) => entry(w, 'a', 4))],
      ['a presence of 0', () => one((w) => entry(w, 'a', 0))],
      ['a tier count of 0', () => one((w) => entry(w, 'a', 2, undefined, [], 0))],
      ['a tier count above the maximum', () => one((w) => entry(w, 'a', 2, undefined, [1, 2, 3, 4, 5].map((n) => ({ above: n }))))],
      ['a threshold of 0', () => one((w) => entry(w, 'a', 2, undefined, [{ above: 0 }]))],
      ['a threshold above the maximum', () => one((w) => entry(w, 'a', 2, undefined, [{ above: 10_000_001 }]))],
      ['thresholds not ascending', () => one((w) => entry(w, 'a', 2, undefined, [{ above: 100 }, { above: 100 }]))],
      ['unknown tier presence bits', () => one((w) => entry(w, 'a', 2, undefined, [{ above: 100, presence: 4 }]))],
      ['a NaN price', () => one((w) => entry(w, 'a', 1, Number.NaN))],
      ['an infinite price', () => one((w) => entry(w, 'a', 2, undefined, [{ above: 100, input: Number.POSITIVE_INFINITY }]))],
      ['a negative price', () => one((w) => entry(w, 'a', 2, undefined, [{ above: 100, output: -1 }]))],
      ['names out of order', () => withBlock((w) => { w.u16(2); entry(w, 'b', 1, 5); entry(w, 'a', 1, 5); })],
      ['a repeated name', () => withBlock((w) => { w.u16(2); entry(w, 'a', 1, 5); entry(w, 'a', 1, 6); })],
      ['a name longer than 64 bytes', () => one((w) => entry(w, LONG, 1, 5))],
      ['a service without service pricing', () => one((w) => entry(w, 'nopricing', 1, 5))],
      ['an unlisted service (D11)', () => one((w) => entry(w, 'unlisted', 1, 5))],
      ['a wildcard provider (D11)', () => withBlock((w) => { w.u16(1); entry(w, 'a', 1, 5); }, base([]))],
      ['a free base price (D12)', () => one((w) => entry(w, 'free', 1, 5))],
      ['a cache-write price equal to the base input', () => one((w) => entry(w, 'a', 1, 3))],
      ['a tier cache-write price equal to its input', () => one((w) => entry(w, 'a', 2, undefined, [{ above: 100, input: 6, cacheWrite: 6 }]))],
      ['a tier cached price above its input', () => one((w) => entry(w, 'a', 2, undefined, [{ above: 100, input: 6, cached: 7 }]))],
    ];
    for (const [name, bytes] of refused) {
      it(`refuses ${name}`, () => {
        expect(() => decode(bytes())).toThrow();
      });
    }
  });
});
