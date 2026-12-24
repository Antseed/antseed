import type { ServiceApiProtocol } from '@antseed/protocol/service-api';
import type { ServicePricing } from '@antseed/buyer-core/pricing';
import type { Provider } from '../interfaces/seller-provider.js';
import { isFreeUnitBillingModel } from './unit.js';

/** A token price that charges something: a positive input, output or cached-input rate. */
export function isChargeablePrice(price: ServicePricing | undefined): price is ServicePricing {
  return Boolean(price && (price.inputUsdPerMillion > 0 || price.outputUsdPerMillion > 0 || (price.cachedInputUsdPerMillion ?? 0) > 0));
}

/**
 * Whether a provider charges for `serviceId`: a positive input, output or
 * cached-input token rate (the service's own rates, else the provider
 * defaults), or any unit billing model that isn't free.
 */
export function isPricedProviderService(
  provider: Pick<Provider, 'pricing' | 'serviceUnitBillingModels'>,
  serviceId: string,
): boolean {
  if (isChargeablePrice(provider.pricing.services?.[serviceId] ?? provider.pricing.defaults)) return true;
  return Object.values(provider.serviceUnitBillingModels?.[serviceId] ?? {})
    .some((model) => model !== undefined && !isFreeUnitBillingModel(model));
}

/**
 * Resolve the protocol candidates and fallback protocol for billing a service
 * on `provider`, shared between request billing and free-route classification.
 */
export function resolveServiceProtocolCandidates(
  provider: Pick<Provider, 'serviceApiProtocols' | 'serviceUnitBillingModels'>,
  serviceId: string,
): {
  candidates: ServiceApiProtocol[];
  fallbackProtocol: ServiceApiProtocol;
} {
  const protocols = provider.serviceApiProtocols?.[serviceId];
  const billingProtocols = Object.keys(provider.serviceUnitBillingModels?.[serviceId] ?? {}) as ServiceApiProtocol[];
  // An omitted protocol list uses all configured unit-billing keys as candidates,
  // while an explicit empty list leaves no candidates and uses only the fallback.
  const candidates = protocols ?? billingProtocols;
  const fallbackProtocol = protocols?.[0] ?? billingProtocols[0] ?? 'openai-chat-completions';
  return { candidates, fallbackProtocol };
}

/**
 * Whether a provider exposes at least one selectable free route for `serviceId`
 * (zero token pricing, and either a non-unit-billed protocol or a free unit
 * billing model), matching request-handler protocol selection and fallback rules.
 */
export function hasFreeProviderRoute(
  provider: Pick<Provider, 'pricing' | 'serviceUnitBillingModels' | 'serviceApiProtocols'>,
  serviceId: string,
): boolean {
  if (isChargeablePrice(provider.pricing.services?.[serviceId] ?? provider.pricing.defaults)) return false;
  const unitModels = provider.serviceUnitBillingModels?.[serviceId];
  if (!unitModels) return true;
  const { candidates, fallbackProtocol } = resolveServiceProtocolCandidates(provider, serviceId);
  const selectable = candidates.length > 0 ? candidates : [fallbackProtocol];
  return selectable.some((protocol) => {
    const model = unitModels[protocol];
    return model === undefined || isFreeUnitBillingModel(model);
  });
}
