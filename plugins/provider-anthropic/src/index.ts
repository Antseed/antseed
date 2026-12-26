import type { AntseedProviderPlugin, Provider } from '@antseed/node';
import {
  ANTHROPIC_DEFAULT_VERSION,
  ANTHROPIC_LISTING_PROTOCOLS,
  BaseProvider,
  StaticTokenProvider,
  announceAnthropicCapabilities,
  anthropicMessagesRelay,
  buildServiceApiProtocols,
  parseNonNegativeNumber,
  parseServiceAliasMap,
  parseServiceCapabilitiesJson,
  parseServicePricingJson,
  servicesAwaitingReasoning,
  servicesAwaitingTokenLimits,
  upstreamModelOf,
} from '@antseed/provider-core';

const ANTHROPIC_BASE_URL = 'https://api.anthropic.com';

const plugin: AntseedProviderPlugin = {
  name: 'anthropic',
  displayName: 'Anthropic',
  version: '0.1.0',
  type: 'provider',
  description: 'Provide Anthropic API capacity using an API key',
  configSchema: [
    { key: 'ANTHROPIC_API_KEY', label: 'API Key', type: 'secret', required: true, description: 'Anthropic API key' },
    { key: 'ANTSEED_INPUT_USD_PER_MILLION', label: 'Input Price', type: 'number', required: false, default: 10, description: 'Input price in USD per 1M tokens' },
    { key: 'ANTSEED_OUTPUT_USD_PER_MILLION', label: 'Output Price', type: 'number', required: false, default: 10, description: 'Output price in USD per 1M tokens' },
    { key: 'ANTSEED_CACHED_INPUT_USD_PER_MILLION', label: 'Cached Input Price', type: 'number', required: false, description: 'Cached input price in USD per 1M tokens (defaults to input price)' },
    { key: 'ANTSEED_SERVICE_PRICING_JSON', label: 'Service Pricing JSON', type: 'string', required: false, description: 'Per-service pricing JSON' },
    { key: 'ANTSEED_MAX_CONCURRENCY', label: 'Max Concurrency', type: 'number', required: false, default: 10, description: 'Max concurrent requests' },
    { key: 'ANTSEED_ALLOWED_SERVICES', label: 'Allowed Services', type: 'string[]', required: false, description: 'Service allow-list' },
    { key: 'ANTSEED_SERVICE_ALIAS_MAP_JSON', label: 'Service Alias Map', type: 'string', required: false, description: 'JSON map of announced service → upstream model name' },
    { key: 'ANTSEED_SERVICE_CAPABILITIES_JSON', label: 'Service Capabilities JSON', type: 'string', required: false, description: 'Per-service model capability JSON' },
  ],

  createProvider(config: Record<string, string>): Provider {
    const apiKey = config['ANTHROPIC_API_KEY'];
    if (!apiKey) {
      throw new Error('ANTHROPIC_API_KEY is required');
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

    const allowedServices = config['ANTSEED_ALLOWED_SERVICES']
      ? config['ANTSEED_ALLOWED_SERVICES'].split(',').map((s: string) => s.trim())
      : [];

    const tokenProvider = new StaticTokenProvider(apiKey);
    const serviceApiProtocols = buildServiceApiProtocols(allowedServices, 'anthropic-messages');
    const serviceRewriteMap = parseServiceAliasMap(config['ANTSEED_SERVICE_ALIAS_MAP_JSON']);
    const configuredCapabilities = parseServiceCapabilitiesJson(config['ANTSEED_SERVICE_CAPABILITIES_JSON']);
    const fills = servicesAwaitingReasoning(allowedServices, serviceApiProtocols, configuredCapabilities, ANTHROPIC_LISTING_PROTOCOLS).length > 0
      || servicesAwaitingTokenLimits(allowedServices, serviceApiProtocols, configuredCapabilities).length > 0;
    // Filled in place by `fillCapabilities`, so the provider holds the object even when the seller configured none.
    const serviceCapabilities = configuredCapabilities ?? (fills ? {} : undefined);
    // The Models API lists each model's effort levels, context window and output cap; fill what the seller left unset.
    const fillFromModels = fills && serviceCapabilities
      ? () => announceAnthropicCapabilities(
          ANTHROPIC_BASE_URL,
          // The headers the relay sends with a Messages request that names no version.
          { 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_DEFAULT_VERSION },
          allowedServices,
          serviceApiProtocols,
          serviceCapabilities,
          upstreamModelOf(serviceRewriteMap),
        )
      : undefined;

    return new BaseProvider({
      name: 'anthropic',
      services: allowedServices,
      pricing,
      ...(serviceApiProtocols ? { serviceApiProtocols } : {}),
      ...(serviceCapabilities ? { serviceCapabilities } : {}),
      // The host calls it after `init()`, when it can reconcile same-name providers (`Provider.fillCapabilities`).
      fillCapabilities: fillFromModels,
      relay: {
        ...anthropicMessagesRelay,
        baseUrl: ANTHROPIC_BASE_URL,
        authHeaderName: 'x-api-key',
        authHeaderValue: '',
        tokenProvider,
        maxConcurrency,
        allowedServices,
        serviceRewriteMap,
      },
    });
  },
};

export default plugin;
