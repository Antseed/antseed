import type { AntseedProviderPlugin, Provider, ServiceApiProtocol } from '@antseed/node';
import {
  ANTHROPIC_DEFAULT_VERSION,
  ANTHROPIC_LISTING_PROTOCOLS,
  BaseProvider,
  announceAnthropicReasoning,
  anthropicMessagesRelay,
  parseServiceAliasMap,
  parseServiceCapabilitiesJson,
  parseServicePricingJson,
  servicesAwaitingReasoning,
  upstreamModelOf,
} from '@antseed/provider-core';
import { ClaudeCodeTokenProvider } from './claude-code-token.js';

const ANTHROPIC_BASE_URL = 'https://api.anthropic.com';

function parseNonNegativeNumber(raw: string | undefined, key: string, fallback: number): number {
  const parsed = raw === undefined ? fallback : Number.parseFloat(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${key} must be a non-negative number`);
  }
  return parsed;
}

function buildServiceApiProtocols(
  services: string[],
  protocol: ServiceApiProtocol,
): Record<string, ServiceApiProtocol[]> | undefined {
  if (services.length === 0) return undefined;
  return Object.fromEntries(services.map((service) => [service, [protocol]]));
}

const plugin: AntseedProviderPlugin = {
  name: 'claude-code',
  displayName: 'Claude Code',
  version: '0.1.0',
  type: 'provider',
  description: 'Claude Code keychain provider (testing and development only)',
  configSchema: [
    { key: 'ANTSEED_INPUT_USD_PER_MILLION', label: 'Input Price', type: 'number', required: false, default: 10, description: 'Input price in USD per 1M tokens' },
    { key: 'ANTSEED_OUTPUT_USD_PER_MILLION', label: 'Output Price', type: 'number', required: false, default: 10, description: 'Output price in USD per 1M tokens' },
    { key: 'ANTSEED_CACHED_INPUT_USD_PER_MILLION', label: 'Cached Input Price', type: 'number', required: false, description: 'Cached input price in USD per 1M tokens (defaults to input price)' },
    { key: 'ANTSEED_MAX_CONCURRENCY', label: 'Max Concurrency', type: 'number', required: false, default: 10, description: 'Max concurrent requests' },
    { key: 'ANTSEED_ALLOWED_SERVICES', label: 'Allowed Services', type: 'string[]', required: false, description: 'Service allow-list' },
    { key: 'ANTSEED_SERVICE_PRICING_JSON', label: 'Service Pricing JSON', type: 'string', required: false, description: 'Per-service pricing JSON' },
    { key: 'ANTSEED_SERVICE_ALIAS_MAP_JSON', label: 'Service Alias Map', type: 'string', required: false, description: 'JSON map of announced service → upstream model name' },
    { key: 'ANTSEED_SERVICE_CAPABILITIES_JSON', label: 'Service Capabilities JSON', type: 'string', required: false, description: 'Per-service model capability JSON' },
  ],

  createProvider(config: Record<string, string>): Provider {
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

    const tokenProvider = new ClaudeCodeTokenProvider();
    const serviceApiProtocols = buildServiceApiProtocols(allowedServices, 'anthropic-messages');
    const serviceRewriteMap = parseServiceAliasMap(config['ANTSEED_SERVICE_ALIAS_MAP_JSON']);
    const configuredCapabilities = parseServiceCapabilitiesJson(config['ANTSEED_SERVICE_CAPABILITIES_JSON']);
    const fillsReasoning = servicesAwaitingReasoning(allowedServices, serviceApiProtocols, configuredCapabilities, ANTHROPIC_LISTING_PROTOCOLS).length > 0;
    // Filled in place by `fillCapabilities`, so the provider holds the object even when the seller configured none.
    const serviceCapabilities = configuredCapabilities ?? (fillsReasoning ? {} : undefined);
    const extraHeaders = { 'anthropic-beta': 'oauth-2025-04-20' };
    // The Models API lists each model's effort levels; fill the lists the seller left unset, with the relay's token and headers.
    const fillReasoning = fillsReasoning && serviceCapabilities
      ? async () => announceAnthropicReasoning(
          ANTHROPIC_BASE_URL,
          { authorization: `Bearer ${await tokenProvider.getToken()}`, ...extraHeaders, 'anthropic-version': ANTHROPIC_DEFAULT_VERSION },
          allowedServices,
          serviceApiProtocols,
          serviceCapabilities,
          upstreamModelOf(serviceRewriteMap),
        )
      : undefined;

    return new BaseProvider({
      name: 'claude-code',
      services: allowedServices,
      pricing,
      ...(serviceApiProtocols ? { serviceApiProtocols } : {}),
      ...(serviceCapabilities ? { serviceCapabilities } : {}),
      // The host calls it after `init()`, when it can reconcile same-name providers (`Provider.fillCapabilities`).
      fillCapabilities: fillReasoning,
      relay: {
        ...anthropicMessagesRelay,
        baseUrl: ANTHROPIC_BASE_URL,
        authHeaderName: 'authorization',
        authHeaderValue: '',
        tokenProvider,
        maxConcurrency,
        allowedServices,
        serviceRewriteMap,
        extraHeaders,
        // Anthropic rejects newer models by the Claude Code version in the buyer's `claude-cli/<version>`.
        forwardClientUserAgent: /^claude-cli\//,
      },
    });
  },
};

export default plugin;
