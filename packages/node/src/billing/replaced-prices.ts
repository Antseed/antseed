import type { Provider, ProviderPricing, ProviderTokenPricingUsdPerMillion } from '../interfaces/seller-provider.js';

/** Buyers refresh seller prices every 5 minutes: within this time after a change they can still act on the old one. */
const REPLACED_PRICE_VALID_MS = 10 * 60_000;

/** A provider's price for a service: its own, else the provider's default. */
function servicePriceOf(pricing: ProviderPricing, service: string | null): ProviderTokenPricingUsdPerMillion {
  return (service ? pricing.services?.[service] : undefined) ?? pricing.defaults;
}

/**
 * Token prices a running seller replaced. Each stays valid for 10 minutes, in
 * which a request costs the cheapest of the valid prices, each taken whole:
 * a cut applies at once and a raise 10 minutes later, when buyers that refresh
 * normally have read it. In memory only: a restart applies the configured
 * prices at once.
 */
export class ReplacedPrices {
  private _entries: { validUntil: number; provider: Provider; pricing: ProviderPricing }[] = [];

  /** Replaces a provider's prices in place (agent wrappers share the object). */
  replace(provider: Provider, next: ProviderPricing, now = Date.now()): void {
    this._entries = this._entries.filter((entry) => now < entry.validUntil);
    this._entries.push({ validUntil: now + REPLACED_PRICE_VALID_MS, provider, pricing: { ...provider.pricing } });
    provider.pricing.defaults = next.defaults;
    if (next.services) provider.pricing.services = next.services;
    else delete provider.pricing.services;
  }

  /** The replaced prices of `service` that are still valid. */
  validFor(provider: Provider, service: string | null, now = Date.now()): ProviderTokenPricingUsdPerMillion[] {
    return this._entries
      .filter((entry) => entry.provider === provider && now < entry.validUntil)
      .map((entry) => servicePriceOf(entry.pricing, service));
  }
}
