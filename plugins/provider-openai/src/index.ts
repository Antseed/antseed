import type { AntseedProviderPlugin, Provider } from '@antseed/node';
import {
  BaseProvider,
  StaticTokenProvider,
  fallbackServesService,
  isOpenRouterUrl,
  isImageModelId,
  isSpeechModelId,
  normalizeServiceModelMap,
  parseCsv,
  parseFallbackUpstreamsJson,
  parseJsonObject,
  parseNonNegativeNumber,
  parseServiceCapabilitiesJson,
  parseServiceUnitBillingModelsJson,
  parseServiceAliasMap,
  parseServicePricingJson,
  OPENAI_LISTING_PROTOCOLS,
  openAiModelEntryTokenLimits,
  servicesAwaitingReasoning,
  servicesAwaitingTokenLimits,
  setOwnEntry,
  stripRelayRequestHeaders,
  upstreamModelOf,
} from '@antseed/provider-core';
import type { ServiceApiProtocol, ServiceCapabilities } from '@antseed/node';
import { VeniceImageEditProvider } from './venice-image-edit.js';
import { announceVeniceSpeechVoices, withSpeechServiceCapabilityDefaults } from './speech.js';
import { announceUpstreamCapabilities, describedProtocols, injectsOutputCap, tokenLimitProtocols, veniceModelTokenLimits } from './reasoning.js';

const SPECIAL_OPENAI_COMPAT_PROVIDERS = ['openrouter', 'venice'] as const;
type OpenAiCompatFlavor = 'generic' | (typeof SPECIAL_OPENAI_COMPAT_PROVIDERS)[number];

const DEFAULT_BASE_URLS: Record<OpenAiCompatFlavor, string> = {
  generic: 'https://api.openai.com',
  openrouter: 'https://openrouter.ai/api',
  venice: 'https://api.venice.ai/api',
};

function parseExtraHeaders(raw: string | undefined): Record<string, string> | undefined {
  const parsed = parseJsonObject(raw, 'OPENAI_EXTRA_HEADERS_JSON');
  if (!parsed) {
    return undefined;
  }

  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    const header = key.trim();
    if (!header) continue;
    if (typeof value === 'string') {
      out[header] = value;
      continue;
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
      out[header] = String(value);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function resolveFlavor(configFlavor: string | undefined, baseUrl: string | undefined): OpenAiCompatFlavor {
  const flavor = configFlavor?.trim().toLowerCase();
  if (flavor === 'openrouter' || flavor === 'venice') {
    return flavor;
  }

  if (baseUrl) {
    try {
      const host = new URL(baseUrl).hostname.toLowerCase();
      if (host.includes('openrouter.ai')) {
        return 'openrouter';
      }
      if (host === 'venice.ai' || host.endsWith('.venice.ai')) {
        return 'venice';
      }
    } catch {
      if (baseUrl.toLowerCase().includes('openrouter.ai')) {
        return 'openrouter';
      }
      if (baseUrl.toLowerCase().includes('venice.ai')) {
        return 'venice';
      }
    }
  }

  return 'generic';
}

function getAdvertisedServiceProtocol(
  service: string,
  flavor: OpenAiCompatFlavor,
): ServiceApiProtocol | null {
  if (isImageModelId(service)) {
    if (flavor === 'openrouter') {
      return null;
    }
    return 'openai-images';
  }
  if (isSpeechModelId(service)) {
    // OpenRouter has no `/v1/audio/speech`.
    return flavor === 'openrouter' ? null : 'openai-audio-speech';
  }
  return 'openai-chat-completions';
}

function buildOpenAiServiceApiProtocols(
  services: string[],
  flavor: OpenAiCompatFlavor,
  serviceRewriteMap?: Record<string, string>,
): Record<string, ServiceApiProtocol[]> | undefined {
  if (services.length === 0) return undefined;
  const modelOf = upstreamModelOf(serviceRewriteMap);
  const entries = services.flatMap((service) => {
      // Buyers route on the advertised protocol before HttpRelay rewrites the
      // public service ID to the upstream model. Classify from the rewritten
      // target too so aliases like `cover-art -> gpt-image-1` are advertised
      // as images instead of being filtered out as chat-only. OpenRouter image
      // models are skipped here until we add a real Images API adapter for its
      // chat/responses-based upstream shape.
      // The map's own entry only: a service named `constructor` has no alias.
      const protocol = getAdvertisedServiceProtocol(modelOf(service), flavor);
      return protocol ? [[service, [protocol]]] : [];
    });
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function withExtraServiceApiProtocols(
  serviceApiProtocols: Record<string, ServiceApiProtocol[]> | undefined,
  raw: string | undefined,
): Record<string, ServiceApiProtocol[]> | undefined {
  const key = 'ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON';
  const configured = parseJsonObject(raw, key);
  if (!configured || Object.keys(configured).length === 0) return serviceApiProtocols;

  const merged = { ...serviceApiProtocols };
  for (const [service, extraProtocols] of Object.entries(configured)) {
    if (!Object.hasOwn(merged, service)) {
      throw new Error(`${key} has unknown or unsupported service "${service}"`);
    }
    const protocols = merged[service];
    if (!protocols?.includes('openai-chat-completions')) {
      throw new Error(`${key}.${service} is supported only for text services`);
    }
    if (!Array.isArray(extraProtocols)) {
      throw new Error(`${key}.${service} must be an array`);
    }
    const validated = extraProtocols.map((protocol: unknown): ServiceApiProtocol => {
      if (protocol !== 'openai-responses' && protocol !== 'anthropic-messages') {
        throw new Error(`${key}.${service} supports only openai-responses and anthropic-messages`);
      }
      return protocol;
    });
    setOwnEntry(merged, service, [...new Set([...protocols, ...validated])]);
  }
  return merged;
}

/**
 * Image services always produce images, so advertise `outputs: ["image"]`
 * without requiring seller config. Venice input modalities are derived from
 * the edit-model map so manual capability hints cannot over-advertise edits.
 */
function withImageServiceCapabilityDefaults(
  serviceApiProtocols: Record<string, ServiceApiProtocol[]> | undefined,
  serviceCapabilities: Record<string, ServiceCapabilities> | undefined,
  flavor: OpenAiCompatFlavor,
  imageEditModelMap?: Record<string, string>,
): Record<string, ServiceCapabilities> | undefined {
  const imageServices = Object.entries(serviceApiProtocols ?? {})
    .filter(([, protocols]) => protocols.includes('openai-images'))
    .map(([service]) => service);
  if (imageServices.length === 0) return serviceCapabilities;
  const merged: Record<string, ServiceCapabilities> = { ...serviceCapabilities };
  for (const service of imageServices) {
    const configured = Object.hasOwn(merged, service) ? merged[service] : undefined;
    const editKey = service.trim().toLowerCase();
    const hasVeniceEditModel = Boolean(imageEditModelMap && Object.hasOwn(imageEditModelMap, editKey) && imageEditModelMap[editKey]);
    const supportedParameters = hasVeniceEditModel
      // `image` is what buyers require of an edit route (see buyer routing).
      ? Array.from(new Set([...(configured?.supportedParameters ?? []), 'image', 'moderation'])).sort()
      : configured?.supportedParameters;
    setOwnEntry(merged, service, {
      outputs: ['image'],
      ...configured,
      ...(flavor === 'venice'
        ? {
            inputs: hasVeniceEditModel ? ['text', 'image'] : ['text'],
            ...(supportedParameters ? { supportedParameters } : {}),
          }
        : {}),
    });
  }
  return merged;
}

function parseImageEditModelMap(raw: string | undefined): Record<string, string> | undefined {
  const key = 'ANTSEED_SERVICE_IMAGE_EDIT_MODEL_MAP_JSON';
  const parsed = parseJsonObject(raw, key);
  return parsed ? normalizeServiceModelMap(parsed, key) : undefined;
}

function validateVeniceEditModelMap(
  flavor: OpenAiCompatFlavor,
  allowedServices: string[],
  serviceApiProtocols: Record<string, ServiceApiProtocol[]> | undefined,
  imageEditModelMap: Record<string, string> | undefined,
): void {
  if (!imageEditModelMap) return;
  if (flavor !== 'venice') {
    throw new Error('ANTSEED_SERVICE_IMAGE_EDIT_MODEL_MAP_JSON is supported only for Venice upstreams');
  }

  // Normalized name → the service as advertised.
  const advertised = new Map(allowedServices.map((service) => [service.trim().toLowerCase(), service]));
  for (const service of Object.keys(imageEditModelMap)) {
    const advertisedService = advertised.get(service);
    if (advertisedService === undefined) {
      throw new Error(`Venice image edit model configured for unknown service "${service}"`);
    }
    if (!serviceApiProtocols?.[advertisedService]?.includes('openai-images')) {
      throw new Error(`Venice image edit model configured for non-image service "${service}"`);
    }
  }
}

const plugin: AntseedProviderPlugin = {
  name: 'openai',
  displayName: 'OpenAI-Compatible',
  version: '0.1.0',
  type: 'provider',
  description: 'Provide OpenAI-compatible API capacity (OpenAI, Together, OpenRouter, and similar)',
  configSchema: [
    { key: 'OPENAI_API_KEY', label: 'API Key', type: 'secret', required: true, description: 'OpenAI-compatible upstream API key' },
    { key: 'OPENAI_BASE_URL', label: 'Base URL', type: 'string', required: false, default: 'https://api.openai.com', description: 'OpenAI-compatible base URL' },
    { key: 'OPENAI_PROVIDER_FLAVOR', label: 'Provider Flavor', type: 'string', required: false, default: 'generic', description: 'Special handling profile: generic | openrouter | venice' },
    { key: 'OPENAI_UPSTREAM_PROVIDER', label: 'Upstream Provider', type: 'string', required: false, description: 'Optional OpenRouter provider selector value' },
    { key: 'OPENAI_EXTRA_HEADERS_JSON', label: 'Extra Headers JSON', type: 'string', required: false, description: 'Optional JSON object of extra headers' },
    { key: 'OPENAI_BODY_INJECT_JSON', label: 'Body Inject JSON', type: 'string', required: false, description: 'Optional JSON object merged into request body' },
    { key: 'OPENAI_STRIP_HEADER_PREFIXES', label: 'Strip Header Prefixes', type: 'string[]', required: false, description: 'Comma-separated header prefixes to strip before relay' },
    { key: 'ANTSEED_INPUT_USD_PER_MILLION', label: 'Input Price', type: 'number', required: false, default: 10, description: 'Input price in USD per 1M tokens' },
    { key: 'ANTSEED_OUTPUT_USD_PER_MILLION', label: 'Output Price', type: 'number', required: false, default: 10, description: 'Output price in USD per 1M tokens' },
    { key: 'ANTSEED_CACHED_INPUT_USD_PER_MILLION', label: 'Cached Input Price', type: 'number', required: false, description: 'Cached input price in USD per 1M tokens (defaults to input price)' },
    { key: 'ANTSEED_SERVICE_PRICING_JSON', label: 'Service Pricing JSON', type: 'string', required: false, description: 'Per-service pricing JSON' },
    { key: 'ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON', label: 'Service Unit Billing Models JSON', type: 'string', required: false, description: 'Per-service/protocol unit billing model JSON' },
    { key: 'ANTSEED_SERVICE_CAPABILITIES_JSON', label: 'Service Capabilities JSON', type: 'string', required: false, description: 'Per-service model capability JSON (contextWindow, maxOutputTokens, inputs, outputs, reasoning, toolUse, structuredOutput, supportedParameters)' },
    { key: 'ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON', label: 'Service Extra Protocols JSON', type: 'string', required: false, description: 'Per-text-service extra protocols: openai-responses and anthropic-messages (in addition to openai-chat-completions)' },
    { key: 'ANTSEED_MAX_CONCURRENCY', label: 'Max Concurrency', type: 'number', required: false, default: 10, description: 'Max concurrent requests' },
    { key: 'ANTSEED_ALLOWED_SERVICES', label: 'Allowed Services', type: 'string[]', required: false, description: 'Service allow-list' },
    { key: 'ANTSEED_SERVICE_ALIAS_MAP_JSON', label: 'Service Alias Map', type: 'string', required: false, description: 'JSON map of announced service → upstream model name (generic, works across all providers)' },
    { key: 'ANTSEED_SERVICE_IMAGE_EDIT_MODEL_MAP_JSON', label: 'Image Edit Model Map', type: 'string', required: false, description: 'JSON map of announced image service → Venice native edit model' },
    { key: 'OPENAI_PATH_REWRITE_JSON', label: 'Path Rewrite', type: 'string', required: false, description: 'JSON map of exact request paths to rewrite, e.g. {"/v1/chat/completions":"/v4/chat/completions"} for APIs that use a different version prefix' },
    { key: 'ANTSEED_FALLBACK_UPSTREAMS_JSON', label: 'Fallback Upstreams', type: 'string', required: false, description: 'JSON array of backup upstreams for the same services ({baseUrl, apiKey?, services?, serviceAliasMap?, pathRewrite?}), tried in order when the main upstream fails' },
  ],

  createProvider(config: Record<string, string>): Provider {
    const apiKey = config['OPENAI_API_KEY']?.trim() ?? '';
    if (!apiKey) {
      throw new Error('OPENAI_API_KEY is required');
    }

    const servicePricing = parseServicePricingJson(config['ANTSEED_SERVICE_PRICING_JSON']);
    const pricing: Provider['pricing'] = {
      defaults: {
        inputUsdPerMillion: parseNonNegativeNumber(config['ANTSEED_INPUT_USD_PER_MILLION'], 'ANTSEED_INPUT_USD_PER_MILLION', 10),
        outputUsdPerMillion: parseNonNegativeNumber(config['ANTSEED_OUTPUT_USD_PER_MILLION'], 'ANTSEED_OUTPUT_USD_PER_MILLION', 10),
        ...(config['ANTSEED_CACHED_INPUT_USD_PER_MILLION'] ? { cachedInputUsdPerMillion: parseNonNegativeNumber(config['ANTSEED_CACHED_INPUT_USD_PER_MILLION'], 'ANTSEED_CACHED_INPUT_USD_PER_MILLION', 0) } : {}),
      },
      ...(servicePricing ? { services: servicePricing } : {}),
    };

    const maxConcurrency = parseInt(config['ANTSEED_MAX_CONCURRENCY'] ?? '10', 10);
    if (Number.isNaN(maxConcurrency)) {
      throw new Error('ANTSEED_MAX_CONCURRENCY must be a valid number');
    }

    const allowedServices = parseCsv(config['ANTSEED_ALLOWED_SERVICES']);
    const configuredBaseUrl = config['OPENAI_BASE_URL']?.trim();
    const flavor = resolveFlavor(config['OPENAI_PROVIDER_FLAVOR'], configuredBaseUrl);
    const baseUrl = configuredBaseUrl && configuredBaseUrl.length > 0
      ? configuredBaseUrl
      : DEFAULT_BASE_URLS[flavor];
    const upstreamProvider = config['OPENAI_UPSTREAM_PROVIDER']?.trim();
    const bodyInject = parseJsonObject(config['OPENAI_BODY_INJECT_JSON'], 'OPENAI_BODY_INJECT_JSON') ?? {};
    if (flavor === 'openrouter' && upstreamProvider) {
      bodyInject['provider'] = { only: [upstreamProvider] };
    }
    const extraHeaders = parseExtraHeaders(config['OPENAI_EXTRA_HEADERS_JSON']);
    const stripHeaderPrefixes = parseCsv(config['OPENAI_STRIP_HEADER_PREFIXES']).map((entry) => entry.toLowerCase());
    const effectiveStripHeaderPrefixes = stripHeaderPrefixes.length > 0
      ? stripHeaderPrefixes
      : (flavor === 'openrouter' ? ['anthropic-', 'x-stainless-'] : []);

    const tokenProvider = new StaticTokenProvider(apiKey);
    const serviceRewriteMap = parseServiceAliasMap(config['ANTSEED_SERVICE_ALIAS_MAP_JSON']);
    const serviceApiProtocols = withExtraServiceApiProtocols(
      buildOpenAiServiceApiProtocols(allowedServices, flavor, serviceRewriteMap),
      config['ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON'],
    );
    const imageEditModelMap = parseImageEditModelMap(config['ANTSEED_SERVICE_IMAGE_EDIT_MODEL_MAP_JSON']);
    validateVeniceEditModelMap(flavor, allowedServices, serviceApiProtocols, imageEditModelMap);
    const serviceUnitBillingModels = parseServiceUnitBillingModelsJson(config['ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON']);
    const configuredCapabilities = withSpeechServiceCapabilityDefaults(serviceApiProtocols, withImageServiceCapabilityDefaults(
      serviceApiProtocols,
      parseServiceCapabilitiesJson(config['ANTSEED_SERVICE_CAPABILITIES_JSON']),
      flavor,
      imageEditModelMap,
    ));
    const pathRewrite = parseJsonObject(config['OPENAI_PATH_REWRITE_JSON'], 'OPENAI_PATH_REWRITE_JSON') as Record<string, string> | undefined;
    const fallbackUpstreams = parseFallbackUpstreamsJson(config['ANTSEED_FALLBACK_UPSTREAMS_JSON'])?.map((fallback) => ({
      baseUrl: fallback.baseUrl,
      ...(fallback.apiKey ? { authHeaderValue: `Bearer ${fallback.apiKey}` } : {}),
      ...(fallback.services ? { services: fallback.services } : {}),
      ...(fallback.serviceAliasMap ? { serviceRewriteMap: fallback.serviceAliasMap } : {}),
      ...(fallback.pathRewrite ? { pathRewrite: fallback.pathRewrite } : {}),
    }));
    // The listing describes the primary upstream's model, and only the formats `describedProtocols` names:
    // a service with another format, or that a fallback upstream may serve, can meet other levels.
    // Venice publishes its levels for `reasoning_effort`, so on Venice they describe Chat Completions only.
    const described = describedProtocols(pathRewrite, bodyInject)
      .filter((protocol) => flavor !== 'venice' || protocol === 'openai-chat-completions');
    // A service's own protocols, so a service named `constructor` never reads the map's prototype.
    const protocolsOf = (service: string) => (serviceApiProtocols && Object.hasOwn(serviceApiProtocols, service) ? serviceApiProtocols[service] : undefined);
    // Services only the primary upstream serves: the listing says nothing about a fallback upstream's model.
    const primaryOnlyServices = fallbackUpstreams
      ? allowedServices.filter((service) => !fallbackUpstreams.some((fallback) => fallbackServesService(fallback, service)))
      : allowedServices;
    const reasoningServices = primaryOnlyServices.filter((service) => (protocolsOf(service) ?? []).every((protocol) => described.includes(protocol)));
    // Venice lists them in `model_spec.capabilities`. OpenRouter lists levels per model but not per host,
    // so its catalogue is not read, whatever flavor the seller set for an OpenRouter base URL.
    const onOpenRouter = isOpenRouterUrl(baseUrl);
    const fillsReasoning = (flavor === 'generic' || flavor === 'venice') && !onOpenRouter
      && servicesAwaitingReasoning(reasoningServices, serviceApiProtocols, configuredCapabilities, OPENAI_LISTING_PROTOCOLS).length > 0;
    // A model's window and output cap hold whatever the effort or thinking switch, so token limits are read for
    // every text service unless there is no listing, the injection replaces the model, a fallback upstream (which
    // may have a smaller window) may serve the service, or one of its formats is sent to another deployment than
    // the one the listing describes (`tokenLimitProtocols`). OpenRouter's catalogue gives each model's largest
    // window across its hosts, and the host a request is routed to can enforce a smaller one, so it is not read,
    // whatever flavor the seller set.
    const tokenLimitsOf = onOpenRouter ? undefined
      : flavor === 'venice' ? veniceModelTokenLimits : flavor === 'generic' ? openAiModelEntryTokenLimits : undefined;
    const tokenLimitServices = tokenLimitsOf && !Object.hasOwn(bodyInject, 'model')
      ? servicesAwaitingTokenLimits(primaryOnlyServices, serviceApiProtocols, configuredCapabilities, tokenLimitProtocols(pathRewrite))
        // A service whose window is configured awaits only its output cap, which an injected cap leaves unfilled:
        // nothing to read for it.
        .filter((service) => !(injectsOutputCap(protocolsOf(service), bodyInject)
          && configuredCapabilities && Object.hasOwn(configuredCapabilities, service) && configuredCapabilities[service]?.contextWindow !== undefined))
      : [];
    const fills = fillsReasoning || tokenLimitServices.length > 0;
    // Filled in place by `fillCapabilities`, so the provider holds the object even when the seller configured none.
    const serviceCapabilities = configuredCapabilities ?? (fills ? {} : undefined);

    const modelOf = upstreamModelOf(serviceRewriteMap);
    // Upstreams that list each model's reasoning levels or token limits (by response shape) fill what the seller left unset.
    const fillFromListing = fills && serviceCapabilities
      ? () => announceUpstreamCapabilities({
          baseUrl,
          pathRewrite,
          // The headers a chat request carries, in the relay's order (extra headers after the key), filtered as the relay filters them.
          headers: stripRelayRequestHeaders({ authorization: `Bearer ${apiKey}`, ...extraHeaders }, { stripHeaderPrefixes: effectiveStripHeaderPrefixes }),
          reasoningServices: fillsReasoning ? reasoningServices : [],
          tokenLimitServices,
          tokenLimitsOf: tokenLimitsOf ?? (() => null),
          // An output cap the injection sets replaces the buyer's, so the model's own is not announced.
          injectsOutputCap: (service) => injectsOutputCap(protocolsOf(service), bodyInject),
          serviceApiProtocols,
          serviceCapabilities,
          upstreamModelOf: modelOf,
        })
      : undefined;

    const baseProvider = new BaseProvider({
      name: 'openai',
      services: allowedServices,
      pricing,
      ...(serviceApiProtocols ? { serviceApiProtocols } : {}),
      ...(serviceUnitBillingModels ? { serviceUnitBillingModels } : {}),
      ...(serviceCapabilities ? { serviceCapabilities } : {}),
      // The host calls it after `init()`, when it can reconcile same-name providers (`Provider.fillCapabilities`).
      fillCapabilities: fillFromListing,
      relay: {
        baseUrl,
        authHeaderName: 'authorization',
        authHeaderValue: `Bearer ${apiKey}`,
        tokenProvider,
        maxConcurrency,
        allowedServices,
        ...(serviceRewriteMap ? { serviceRewriteMap } : {}),
        ...(effectiveStripHeaderPrefixes.length > 0 ? { stripHeaderPrefixes: effectiveStripHeaderPrefixes } : {}),
        ...(Object.keys(bodyInject).length > 0 ? { injectJsonFields: bodyInject } : {}),
        ...(extraHeaders ? { extraHeaders } : {}),
        ...(pathRewrite ? { pathRewrite } : {}),
        ...(fallbackUpstreams ? { fallbackUpstreams } : {}),
      },
    });
    if (flavor !== 'venice') return baseProvider;
    // Venice lists each speech model's voices; announce them unless the seller listed its own.
    // Nothing is read from an OpenRouter base URL, whatever flavor the seller set.
    const announceSpeechVoices = serviceCapabilities && !onOpenRouter
      ? () => announceVeniceSpeechVoices(
          baseUrl,
          allowedServices,
          serviceApiProtocols,
          serviceCapabilities,
          modelOf,
        )
      : undefined;
    return new VeniceImageEditProvider(baseProvider, imageEditModelMap ?? {}, announceSpeechVoices);
  },
};

export default plugin;
