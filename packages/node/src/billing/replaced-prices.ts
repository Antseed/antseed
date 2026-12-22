import type { ProviderPricing, ProviderTokenPricingUsdPerMillion } from '../interfaces/seller-provider.js';

/** Buyers refresh seller prices every 5 minutes: within this time after a change they can still act on the old one. */
const REPLACED_PRICE_VALID_MS = 10 * 60_000;

/** A provider's price for a service: its own, else the provider's default. */
function servicePriceOf(pricing: ProviderPricing, service: string | null): ProviderTokenPricingUsdPerMillion {
  return (service ? pricing.services?.[service] : undefined) ?? pricing.defaults;
}

function setPricing(target: ProviderPricing, { defaults, services }: ProviderPricing): void {
  target.defaults = defaults;
  if (services) target.services = services;
  else delete target.services;
}

/**
 * Token prices a running seller replaced. Each stays valid for 10 minutes, in
 * which a request costs the cheapest of the valid prices, each taken whole:
 * a cut applies at once and a raise 10 minutes later, when buyers that refresh
 * normally have read it. In memory only: a restart applies the configured
 * prices at once.
 */
export class ReplacedPrices {
  private _entries: { validUntil: number; target: ProviderPricing; pricing: ProviderPricing }[] = [];

  /** Replaces the contents of each provider's pricing object (wrappers share it). Returns how to undo that. */
  replace(updates: ReadonlyMap<ProviderPricing, ProviderPricing>, now = Date.now()): () => void {
    const before = this._entries;
    const replaced = [...updates.keys()].map((target) => ({ validUntil: now + REPLACED_PRICE_VALID_MS, target, pricing: { ...target } }));
    this._entries = [...before.filter((entry) => now < entry.validUntil), ...replaced];
    for (const [target, next] of updates) setPricing(target, next);
    return () => {
      this._entries = before;
      for (const { target, pricing } of replaced) setPricing(target, pricing);
    };
  }

  /** The replaced prices of `service` that are still valid. */
  validFor(pricing: ProviderPricing, service: string | null, now = Date.now()): ProviderTokenPricingUsdPerMillion[] {
    return this._entries
      .filter((entry) => entry.target === pricing && now < entry.validUntil)
      .map((entry) => servicePriceOf(entry.pricing, service));
  }
}
