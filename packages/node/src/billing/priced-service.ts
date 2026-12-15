import type { ServicePricing } from '@antseed/buyer-core/pricing';
import type { Provider, ProviderPricing, ProviderTokenPricingUsdPerMillion } from '../interfaces/seller-provider.js';
import { isFreeUnitBillingModel } from './unit.js';

/**
 * The token price a provider charges for `serviceId`: the service's own entry in
 * `pricing.services`, else the provider defaults. Only an own entry counts, so a
 * service named `constructor` or `__proto__` without a price of its own gets the
 * defaults, never a property every object inherits. Request billing, the same-name
 * start check and the paid or free split all read prices through this one rule.
 */
export function servicePricingOf(pricing: ProviderPricing, serviceId: string): ProviderTokenPricingUsdPerMillion {
  const services = pricing.services;
  const own = services && Object.hasOwn(services, serviceId) ? services[serviceId] : undefined;
  return own ?? pricing.defaults;
}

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
  if (isChargeablePrice(servicePricingOf(provider.pricing, serviceId))) return true;
  const unitBilling = provider.serviceUnitBillingModels;
  return Object.values((unitBilling && Object.hasOwn(unitBilling, serviceId) ? unitBilling[serviceId] : undefined) ?? {})
    .some((model) => model !== undefined && !isFreeUnitBillingModel(model));
}
