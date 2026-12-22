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
