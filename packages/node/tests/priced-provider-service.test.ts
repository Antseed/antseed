import { describe, expect, it } from 'vitest';
import { isPricedProviderService, servicePricingOf } from '../src/index.js';

const zero = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
const unit = (priceUsd: number) => ({ 'irp-suggest': { version: 1 as const, components: [{ unit: 'completed_requests' as const, priceUsd }] } });

describe('isPricedProviderService', () => {
  it('uses the service rates, else the provider defaults, including cached input', () => {
    expect(isPricedProviderService({ pricing: { defaults: zero, services: { a: { inputUsdPerMillion: 0.6, outputUsdPerMillion: 0 } } } }, 'a')).toBe(true);
    expect(isPricedProviderService({ pricing: { defaults: { inputUsdPerMillion: 10, outputUsdPerMillion: 10 } } }, 'b')).toBe(true);
    expect(isPricedProviderService({ pricing: { defaults: { ...zero, cachedInputUsdPerMillion: 0.1 } } }, 'c')).toBe(true);
    expect(isPricedProviderService({ pricing: { defaults: { inputUsdPerMillion: 10, outputUsdPerMillion: 10 }, services: { d: zero } } }, 'd')).toBe(false);
  });

  it('counts a non-free unit billing model with zero token rates', () => {
    expect(isPricedProviderService({ pricing: { defaults: zero }, serviceUnitBillingModels: { r: unit(0.001) } }, 'r')).toBe(true);
    expect(isPricedProviderService({ pricing: { defaults: zero }, serviceUnitBillingModels: { r: unit(0) } }, 'r')).toBe(false);
    expect(isPricedProviderService({ pricing: { defaults: zero }, serviceUnitBillingModels: { other: unit(1) } }, 'r')).toBe(false);
  });

  it('prices constructor and __proto__ by their own entries only, else by the defaults', () => {
    const paid = { inputUsdPerMillion: 10, outputUsdPerMillion: 10 };
    // Parsed, as a plugin's pricing JSON is, so `__proto__` is the map's own entry.
    const others = () => JSON.parse('{"other":{"inputUsdPerMillion":0,"outputUsdPerMillion":0}}');
    for (const service of ['constructor', '__proto__']) {
      // Unpriced: the defaults decide.
      expect(isPricedProviderService({ pricing: { defaults: paid, services: others() } }, service), service).toBe(true);
      expect(isPricedProviderService({ pricing: { defaults: zero, services: others() } }, service), service).toBe(false);
      expect(servicePricingOf({ defaults: paid, services: others() }, service), service).toEqual(paid);
      // An own price wins over the defaults, either way.
      const own = (price: typeof paid) => JSON.parse(`{"${service}":${JSON.stringify(price)},"other":{"inputUsdPerMillion":1,"outputUsdPerMillion":1}}`);
      expect(isPricedProviderService({ pricing: { defaults: zero, services: own(paid) } }, service), service).toBe(true);
      expect(isPricedProviderService({ pricing: { defaults: paid, services: own(zero) } }, service), service).toBe(false);
      expect(servicePricingOf({ defaults: zero, services: own(paid) }, service), service).toEqual(paid);
      // A unit price counts only from the service's own entry.
      expect(isPricedProviderService({ pricing: { defaults: zero }, serviceUnitBillingModels: JSON.parse(`{"${service}":${JSON.stringify(unit(1))}}`) }, service), service).toBe(true);
      expect(isPricedProviderService({ pricing: { defaults: zero }, serviceUnitBillingModels: { other: unit(1) } }, service), service).toBe(false);
    }
  });
});
