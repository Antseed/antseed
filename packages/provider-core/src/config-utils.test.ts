import { describe, expect, it } from 'vitest';
import {
  MAX_CONTEXT_PRICING_TIERS,
  MAX_CONTEXT_TIER_THRESHOLD,
  MAX_SERVICES_PER_PROVIDER,
  MAX_TOKEN_USD_PER_MILLION,
  normalizeTokenPricing,
  validateTokenPricing,
  type TokenPricingUsdPerMillion,
} from '@antseed/node';
import {
  LOCAL_MAX_CONTEXT_PRICING_TIERS,
  LOCAL_MAX_CONTEXT_TIER_THRESHOLD,
  LOCAL_MAX_TOKEN_USD_PER_MILLION,
  isImageModelId,
  isSpeechModelId,
  normalizeTokenPricingLocal,
  parseFallbackUpstreamsJson,
  parseServiceCapabilitiesJson,
  parseServicePricingJson,
  parseServiceUnitBillingModelsJson,
  parseRequiredUnitPricing,
  validateTokenPricingLocal,
  type LocalTokenPricing,
} from './config-utils.js';

const tier = (aboveInputTokens: number, input: number, output: number, extra: Record<string, unknown> = {}) => ({
  aboveInputTokens,
  inputUsdPerMillion: input,
  outputUsdPerMillion: output,
  ...extra,
});

/** Shared case table: the local copy must agree with the protocol on every row. */
const TOKEN_PRICING_CASES: Array<{ name: string; valid: boolean; pricing: Record<string, unknown> }> = [
  { name: 'flat', valid: true, pricing: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 } },
  { name: 'flat with cached', valid: true, pricing: { inputUsdPerMillion: 3, outputUsdPerMillion: 15, cachedInputUsdPerMillion: 0.3 } },
  { name: 'free flat', valid: true, pricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
  { name: 'cache write above input', valid: true, pricing: { inputUsdPerMillion: 3, outputUsdPerMillion: 15, cacheWriteUsdPerMillion: 3.75 } },
  {
    name: 'two ascending tiers',
    valid: true,
    pricing: {
      inputUsdPerMillion: 3,
      outputUsdPerMillion: 15,
      contextTiers: [tier(200_000, 6, 22.5, { cachedInputUsdPerMillion: 0.6 }), tier(1_000_000, 12, 30, { cacheWriteUsdPerMillion: 15 })],
    },
  },
  {
    name: 'max tiers at the max threshold',
    valid: true,
    pricing: {
      inputUsdPerMillion: 1,
      outputUsdPerMillion: 2,
      contextTiers: [tier(1, 1, 2), tier(2, 1, 2), tier(3, 1, 2), tier(MAX_CONTEXT_TIER_THRESHOLD, 1, 2)],
    },
  },
  { name: 'cached above base input', valid: false, pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 2 } },
  { name: 'positive base price below 5e-7', valid: false, pricing: { inputUsdPerMillion: 1e-7, outputUsdPerMillion: 2 } },
  { name: 'base price too large to quantise', valid: false, pricing: { inputUsdPerMillion: 1e20, outputUsdPerMillion: 2 } },
  { name: 'negative cache write', valid: false, pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cacheWriteUsdPerMillion: -1 } },
  { name: 'null cache write', valid: false, pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cacheWriteUsdPerMillion: null } },
  { name: 'cache write above the max', valid: false, pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cacheWriteUsdPerMillion: MAX_TOKEN_USD_PER_MILLION + 1 } },
  { name: 'cache write below 5e-7', valid: false, pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cacheWriteUsdPerMillion: 1e-7 } },
  { name: 'non-array tiers', valid: false, pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, contextTiers: { aboveInputTokens: 10 } } },
  { name: 'empty tiers', valid: false, pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, contextTiers: [] } },
  {
    name: 'too many tiers',
    valid: false,
    pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, contextTiers: [tier(1, 1, 2), tier(2, 1, 2), tier(3, 1, 2), tier(4, 1, 2), tier(5, 1, 2)] },
  },
  { name: 'threshold 0', valid: false, pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, contextTiers: [tier(0, 2, 4)] } },
  { name: 'non-integer threshold', valid: false, pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, contextTiers: [tier(1.5, 2, 4)] } },
  { name: 'threshold above the max', valid: false, pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, contextTiers: [tier(MAX_CONTEXT_TIER_THRESHOLD + 1, 2, 4)] } },
  { name: 'thresholds not ascending', valid: false, pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, contextTiers: [tier(200, 2, 4), tier(100, 3, 6)] } },
  { name: 'equal thresholds', valid: false, pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, contextTiers: [tier(200, 2, 4), tier(200, 3, 6)] } },
  { name: 'tier cached above tier input', valid: false, pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, contextTiers: [tier(200, 2, 4, { cachedInputUsdPerMillion: 3 })] } },
  { name: 'tier price above the max', valid: false, pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, contextTiers: [tier(200, MAX_TOKEN_USD_PER_MILLION + 1, 4)] } },
  { name: 'tier that is not an object', valid: false, pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, contextTiers: [7] } },
  { name: 'tier missing a price', valid: false, pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, contextTiers: [{ aboveInputTokens: 10, inputUsdPerMillion: 2 }] } },
  { name: 'zero base with tiers (D12)', valid: false, pricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0, contextTiers: [tier(200, 2, 4)] } },
  { name: 'zero base with a cache write (D12)', valid: false, pricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0, cacheWriteUsdPerMillion: 1 } },
  { name: 'zero base with a cache write equal to input', valid: true, pricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0, cacheWriteUsdPerMillion: 0 } },
];

describe('isSpeechModelId', () => {
  it('matches OpenAI and Venice text-to-speech models only', () => {
    for (const model of ['tts-1', 'tts-1-hd', 'gpt-4o-mini-tts', 'tts-kokoro', 'tts-elevenlabs-turbo-v2-5', 'venice/tts-minimax-speech-02-hd']) {
      expect(isSpeechModelId(model)).toBe(true);
    }
    for (const model of ['gpt-4o', 'gpt-4o-mini', 'whisper-1', 'gpt-4o-transcribe', 'stts-model']) {
      expect(isSpeechModelId(model)).toBe(false);
    }
  });
});

describe('isImageModelId: flux-3', () => {
  it('matches the flux-3 image model but not the flux-3 video models', () => {
    expect(isImageModelId('flux-3-image')).toBe(true);
    expect(isImageModelId('flux-3-image-to-video')).toBe(false);
    expect(isImageModelId('flux-3-text-to-video')).toBe(false);
  });
});

describe('parseServiceCapabilitiesJson speech', () => {
  it('keeps and validates speech options', () => {
    expect(parseServiceCapabilitiesJson(JSON.stringify({ 'tts-kokoro': { speech: { voices: ['af_sky'], customVoices: false } } })))
      .toEqual({ 'tts-kokoro': { speech: { voices: ['af_sky'], customVoices: false } } });
    expect(() => parseServiceCapabilitiesJson(JSON.stringify({ 'tts-kokoro': { speech: { voices: [] } } }))).toThrow(/speech.voices/);
  });
});

describe('isImageModelId', () => {
  it.each([
    'gpt-image-2',
    'openai/gpt-image-1-5',
    'dall-e-3',
    'grok-imagine-image-2-0',
    'venice-sd35',
    'krea-2-turbo',
    'krea-v2-large',
    'krea-3',
    'kling-v4-text-to-image',
    'mai-image-2-7',
    'mai-image-2-7-flash',
    'minimax-h3-image',
    'muse-image',
    'flux-2-pro',
    'hunyuan-image-v3',
    'ideogram-v4',
    'imagineart-1.5-pro',
    'luma-uni-1-max',
    'nano-banana-pro',
    'recraft-v4-pro',
    'seedream-v5-lite',
    'qwen-image-3-pro',
    'wan-2-7-pro-text-to-image',
    'lustify-v8',
    'wai-Illustrious',
    'z-image-turbo',
    'chroma',
  ])('recognizes image model %s', (model) => {
    expect(isImageModelId(model)).toBe(true);
  });

  it.each([
    'gpt-5.5',
    'flux-capacitor-chat',
    'qwen3-vl-235b',
    'recraft-v3-text',
    'seedream-chat',
    'acme/chroma-chat',
    'my-flux-2-pro-wrapper',
    'minimax-h3-image-to-video',
    'kling-v4-text-to-video',
    'muse-spark-open',
  ])('does not classify text model %s as an image model', (model) => {
    expect(isImageModelId(model)).toBe(false);
  });
});

describe('parseServiceUnitBillingModelsJson', () => {
  it('accepts completed requests in the existing priceUsd component format', () => {
    const models = { route: { 'irp-suggest': { version: 1, components: [{ unit: 'completed_requests', priceUsd: 0.001 }] } } };
    expect(parseServiceUnitBillingModelsJson(JSON.stringify(models))).toEqual(models);
  });

  it('rejects unknown service API protocol keys', () => {
    expect(() => parseServiceUnitBillingModelsJson(JSON.stringify({
      'gpt-image-1': {
        'not-a-protocol': {
          version: 1,
          components: [],
        },
      },
    }))).toThrow(/known service API protocol/);
  });

  it('rejects units that are not registered for the protocol', () => {
    expect(() => parseServiceUnitBillingModelsJson(JSON.stringify({
      'gpt-image-1': {
        'openai-images': {
          version: 1,
          components: [{ unit: 'video_seconds', priceUsd: 0.1 }],
        },
      },
    }))).toThrow(/video_seconds is not supported for openai-images/);
  });

  it('accepts known service API protocol keys', () => {
    expect(parseServiceUnitBillingModelsJson(JSON.stringify({
      'gpt-image-1': {
        'openai-images': {
          version: 1,
          components: [],
        },
      },
    }))).toEqual({
      'gpt-image-1': {
        'openai-images': {
          version: 1,
          components: [],
        },
      },
    });
  });
});

describe('parseServiceCapabilitiesJson', () => {
  it('preserves seller-defined effort choices and rejects malformed or contradictory values', () => {
    const capabilities = { model: { reasoning: true, reasoningEfforts: ['adaptive', 'deep-analysis'] } };
    expect(parseServiceCapabilitiesJson(JSON.stringify(capabilities))).toEqual(capabilities);
    for (const caps of [{ reasoningEfforts: [''] }, { reasoningEfforts: ['high', 'high'] }, { reasoning: false, reasoningEfforts: ['high'] }]) {
      expect(() => parseServiceCapabilitiesJson(JSON.stringify({ model: caps }))).toThrow('reasoningEfforts');
    }
  });
  it('returns undefined for empty input', () => {
    expect(parseServiceCapabilitiesJson(undefined)).toBeUndefined();
    expect(parseServiceCapabilitiesJson('{}')).toBeUndefined();
  });

  it('parses a full capabilities map', () => {
    expect(parseServiceCapabilitiesJson(JSON.stringify({
      'gpt-5.5': {
        contextWindow: 200000,
        maxOutputTokens: 16384,
        inputs: ['text', 'image'],
        reasoning: true,
        toolUse: false,
      },
      'gpt-image-1': {
        outputs: ['image'],
        supportedParameters: ['background', 'output_format', 'size'],
      },
    }))).toEqual({
      'gpt-5.5': {
        contextWindow: 200000,
        maxOutputTokens: 16384,
        inputs: ['text', 'image'],
        reasoning: true,
        toolUse: false,
      },
      'gpt-image-1': {
        outputs: ['image'],
        supportedParameters: ['background', 'output_format', 'size'],
      },
    });
  });

  it('rejects duplicate input modalities (same as the metadata validator)', () => {
    expect(() => parseServiceCapabilitiesJson(JSON.stringify({
      'gpt-5.5': { inputs: ['text', 'image', 'text'] },
    }))).toThrow(/Duplicate input modality/);
  });

  it('rejects unknown input modalities', () => {
    expect(() => parseServiceCapabilitiesJson(JSON.stringify({
      'gpt-5.5': { inputs: ['text', 'hologram'] },
    }))).toThrow(/Unsupported input modality "hologram"/);
  });

  it('rejects unknown output modalities', () => {
    expect(() => parseServiceCapabilitiesJson(JSON.stringify({
      'gpt-image-1': { outputs: ['hologram'] },
    }))).toThrow(/Unsupported output modality "hologram"/);
  });

  it('rejects malformed supported parameters', () => {
    expect(() => parseServiceCapabilitiesJson(JSON.stringify({
      'gpt-image-1': { supportedParameters: ['Output-Format'] },
    }))).toThrow(/must be lowercase snake_case/);
    expect(() => parseServiceCapabilitiesJson(JSON.stringify({
      'gpt-image-1': { supportedParameters: ['seed', 'seed'] },
    }))).toThrow(/Duplicate supported parameter "seed"/);
    expect(() => parseServiceCapabilitiesJson(JSON.stringify({
      'gpt-image-1': { supportedParameters: Array.from({ length: 33 }, (_, i) => `param_${i}`) },
    }))).toThrow(/exceeds max 32/);
  });

  it('rejects token counts above the announce-time wire ceiling', () => {
    expect(() => parseServiceCapabilitiesJson(JSON.stringify({
      'gpt-5.5': { contextWindow: 2_000_000_000 },
    }))).toThrow(/positive integer <= 1000000000/);
  });

  it('rejects more services than the metadata validator allows', () => {
    const many = Object.fromEntries(
      Array.from({ length: MAX_SERVICES_PER_PROVIDER + 1 }, (_, i) => [`svc-${i}`, { contextWindow: 1000 }]),
    );
    expect(() => parseServiceCapabilitiesJson(JSON.stringify(many)))
      .toThrow(`must not define more than ${MAX_SERVICES_PER_PROVIDER} services`);
  });

  it('rejects non-integer token counts', () => {
    expect(() => parseServiceCapabilitiesJson(JSON.stringify({
      'gpt-5.5': { contextWindow: -1 },
    }))).toThrow(/positive integer/);
    expect(() => parseServiceCapabilitiesJson(JSON.stringify({
      'gpt-5.5': { maxOutputTokens: 1.5 },
    }))).toThrow(/positive integer/);
  });

  it('rejects non-boolean flags', () => {
    expect(() => parseServiceCapabilitiesJson(JSON.stringify({
      'gpt-5.5': { reasoning: 'yes' },
    }))).toThrow(/must be a boolean/);
  });
});

describe('parseFallbackUpstreamsJson', () => {
  it('parses upstreams and lowercases service aliases but not paths', () => {
    expect(parseFallbackUpstreamsJson(JSON.stringify([
      {
        baseUrl: 'https://openrouter.ai/api',
        apiKey: ' or-key ',
        services: ['Kimi-K3.1-Pro'],
        serviceAliasMap: { 'Kimi-K3.1-Pro': 'moonshotai/kimi-k3.1-pro' },
        pathRewrite: { '/v1/Chat': '/v2/Chat' },
      },
      { baseUrl: 'https://mirror.example.com' },
    ]))).toEqual([
      {
        baseUrl: 'https://openrouter.ai/api',
        apiKey: 'or-key',
        services: ['Kimi-K3.1-Pro'],
        serviceAliasMap: { 'kimi-k3.1-pro': 'moonshotai/kimi-k3.1-pro' },
        pathRewrite: { '/v1/Chat': '/v2/Chat' },
      },
      { baseUrl: 'https://mirror.example.com' },
    ]);
  });

  it('returns undefined for missing or empty input', () => {
    expect(parseFallbackUpstreamsJson(undefined)).toBeUndefined();
    expect(parseFallbackUpstreamsJson('[]')).toBeUndefined();
  });

  it.each([
    ['{}', 'must be an array'],
    ['[{"baseUrl":"ftp://x"}]', '[0].baseUrl must be an http(s) URL'],
    ['[{"baseUrl":"https://x.example","apiKey":""}]', '[0].apiKey must be a non-empty string'],
    ['[{"baseUrl":"https://x.example","services":[]}]', '[0].services must be a non-empty array'],
    ['[{"baseUrl":"https://x.example","serviceAliasMap":{"a":1}}]', '[0].serviceAliasMap must be an object of non-empty strings'],
  ])('rejects %s', (raw, message) => {
    expect(() => parseFallbackUpstreamsJson(raw)).toThrow(message);
  });
});

describe('parseRequiredUnitPricing', () => {
  const priced = { ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: JSON.stringify({ a: { 'fal-video': { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0.1 }] } } }) };
  it('returns the pricing when every service has a model for the protocol', () => {
    expect(Object.keys(parseRequiredUnitPricing(priced, ['a'], 'fal-video'))).toEqual(['a']);
  });
  it('names the first service without one', () => {
    expect(() => parseRequiredUnitPricing(priced, ['a', 'b'], 'fal-video')).toThrow('Missing fal-video unit pricing for b');
    expect(() => parseRequiredUnitPricing(priced, ['a'], 'venice-video')).toThrow('Missing venice-video unit pricing for a');
    expect(() => parseRequiredUnitPricing({ ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: undefined }, ['a'], 'fal-video')).toThrow('Missing fal-video unit pricing for a');
  });
});

describe('token pricing parity with @antseed/protocol', () => {
  it('copies the protocol limits exactly', () => {
    expect(LOCAL_MAX_CONTEXT_PRICING_TIERS).toBe(MAX_CONTEXT_PRICING_TIERS);
    expect(LOCAL_MAX_CONTEXT_TIER_THRESHOLD).toBe(MAX_CONTEXT_TIER_THRESHOLD);
    expect(LOCAL_MAX_TOKEN_USD_PER_MILLION).toBe(MAX_TOKEN_USD_PER_MILLION);
  });

  it.each(TOKEN_PRICING_CASES)('validates "$name" like the protocol', ({ pricing, valid }) => {
    const local = validateTokenPricingLocal(pricing as unknown as LocalTokenPricing, 'p');
    const protocol = validateTokenPricing(pricing as unknown as TokenPricingUsdPerMillion, 'p');
    expect(local).toEqual(protocol);
    expect(local.length === 0).toBe(valid);
  });

  it.each(TOKEN_PRICING_CASES)('normalises "$name" like the protocol', ({ pricing }) => {
    expect(normalizeTokenPricingLocal(pricing as unknown as LocalTokenPricing))
      .toEqual(normalizeTokenPricing(pricing as unknown as TokenPricingUsdPerMillion));
  });
});

describe('parseServicePricingJson', () => {
  it('keeps a cache-write price and context tiers', () => {
    const pricing = {
      inputUsdPerMillion: 3,
      outputUsdPerMillion: 15,
      cacheWriteUsdPerMillion: 3.75,
      contextTiers: [tier(200_000, 6, 22.5, { cachedInputUsdPerMillion: 0.6 })],
    };
    expect(parseServicePricingJson(JSON.stringify({ 'qwen3-coder': pricing }))).toEqual({ 'qwen3-coder': pricing });
  });

  it('drops a cache-write price equal to input and keeps flat pricing unchanged', () => {
    expect(parseServicePricingJson(JSON.stringify({
      a: { inputUsdPerMillion: 3, outputUsdPerMillion: 15, cacheWriteUsdPerMillion: 3 },
      b: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.5 },
    }))).toEqual({
      a: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 },
      b: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.5 },
    });
  });

  it.each(TOKEN_PRICING_CASES.filter((c) => !c.valid))('rejects "$name"', ({ pricing }) => {
    expect(() => parseServicePricingJson(JSON.stringify({ m: pricing }))).toThrow(/Service pricing for "m"/);
  });
});
