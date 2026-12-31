import type { AntseedRouterPlugin, TokenPricingUsdPerMillion } from '@antseed/node';
import { WELL_KNOWN_TOOL_HINTS, formatToolHints } from '@antseed/router-core';
import { LocalRouter, type BuyerMaxPricingConfig } from './router.js';

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** One level of the buyer's price caps. Without a cached-input cap, the router caps cached input at the input cap. */
function parsePricingLevel(raw: unknown, path: string): TokenPricingUsdPerMillion {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`ANTSEED_MAX_PRICING_JSON.${path} must be an object`);
  }
  const level = raw as Record<string, unknown>;
  const input = level['inputUsdPerMillion'];
  const output = level['outputUsdPerMillion'];
  if (!isNonNegativeFinite(input) || !isNonNegativeFinite(output)) {
    throw new Error(`ANTSEED_MAX_PRICING_JSON.${path} must include non-negative inputUsdPerMillion/outputUsdPerMillion`);
  }
  const cached = level['cachedInputUsdPerMillion'];
  if (cached === undefined || cached === null) return { inputUsdPerMillion: input, outputUsdPerMillion: output };
  if (!isNonNegativeFinite(cached)) {
    throw new Error(`ANTSEED_MAX_PRICING_JSON.${path}.cachedInputUsdPerMillion must be a non-negative number`);
  }
  return { inputUsdPerMillion: input, outputUsdPerMillion: output, cachedInputUsdPerMillion: cached };
}

function parseMaxPricingJson(raw: string | undefined): BuyerMaxPricingConfig | undefined {
  if (!raw) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error('ANTSEED_MAX_PRICING_JSON must be valid JSON');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('ANTSEED_MAX_PRICING_JSON must be an object');
  }

  const root = parsed as Record<string, unknown>;
  const result: BuyerMaxPricingConfig = { defaults: parsePricingLevel(root['defaults'], 'defaults') };

  const providersRaw = root['providers'];
  if (providersRaw !== undefined) {
    if (!providersRaw || typeof providersRaw !== 'object' || Array.isArray(providersRaw)) {
      throw new Error('ANTSEED_MAX_PRICING_JSON.providers must be an object');
    }

    const providersOut: NonNullable<BuyerMaxPricingConfig['providers']> = {};
    for (const [provider, rawProviderConfig] of Object.entries(providersRaw as Record<string, unknown>)) {
      if (!rawProviderConfig || typeof rawProviderConfig !== 'object' || Array.isArray(rawProviderConfig)) {
        throw new Error(`ANTSEED_MAX_PRICING_JSON.providers.${provider} must be an object`);
      }

      const providerObj = rawProviderConfig as Record<string, unknown>;
      const providerOut: NonNullable<BuyerMaxPricingConfig['providers']>[string] = {};

      const providerDefaults = providerObj['defaults'];
      if (providerDefaults !== undefined) {
        providerOut.defaults = parsePricingLevel(providerDefaults, `providers.${provider}.defaults`);
      }

      const servicePricing = providerObj['services'];
      if (servicePricing !== undefined) {
        if (!servicePricing || typeof servicePricing !== 'object' || Array.isArray(servicePricing)) {
          throw new Error(`ANTSEED_MAX_PRICING_JSON.providers.${provider}.services must be an object`);
        }

        const servicesOut: NonNullable<BuyerMaxPricingConfig['providers']>[string]['services'] = {};
        for (const [service, servicePricingRaw] of Object.entries(servicePricing as Record<string, unknown>)) {
          servicesOut[service] = parsePricingLevel(servicePricingRaw, `providers.${provider}.services.${service}`);
        }

        if (Object.keys(servicesOut).length > 0) {
          providerOut.services = servicesOut;
        }
      }

      providersOut[provider] = providerOut;
    }

    if (Object.keys(providersOut).length > 0) {
      result.providers = providersOut;
    }
  }

  return result;
}

const plugin: AntseedRouterPlugin = {
  name: 'local',
  displayName: 'Local Router',
  version: '0.1.0',
  type: 'router',
  description: 'Local router for Claude Code, Aider, Continue.dev, OpenAI Codex',
  configSchema: [
    { key: 'ANTSEED_MIN_REPUTATION', label: 'Min Reputation', type: 'number', required: false, default: 0, description: 'Min peer reputation 0-100' },
    { key: 'ANTSEED_MAX_PRICING_JSON', label: 'Max Pricing JSON', type: 'string', required: false, description: 'Buyer max pricing JSON' },
    { key: 'ANTSEED_MAX_FAILURES', label: 'Max Failures', type: 'number', required: false, default: 3, description: 'Max consecutive failures before excluding peer' },
    { key: 'ANTSEED_FAILURE_COOLDOWN_MS', label: 'Failure Cooldown (ms)', type: 'number', required: false, default: 30000, description: 'Cooldown after repeated failures (ms)' },
    { key: 'ANTSEED_MAX_PEER_STALENESS_MS', label: 'Max Peer Staleness (ms)', type: 'number', required: false, default: 300000, description: 'Peer staleness horizon (ms)' },
  ],
  createRouter(config: Record<string, string>) {
    const minReputation = config['ANTSEED_MIN_REPUTATION'] ? parseInt(config['ANTSEED_MIN_REPUTATION'], 10) : undefined;
    if (minReputation !== undefined && Number.isNaN(minReputation)) {
      throw new Error('ANTSEED_MIN_REPUTATION must be a valid number');
    }
    const maxPricing = parseMaxPricingJson(config['ANTSEED_MAX_PRICING_JSON']);
    const maxFailures = config['ANTSEED_MAX_FAILURES'] ? parseInt(config['ANTSEED_MAX_FAILURES'], 10) : undefined;
    if (maxFailures !== undefined && Number.isNaN(maxFailures)) {
      throw new Error('ANTSEED_MAX_FAILURES must be a valid number');
    }
    const failureCooldownMs = config['ANTSEED_FAILURE_COOLDOWN_MS'] ? parseInt(config['ANTSEED_FAILURE_COOLDOWN_MS'], 10) : undefined;
    if (failureCooldownMs !== undefined && Number.isNaN(failureCooldownMs)) {
      throw new Error('ANTSEED_FAILURE_COOLDOWN_MS must be a valid number');
    }
    const maxPeerStalenessMs = config['ANTSEED_MAX_PEER_STALENESS_MS'] ? parseInt(config['ANTSEED_MAX_PEER_STALENESS_MS'], 10) : undefined;
    if (maxPeerStalenessMs !== undefined && Number.isNaN(maxPeerStalenessMs)) {
      throw new Error('ANTSEED_MAX_PEER_STALENESS_MS must be a valid number');
    }
    return new LocalRouter({
      minReputation,
      maxPricing,
      maxFailures,
      failureCooldownMs,
      maxPeerStalenessMs,
    });
  },
};

export default plugin;

export const TOOL_HINTS = WELL_KNOWN_TOOL_HINTS;
export { formatToolHints };
