import type { Provider, ProviderPricing, ProviderTokenPricingUsdPerMillion } from '../interfaces/seller-provider.js';
import { isChargeablePrice } from './priced-service.js';

/**
 * A replaced price also holds for channels opened this long after the change:
 * buyers refresh seller prices every 5 minutes, and a channel can be waiting
 * for its on-chain reserve when the price changes.
 */
const REPLACED_PRICE_GRACE_MS = 10 * 60_000;

/** A provider's price for a service: its own, else the provider's default. */
function servicePriceOf(pricing: ProviderPricing, service: string | null): ProviderTokenPricingUsdPerMillion {
  return (service ? pricing.services?.[service] : undefined) ?? pricing.defaults;
}

/** The lower of two prices, rate by rate. Cached input without a rate of its own costs the input rate. */
function lowerPrice(a: ProviderTokenPricingUsdPerMillion, b: ProviderTokenPricingUsdPerMillion): ProviderTokenPricingUsdPerMillion {
  return {
    inputUsdPerMillion: Math.min(a.inputUsdPerMillion, b.inputUsdPerMillion),
    outputUsdPerMillion: Math.min(a.outputUsdPerMillion, b.outputUsdPerMillion),
    cachedInputUsdPerMillion: Math.min(a.cachedInputUsdPerMillion ?? a.inputUsdPerMillion, b.cachedInputUsdPerMillion ?? b.inputUsdPerMillion),
  };
}

/**
 * Token prices a running seller replaced. A buyer checks each charge against
 * both the price its channel opened at and the seller's latest announced one,
 * so an open channel is billed the lowest price since it opened: a cut applies
 * to it at once, a raise only to channels opened later. In memory only: after
 * a restart every channel is billed the configured price.
 */
export class ReplacedPrices {
  private _entries: { replacedAt: number; provider: Provider; pricing: ProviderPricing }[] = [];

  get isEmpty(): boolean {
    return this._entries.length === 0;
  }

  /** Replaces a provider's prices in place (agent wrappers share the object). Requests already running keep the price they started with. */
  replace(provider: Provider, next: ProviderPricing, now = Date.now()): void {
    this._entries.push({ replacedAt: now, provider, pricing: { ...provider.pricing } });
    provider.pricing.defaults = next.defaults;
    if (next.services) provider.pricing.services = next.services;
    else delete provider.pricing.services;
  }

  /** Forgets the prices no open channel (the oldest opened at `oldestChannelOpenedAt`) or later one can be billed. */
  prune(oldestChannelOpenedAt: number, now = Date.now()): void {
    const oldest = Math.min(oldestChannelOpenedAt, now);
    this._entries = this._entries.filter((entry) => oldest < entry.replacedAt + REPLACED_PRICE_GRACE_MS);
  }

  /** What a channel opened at `openedAt` pays for `service`. */
  priceForChannel(provider: Provider, service: string | null, openedAt: number): ProviderTokenPricingUsdPerMillion {
    const live = servicePriceOf(provider.pricing, service);
    const prices = [live, ...this._entries
      .filter((entry) => entry.provider === provider && openedAt < entry.replacedAt + REPLACED_PRICE_GRACE_MS)
      .map((entry) => servicePriceOf(entry.pricing, service))];
    if (prices.length === 1) return live;
    const lowest = prices.reduce(lowerPrice);
    // Two paid prices can have a free lowest (one charges only input, the other only output): that must not serve for free.
    return !isChargeablePrice(lowest) && prices.every(isChargeablePrice) ? live : lowest;
  }
}
