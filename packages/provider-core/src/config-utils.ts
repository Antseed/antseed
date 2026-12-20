import type { ConfigField, Provider, ServiceApiProtocol, ServiceCapabilities, ServiceUnitBillingModelsV1, UnitBillingComponentV1, UnitBillingModelV1 } from '@antseed/node';
import { MAX_SERVICES_PER_PROVIDER, MAX_SERVICE_NAME_LENGTH, isKnownServiceApiProtocol, validateServiceCapabilityFields, validateUnitBillingModelForProtocolV1 } from '@antseed/node';
import { setOwnEntry } from './service-alias.js';

export function parseNonNegativeNumber(raw: string | undefined, key: string, fallback: number): number {
  const parsed = raw === undefined ? fallback : Number.parseFloat(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${key} must be a non-negative number`);
  }
  return parsed;
}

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
    const input = (pricing as Record<string, unknown>)['inputUsdPerMillion'];
    const output = (pricing as Record<string, unknown>)['outputUsdPerMillion'];
    if (typeof input !== 'number' || !Number.isFinite(input) || input < 0) {
      throw new Error(`Service pricing for "${service}" requires non-negative inputUsdPerMillion`);
    }
    if (typeof output !== 'number' || !Number.isFinite(output) || output < 0) {
      throw new Error(`Service pricing for "${service}" requires non-negative outputUsdPerMillion`);
    }
    const cached = (pricing as Record<string, unknown>)['cachedInputUsdPerMillion'];
    if (cached != null && (typeof cached !== 'number' || !Number.isFinite(cached) || cached < 0)) {
      throw new Error(`Service pricing for "${service}" cachedInputUsdPerMillion must be a non-negative number`);
    }
    // An own entry, so a service named `__proto__` keeps its price instead of becoming the map's prototype.
    setOwnEntry(out, service, {
      inputUsdPerMillion: input,
      outputUsdPerMillion: output,
      ...(typeof cached === 'number' ? { cachedInputUsdPerMillion: cached } : {}),
    });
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
    const byProtocol: ServiceUnitBillingModelsV1[string] = {};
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
      byProtocol[protocol] = normalized;
    }
    // One own entry per service, so a service named `__proto__` keeps its models instead of becoming the map's prototype.
    if (Object.keys(byProtocol).length > 0) setOwnEntry(out, service, byProtocol);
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
      setOwnEntry(out, service, normalized);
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
const IMAGE_MODEL_ID_PATTERN = /^(?:gpt-image-|dall-e(?:-|$)|grok-imagine-image(?:-|$)|venice-sd35$|krea-(?:2-|v2-|3(?:-|$))|kling-v4-text-to-image$|mai-image-|minimax-h3-image$|muse-image$|flux-2-|flux-3(?:-1)?-image(?:-fast)?$|hunyuan-image-|ideogram-v4(?:-|$)|imagineart-|luma-uni-|nano-banana-|recraft-v4(?:-|$)|seedream-v[45](?:-|$)|qwen-image(?:-|$)|wan-2-7(?:-pro)?-text-to-image$|lustify-|wai-illustrious$|z-image-|chroma$)/;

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
