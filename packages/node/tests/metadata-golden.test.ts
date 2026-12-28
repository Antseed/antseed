import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decodeMetadata, encodeMetadata, encodeMetadataForSigning, getMetadataCodec, SERVED_METADATA_VERSIONS } from '../src/discovery/metadata-codec.js';
import { validateMetadata } from '../src/discovery/metadata-validator.js';
import { METADATA_VERSION, type PeerMetadata } from '../src/discovery/peer-metadata.js';

// Every field each version knows. The v10-v12 hashes are of the bytes the
// codec signed before it was split into per-version files, v13's of the bytes
// it signed when v14 was added, v14's of the bytes it signed before v15 (speech)
// was added, v15's of the bytes it signed when v15 was added, and v16-v18's of
// the bytes they signed when v19 (reasoning efforts) was added, v19's of the
// bytes it signed when v20 (free cached input) was added: buyers verify those
// exact bytes, so they must never change. v21 (prompt limit and quantization)
// and v22 (cache-write prices and context tiers) are pinned as they were added;
// their bytes may still move until they are released.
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
    metadata.providers[0].servicePricing.m1 = { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0 };
    metadata.providers[1].defaultPricing.cachedInputUsdPerMillion = 0;
  }
  if (version >= 21) {
    metadata.providers[0].serviceCapabilities.m1.maxPromptTokens = 4000;
    metadata.providers[0].serviceCapabilities.m1.quantization = "fp8";
  }
  if (version >= 22) {
    metadata.providers[0].servicePricing.m2 = {
      ...metadata.providers[0].servicePricing.m2,
      cacheWriteUsdPerMillion: 3.75,
      contextTiers: [
        { aboveInputTokens: 200_000, inputUsdPerMillion: 6, outputUsdPerMillion: 8, cachedInputUsdPerMillion: 0 },
        { aboveInputTokens: 1_000_000, inputUsdPerMillion: 12, outputUsdPerMillion: 16, cacheWriteUsdPerMillion: 15 },
      ],
    };
    // Signed in code-unit order ("Z" before "a"), where a locale order would swap them.
    for (const service of ["a", "Z"]) {
      metadata.providers[0].services = [...metadata.providers[0].services, service];
      metadata.providers[0].servicePricing[service] = { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cacheWriteUsdPerMillion: 1.25 };
    }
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
  20: '29c315a9f3f2e6dacd245c0b33a6f07effb6a9bd9defcbf054e74b1a1a39e980',
  21: '45e67a618e2a3e37cde3194e4d63ce7c7373b60a5a3882ac5c6c0cac0aeab35c',
  22: 'fee4ca9665272f1550ef609abfacfef0afeecb38167c4a5cb92075de561e0950',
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
      const latest = { ...fixture(METADATA_VERSION), signature: 'ab'.repeat(65) };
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
      // The newest version drops nothing, so its layout must build on every earlier one.
      if (version === METADATA_VERSION) expect(document).toEqual(latest);
      expect(validateMetadata(document)).toEqual([]);
      const decoded = decodeMetadata(encodeMetadata(document));
      expect(decoded.version).toBe(version);
      expect(encodeMetadataForSigning(decoded)).toEqual(encodeMetadataForSigning(document));
      const speech = document.providers.some((provider) =>
        Object.values(provider.serviceApiProtocols ?? {}).some((protocols) => protocols.includes('openai-audio-speech')));
      expect(speech).toBe(version >= 15);
      const reasoningEfforts = document.providers.some((provider) =>
        Object.values(provider.serviceCapabilities ?? {}).some((caps) => caps.reasoningEfforts !== undefined));
      expect(reasoningEfforts).toBe(version >= 19);
      const promptLimit = document.providers.some((provider) =>
        Object.values(provider.serviceCapabilities ?? {}).some((caps) => caps.maxPromptTokens !== undefined));
      expect(promptLimit).toBe(version >= 21);
      const quantization = document.providers.some((provider) =>
        Object.values(provider.serviceCapabilities ?? {}).some((caps) => caps.quantization !== undefined));
      expect(quantization).toBe(version >= 21);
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
