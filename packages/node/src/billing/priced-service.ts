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
 * Whether a provider exposes at least one selectable free route for `serviceId`
 * (zero token pricing, and either a non-unit-billed protocol or a free unit
 * billing model), matching request-handler pricing rules.
 */
export function hasFreeProviderRoute(
  provider: Pick<Provider, 'pricing' | 'serviceUnitBillingModels' | 'serviceApiProtocols'>,
  serviceId: string,
): boolean {
  if (isChargeablePrice(provider.pricing.services?.[serviceId] ?? provider.pricing.defaults)) return false;
  const unitModels = provider.serviceUnitBillingModels?.[serviceId];
  if (!unitModels) return true;
  const definedEntries = Object.entries(unitModels).filter(([, model]) => model !== undefined);
  if (definedEntries.length === 0) return true;
  const protocols = provider.serviceApiProtocols?.[serviceId];
  if (protocols && protocols.length > 0) {
    return protocols.some((protocol) => {
      const model = unitModels[protocol as keyof typeof unitModels];
      return model === undefined || isFreeUnitBillingModel(model);
    });
  }
  return definedEntries.some(([, model]) => isFreeUnitBillingModel(model!));
}
