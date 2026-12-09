import type { ConfigField, Provider, ServiceApiProtocol, ServiceCapabilities, ServiceUnitBillingModelsV1, UnitBillingComponentV1, UnitBillingModelV1 } from '@antseed/node';
import { MAX_SERVICES_PER_PROVIDER, MAX_SERVICE_NAME_LENGTH, isKnownServiceApiProtocol, validateServiceCapabilityFields, validateUnitBillingModelForProtocolV1 } from '@antseed/node';

export function parseNonNegativeNumber(raw: string | undefined, key: string, fallback: number): number {
  const parsed = raw === undefined ? fallback : Number.parseFloat(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${key} must be a non-negative number`);
  }
  return parsed;
}

/**
 * Token pricing limits and rules, copied from `@antseed/protocol/token-pricing`
 * (re-exported by `@antseed/node`). Installed plugins pin this package but run
 * against whatever `@antseed/node` the seller's CLI has, which may predate the
 * token pricing exports, so this file must not value-import them. Keep both
 * sides equal: `config-utils.test.ts` checks the constants and the validator
 * against the protocol's on a shared case table.
 */
export const LOCAL_MAX_CONTEXT_PRICING_TIERS = 4;
export const LOCAL_MAX_CONTEXT_TIER_THRESHOLD = 10_000_000;
export const LOCAL_MAX_TOKEN_USD_PER_MILLION = 1_000_000;

/** One long-context tier as the seller configures it (the protocol's `ContextPricingTier`). */
export interface LocalContextPricingTier {
  aboveInputTokens: number;
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  cachedInputUsdPerMillion?: number;
  cacheWriteUsdPerMillion?: number;
}

/** A service's token pricing (the protocol's `TokenPricingUsdPerMillion`). */
export interface LocalTokenPricing {
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  cachedInputUsdPerMillion?: number;
  cacheWriteUsdPerMillion?: number;
  contextTiers?: readonly LocalContextPricingTier[];
}

function localQuantizeUsdPerMillion(p: number): bigint | null {
  if (typeof p !== 'number' || !Number.isFinite(p) || p < 0) return null;
  const travelled = Math.fround(p);
  if (!Number.isFinite(travelled)) return null;
  const micro = Math.round(travelled * 1_000_000);
  if (!Number.isSafeInteger(micro)) return null;
  if (p > 0 && micro === 0) return null;
  return BigInt(micro);
}

function localSameF32(a: number, b: number): boolean {
  return Math.fround(a) === Math.fround(b);
}

function isLocalTierObject(tier: unknown): tier is LocalContextPricingTier {
  return tier !== null && typeof tier === 'object' && !Array.isArray(tier);
}

/**
 * The protocol's `normalizeTokenPricing`: a copy with every cache-write price
 * dropped that equals its level's input price once both are f32, and
 * `contextTiers` dropped when empty. Tier order is kept.
 */
export function normalizeTokenPricingLocal(p: LocalTokenPricing): LocalTokenPricing {
  const out: LocalTokenPricing = {
    inputUsdPerMillion: p.inputUsdPerMillion,
    outputUsdPerMillion: p.outputUsdPerMillion,
  };
  if (p.cachedInputUsdPerMillion !== undefined) out.cachedInputUsdPerMillion = p.cachedInputUsdPerMillion;
  if (p.cacheWriteUsdPerMillion !== undefined && !localSameF32(p.cacheWriteUsdPerMillion, p.inputUsdPerMillion)) {
    out.cacheWriteUsdPerMillion = p.cacheWriteUsdPerMillion;
  }
  const tiers = p.contextTiers as unknown;
  if (Array.isArray(tiers)) {
    if (tiers.length > 0) {
      out.contextTiers = tiers.map((tier: unknown) => {
        if (!isLocalTierObject(tier)) return tier as LocalContextPricingTier;
        const copy: LocalContextPricingTier = {
          aboveInputTokens: tier.aboveInputTokens,
          inputUsdPerMillion: tier.inputUsdPerMillion,
          outputUsdPerMillion: tier.outputUsdPerMillion,
        };
        if (tier.cachedInputUsdPerMillion !== undefined) copy.cachedInputUsdPerMillion = tier.cachedInputUsdPerMillion;
        if (tier.cacheWriteUsdPerMillion !== undefined && !localSameF32(tier.cacheWriteUsdPerMillion, tier.inputUsdPerMillion)) {
          copy.cacheWriteUsdPerMillion = tier.cacheWriteUsdPerMillion;
        }
        return copy;
      });
    }
  } else if (tiers !== undefined) {
    out.contextTiers = tiers as readonly LocalContextPricingTier[];
  }
  return out;
}

function hasTokenPricingExtensionLocal(p: LocalTokenPricing): boolean {
  const normalized = normalizeTokenPricingLocal(p);
  return normalized.cacheWriteUsdPerMillion !== undefined || normalized.contextTiers !== undefined;
}

function pricingPath(path: string, key: string): string {
  return path ? `${path}.${key}` : key;
}

function localPriceProblem(value: unknown, where: string, bounded: boolean): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return `${where} must be a finite number >= 0`;
  }
  if (bounded && value > LOCAL_MAX_TOKEN_USD_PER_MILLION) {
    return `${where} must be at most ${LOCAL_MAX_TOKEN_USD_PER_MILLION}`;
  }
  if (localQuantizeUsdPerMillion(value) === null) {
    return `${where} must be 0 or at least 0.0000005 USD per million tokens, and small enough to price exactly`;
  }
  return null;
}

/**
 * The protocol's `validateTokenPricing`, message for message: problems with a
 * token pricing, empty when it is valid. See that function for the rules.
 */
export function validateTokenPricingLocal(p: LocalTokenPricing, path: string): string[] {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return [`${path || 'pricing'} must be an object`];
  const problems: string[] = [];
  const push = (problem: string | null) => { if (problem) problems.push(problem); };

  push(localPriceProblem(p.inputUsdPerMillion, pricingPath(path, 'inputUsdPerMillion'), false));
  push(localPriceProblem(p.outputUsdPerMillion, pricingPath(path, 'outputUsdPerMillion'), false));
  if (p.cachedInputUsdPerMillion !== undefined && p.cachedInputUsdPerMillion !== null) {
    const problem = localPriceProblem(p.cachedInputUsdPerMillion, pricingPath(path, 'cachedInputUsdPerMillion'), false);
    push(problem);
    if (!problem && typeof p.inputUsdPerMillion === 'number' && p.cachedInputUsdPerMillion > p.inputUsdPerMillion) {
      problems.push(`${pricingPath(path, 'cachedInputUsdPerMillion')} must not exceed ${pricingPath(path, 'inputUsdPerMillion')}`);
    }
  }
  if (p.cacheWriteUsdPerMillion !== undefined) {
    push(localPriceProblem(p.cacheWriteUsdPerMillion, pricingPath(path, 'cacheWriteUsdPerMillion'), true));
  }

  const tiers = p.contextTiers as unknown;
  if (tiers !== undefined) {
    const tiersPath = pricingPath(path, 'contextTiers');
    if (!Array.isArray(tiers)) {
      problems.push(`${tiersPath} must be an array`);
    } else if (tiers.length === 0) {
      problems.push(`${tiersPath} must not be empty`);
    } else if (tiers.length > LOCAL_MAX_CONTEXT_PRICING_TIERS) {
      problems.push(`${tiersPath} must have at most ${LOCAL_MAX_CONTEXT_PRICING_TIERS} tiers`);
    } else {
      let previous: number | null = null;
      tiers.forEach((tier: unknown, index: number) => {
        const tierPath = `${tiersPath}[${index}]`;
        if (!isLocalTierObject(tier)) {
          problems.push(`${tierPath} must be an object`);
          previous = null;
          return;
        }
        const threshold = tier.aboveInputTokens;
        if (!Number.isSafeInteger(threshold) || threshold < 1 || threshold > LOCAL_MAX_CONTEXT_TIER_THRESHOLD) {
          problems.push(`${tierPath}.aboveInputTokens must be an integer from 1 to ${LOCAL_MAX_CONTEXT_TIER_THRESHOLD}`);
          previous = null;
        } else {
          if (previous !== null && threshold <= previous) {
            problems.push(`${tierPath}.aboveInputTokens must be greater than the tier before it`);
          }
          previous = threshold;
        }
        const inputProblem = localPriceProblem(tier.inputUsdPerMillion, `${tierPath}.inputUsdPerMillion`, true);
        push(inputProblem);
        push(localPriceProblem(tier.outputUsdPerMillion, `${tierPath}.outputUsdPerMillion`, true));
        if (tier.cachedInputUsdPerMillion !== undefined) {
          const problem = localPriceProblem(tier.cachedInputUsdPerMillion, `${tierPath}.cachedInputUsdPerMillion`, true);
          push(problem);
          if (!problem && !inputProblem && tier.cachedInputUsdPerMillion > tier.inputUsdPerMillion) {
            problems.push(`${tierPath}.cachedInputUsdPerMillion must not exceed ${tierPath}.inputUsdPerMillion`);
          }
        }
        if (tier.cacheWriteUsdPerMillion !== undefined) {
          push(localPriceProblem(tier.cacheWriteUsdPerMillion, `${tierPath}.cacheWriteUsdPerMillion`, true));
        }
      });
    }
  }

  if (p.inputUsdPerMillion === 0 && p.outputUsdPerMillion === 0 && hasTokenPricingExtensionLocal(p)) {
    problems.push(`${path || 'pricing'} has a cache-write price or context tiers on a free base price; they need a paid base level`);
  }
  return problems;
}

/**
 * Parses `ANTSEED_SERVICE_PRICING_JSON`: a map of service -> token pricing,
 * including the optional cache-write price and long-context tiers. Each entry
 * is validated by the same rules the node announces with (quantisation,
 * cached <= input at every level, tier bounds and order, extensions only on a
 * paid base level) and returned normalised.
 */
export function parseServicePricingJson(raw: string | undefined): Provider['pricing']['services'] {
  if (!raw) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error('ANTSEED_SERVICE_PRICING_JSON must be valid JSON');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('ANTSEED_SERVICE_PRICING_JSON must be an object map of service -> pricing');
  }

  const out: NonNullable<Provider['pricing']['services']> = {};
  for (const [service, pricing] of Object.entries(parsed as Record<string, unknown>)) {
    if (!pricing || typeof pricing !== 'object' || Array.isArray(pricing)) {
      throw new Error(`Service pricing for "${service}" must be an object`);
    }
    const record = pricing as Record<string, unknown>;
    const input = record['inputUsdPerMillion'];
    const output = record['outputUsdPerMillion'];
    if (typeof input !== 'number' || !Number.isFinite(input) || input < 0) {
      throw new Error(`Service pricing for "${service}" requires non-negative inputUsdPerMillion`);
    }
    if (typeof output !== 'number' || !Number.isFinite(output) || output < 0) {
      throw new Error(`Service pricing for "${service}" requires non-negative outputUsdPerMillion`);
    }
    const cached = record['cachedInputUsdPerMillion'];
    if (cached != null && (typeof cached !== 'number' || !Number.isFinite(cached) || cached < 0)) {
      throw new Error(`Service pricing for "${service}" cachedInputUsdPerMillion must be a non-negative number`);
    }
    const candidate: LocalTokenPricing = {
      inputUsdPerMillion: input,
      outputUsdPerMillion: output,
      ...(typeof cached === 'number' ? { cachedInputUsdPerMillion: cached } : {}),
      ...(record['cacheWriteUsdPerMillion'] !== undefined
        ? { cacheWriteUsdPerMillion: record['cacheWriteUsdPerMillion'] as number }
        : {}),
      ...(record['contextTiers'] !== undefined
        ? { contextTiers: record['contextTiers'] as readonly LocalContextPricingTier[] }
        : {}),
    };
    const problems = validateTokenPricingLocal(candidate, '');
    if (problems.length > 0) {
      throw new Error(`Service pricing for "${service}" is invalid: ${problems.join('; ')}`);
    }
    out[service] = normalizeTokenPricingLocal(candidate);
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

export function parseServiceUnitBillingModelsJson(raw: string | undefined, key = 'ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON'): ServiceUnitBillingModelsV1 | undefined {
  if (!raw) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`${key} must be valid JSON`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${key} must be an object map of service -> protocol -> unit billing model`);
  }

  const out: ServiceUnitBillingModelsV1 = {};
  for (const [service, protocols] of Object.entries(parsed as Record<string, unknown>)) {
    if (!protocols || typeof protocols !== 'object' || Array.isArray(protocols)) {
      throw new Error(`${key}.${service} must be an object map of protocol -> unit billing model`);
    }
    for (const [protocol, model] of Object.entries(protocols as Record<string, unknown>)) {
      if (!isKnownServiceApiProtocol(protocol)) {
        throw new Error(`${key}.${service}.${protocol} must be a known service API protocol`);
      }
      if (!model || typeof model !== 'object' || Array.isArray(model)) {
        throw new Error(`${key}.${service}.${protocol} must be a unit billing model object`);
      }
      const normalized = normalizeUnitBillingModel(model as Record<string, unknown>, `${key}.${service}.${protocol}`);
      const errors = validateUnitBillingModelForProtocolV1(protocol, normalized);
      if (errors.length > 0) {
        throw new Error(`${key}.${service}.${protocol}: ${errors.join('; ')}`);
      }
      out[service] = {
        ...(out[service] ?? {}),
        [protocol]: normalized,
      } as ServiceUnitBillingModelsV1[string];
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeUnitBillingModel(raw: Record<string, unknown>, field: string): UnitBillingModelV1 {
  if (raw.version !== 1 || !Array.isArray(raw.components)) {
    throw new Error(`${field} must have version=1 and a components array`);
  }
  const components = raw.components.map((component, index): UnitBillingComponentV1 => {
    if (!component || typeof component !== 'object' || Array.isArray(component)) {
      throw new Error(`${field}.components[${index}] must be an object`);
    }
    const c = component as Record<string, unknown>;
    if (typeof c.unit !== 'string' || typeof c.priceUsd !== 'number') {
      throw new Error(`${field}.components[${index}] requires unit and numeric priceUsd`);
    }
    const match = c.match;
    return {
      unit: c.unit,
      priceUsd: c.priceUsd,
      ...(match && typeof match === 'object' && !Array.isArray(match) ? { match: match as Record<string, string> } : {}),
    } as UnitBillingComponentV1;
  });
  return { version: 1, components };
}

export const DEFAULT_MAX_CONCURRENCY = 10;

/** The media plugins' `ANTSEED_MAX_CONCURRENCY` setting, read by `parseMaxConcurrency`. */
export const MAX_CONCURRENCY_CONFIG_FIELD: ConfigField = {
  key: 'ANTSEED_MAX_CONCURRENCY',
  label: 'Concurrency',
  type: 'number',
  default: DEFAULT_MAX_CONCURRENCY,
};

/** A plugin setting that must be a positive integer, `fallback` unless set. */
export function parsePositiveIntegerSetting(config: Record<string, string | undefined>, key: string, fallback: number): number {
  const value = Number(config[key] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${key} must be a positive integer`);
  return value;
}

/** A media plugin's minimum upstream balance in USD under `key`: services stop being advertised at or below it, 0 unless set. */
export function parseMinBalanceUsd(config: Record<string, string | undefined>, key: string): number {
  const value = Number(config[key] ?? 0);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${key} must be a non-negative number`);
  return value;
}

/** A media plugin's `ANTSEED_MAX_CONCURRENCY`: how many requests it serves at once, 10 unless set. */
export function parseMaxConcurrency(config: Record<string, string | undefined>): number {
  return parsePositiveIntegerSetting(config, MAX_CONCURRENCY_CONFIG_FIELD.key, DEFAULT_MAX_CONCURRENCY);
}

/** The media plugins' required `ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON` setting, read by `parseRequiredUnitPricing`. */
export const UNIT_BILLING_MODELS_CONFIG_FIELD: ConfigField = {
  key: 'ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON',
  label: 'Unit Pricing',
  type: 'string',
  required: true,
};

/**
 * Unit pricing for services that cannot be served without it (the media plugins): parsed like
 * {@link parseServiceUnitBillingModelsJson}, and every service must have a model for `protocol`.
 */
export function parseRequiredUnitPricing(config: Record<string, string | undefined>, services: readonly string[], protocol: ServiceApiProtocol): ServiceUnitBillingModelsV1 {
  const models = parseServiceUnitBillingModelsJson(config[UNIT_BILLING_MODELS_CONFIG_FIELD.key]) ?? {};
  const missing = services.find(service => !models[service]?.[protocol]);
  if (missing) throw new Error(`Missing ${protocol} unit pricing for ${missing}`);
  return models;
}

export function parseCsv(raw: string | undefined): string[] {
  if (!raw) return [];
  return Array.from(
    new Set(
      raw
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0),
    ),
  );
}

export function parseServiceCapabilitiesJson(raw: string | undefined, key = 'ANTSEED_SERVICE_CAPABILITIES_JSON'): Record<string, ServiceCapabilities> | undefined {
  if (!raw) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`${key} must be valid JSON`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${key} must be an object map of service -> capabilities`);
  }

  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length > MAX_SERVICES_PER_PROVIDER) {
    throw new Error(`${key} must not define more than ${MAX_SERVICES_PER_PROVIDER} services`);
  }
  const out: Record<string, ServiceCapabilities> = {};
  for (const [service, rawCaps] of entries) {
    if (service.length > MAX_SERVICE_NAME_LENGTH) {
      throw new Error(`${key} service name "${service}" exceeds ${MAX_SERVICE_NAME_LENGTH} characters`);
    }
    if (!rawCaps || typeof rawCaps !== 'object' || Array.isArray(rawCaps)) {
      throw new Error(`${key}.${service} must be a capabilities object`);
    }
    const caps = rawCaps as Record<string, unknown>;
    const normalized: ServiceCapabilities = {};
    for (const field of ['contextWindow', 'maxOutputTokens'] as const) {
      if (caps[field] !== undefined) normalized[field] = caps[field] as number;
    }
    if (caps.inputs !== undefined) normalized.inputs = caps.inputs as ServiceCapabilities['inputs'];
    if (caps.outputs !== undefined) normalized.outputs = caps.outputs as ServiceCapabilities['outputs'];
    if (caps.reasoningEfforts !== undefined) normalized.reasoningEfforts = caps.reasoningEfforts as ServiceCapabilities['reasoningEfforts'];
    for (const field of ['reasoning', 'toolUse', 'structuredOutput'] as const) {
      if (caps[field] !== undefined) normalized[field] = caps[field] as boolean;
    }
    if (caps.supportedParameters !== undefined) {
      normalized.supportedParameters = caps.supportedParameters as ServiceCapabilities['supportedParameters'];
    }
    if (caps.video !== undefined) normalized.video = caps.video as ServiceCapabilities['video'];
    if (caps.speech !== undefined) normalized.speech = caps.speech as ServiceCapabilities['speech'];
    // Same validator the announce path uses, so anything accepted here is
    // guaranteed to announce instead of failing silently at announce time.
    const fieldErrors = validateServiceCapabilityFields(normalized);
    if (fieldErrors.length > 0) {
      throw new Error(`${key}.${service}: ${fieldErrors.join('; ')}`);
    }
    if (Object.keys(normalized).length > 0) {
      out[service] = normalized;
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

export function parseJsonObject(raw: string | undefined, key: string): Record<string, unknown> | undefined {
  if (!raw) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`${key} must be valid JSON`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${key} must be a JSON object`);
  }

  return parsed as Record<string, unknown>;
}

export function buildServiceApiProtocols(
  services: string[],
  protocol: ServiceApiProtocol,
): Record<string, ServiceApiProtocol[]> | undefined {
  if (services.length === 0) return undefined;
  return Object.fromEntries(services.map((service) => [service, [protocol]]));
}

/**
 * Well-known image-generation model families. Shared by the openai plugin's
 * protocol classification and the seller setup wizard's capability prompts so
 * "what counts as an image model" cannot drift between the two.
 *
 * Match the final path segment so namespaced model IDs such as
 * `venice/flux-2-pro` work without treating an unrelated namespace as a model
 * family. Keep generic one-word IDs exact to avoid false positives.
 */
const IMAGE_MODEL_ID_PATTERN = /^(?:gpt-image-|dall-e(?:-|$)|grok-imagine-image(?:-|$)|venice-sd35$|krea-(?:2-|v2-|3(?:-|$))|kling-v4-text-to-image$|mai-image-|minimax-h3-image$|muse-image$|flux-2-|flux-3-image$|hunyuan-image-|ideogram-v4(?:-|$)|imagineart-|luma-uni-|nano-banana-|recraft-v4(?:-|$)|seedream-v[45](?:-|$)|qwen-image(?:-|$)|wan-2-7(?:-pro)?-text-to-image$|lustify-|wai-illustrious$|z-image-|chroma$)/;

export function isImageModelId(model: string): boolean {
  const modelId = model.trim().toLowerCase().split('/').pop() ?? '';
  return IMAGE_MODEL_ID_PATTERN.test(modelId);
}

/**
 * Text-to-speech model IDs served through `POST /v1/audio/speech`: OpenAI's
 * `tts-1`, `tts-1-hd` and `gpt-4o-mini-tts`, and Venice's `tts-*` family.
 */
const SPEECH_MODEL_ID_PATTERN = /^(?:tts-|gpt-4o(?:-mini)?-tts(?:-|$))/;

export function isSpeechModelId(model: string): boolean {
  const modelId = model.trim().toLowerCase().split('/').pop() ?? '';
  return SPEECH_MODEL_ID_PATTERN.test(modelId);
}

/**
 * One backup upstream from `ANTSEED_FALLBACK_UPSTREAMS_JSON`. The CLI writes
 * this from `seller.providers.<name>.fallbackUpstreams` with API keys resolved.
 */
export interface FallbackUpstreamConfig {
  baseUrl: string;
  /** API key for this upstream. Omit to reuse the provider's own key. */
  apiKey?: string;
  /** Services this upstream serves. Omit to serve every service of the provider. */
  services?: string[];
  /** Announced service -> upstream model at this upstream, over the provider's alias map. */
  serviceAliasMap?: Record<string, string>;
  pathRewrite?: Record<string, string>;
}

export function parseFallbackUpstreamsJson(raw: string | undefined, key = 'ANTSEED_FALLBACK_UPSTREAMS_JSON'): FallbackUpstreamConfig[] | undefined {
  if (!raw) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`${key} must be valid JSON`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`${key} must be an array of upstreams`);
  }

  // Service IDs are matched case-insensitively; paths are case-sensitive.
  const stringMap = (value: unknown, field: string, lowercaseKeys: boolean): Record<string, string> | undefined => {
    if (value === undefined) return undefined;
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || !Object.values(value).every((entry) => typeof entry === 'string' && entry.trim().length > 0)) {
      throw new Error(`${field} must be an object of non-empty strings`);
    }
    return Object.fromEntries(Object.entries(value as Record<string, string>)
      .map(([k, v]) => [lowercaseKeys ? k.trim().toLowerCase() : k, v.trim()]));
  };

  const out = parsed.map((entry, index): FallbackUpstreamConfig => {
    const field = `${key}[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${field} must be an object`);
    }
    const e = entry as Record<string, unknown>;
    const baseUrl = typeof e.baseUrl === 'string' ? e.baseUrl.trim() : '';
    if (!/^https?:\/\//i.test(baseUrl) || !URL.canParse(baseUrl)) {
      throw new Error(`${field}.baseUrl must be an http(s) URL`);
    }
    if (e.apiKey !== undefined && (typeof e.apiKey !== 'string' || e.apiKey.trim().length === 0)) {
      throw new Error(`${field}.apiKey must be a non-empty string`);
    }
    if (e.services !== undefined && (!Array.isArray(e.services) || e.services.length === 0
      || !e.services.every((service) => typeof service === 'string' && service.trim().length > 0))) {
      throw new Error(`${field}.services must be a non-empty array of service IDs`);
    }
    const serviceAliasMap = stringMap(e.serviceAliasMap, `${field}.serviceAliasMap`, true);
    const pathRewrite = stringMap(e.pathRewrite, `${field}.pathRewrite`, false);
    return {
      baseUrl,
      ...(typeof e.apiKey === 'string' ? { apiKey: e.apiKey.trim() } : {}),
      ...(Array.isArray(e.services) ? { services: (e.services as string[]).map((service) => service.trim()) } : {}),
      ...(serviceAliasMap ? { serviceAliasMap } : {}),
      ...(pathRewrite ? { pathRewrite } : {}),
    };
  });
  return out.length > 0 ? out : undefined;
}

/**
 * A provider's upstream base URL: the configured one (or `fallback`), without a trailing slash.
 * `key` names the setting in the error for anything but an HTTP(S) URL without credentials, query or fragment.
 */
export function providerBaseUrl(value: string | undefined, fallback: string, key: string): string {
  const baseUrl = (value?.trim() || fallback).replace(/\/+$/, '');
  const url = new URL(baseUrl);
  // A bare `?` or `#` leaves `search` and `hash` empty, but a path appended to the URL would land after it.
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(baseUrl)) {
    throw new Error(`${key} must be an HTTP(S) URL without credentials, query, or fragment`);
  }
  return baseUrl;
}

/** Whether an upstream URL is safe to send a seller key and buyer media to: https, or plain http only to this machine. */
export function isSecureUpstreamUrl(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === 'https:' || (protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(hostname));
  } catch {
    return false;
  }
}

/** A provider's services (`ANTSEED_ALLOWED_SERVICES`): at least one, each at most `MAX_SERVICE_NAME_LENGTH` characters. */
export function providerServices(value: string | undefined): string[] {
  const services = parseCsv(value);
  if (services.length === 0) throw new Error('ANTSEED_ALLOWED_SERVICES is required');
  const tooLong = services.find(service => service.length > MAX_SERVICE_NAME_LENGTH);
  if (tooLong) throw new Error(`Service ID is longer than ${MAX_SERVICE_NAME_LENGTH} characters: ${tooLong}`);
  return services;
}
