import type { ServicePricing } from '@antseed/buyer-core/pricing';
import type { Provider, ProviderPricing, ProviderTokenPricingUsdPerMillion } from '../interfaces/seller-provider.js';
import { isFreeUnitBillingModel } from './unit.js';

/** A token price that charges something: a positive input, output or cached-input rate. */
export function isChargeablePrice(price: ServicePricing | undefined): price is ServicePricing {
  return Boolean(price && (price.inputUsdPerMillion > 0 || price.outputUsdPerMillion > 0 || (price.cachedInputUsdPerMillion ?? 0) > 0));
}

/** A provider's token price for a service: the service's own, else the provider's default. */
export function servicePriceOf(pricing: ProviderPricing, service: string | null): ProviderTokenPricingUsdPerMillion {
  return (service ? pricing.services?.[service] : undefined) ?? pricing.defaults;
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
  if (isChargeablePrice(servicePriceOf(provider.pricing, serviceId))) return true;
  return Object.values(provider.serviceUnitBillingModels?.[serviceId] ?? {})
    .some((model) => model !== undefined && !isFreeUnitBillingModel(model));
}
