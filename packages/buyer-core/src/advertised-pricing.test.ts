import { describe, it, expect } from 'vitest';
import {
  advertisedPeerDefaultPricing,
  buildAdvertisedServicePricingMap,
  resolveAdvertisedSessionPricing,
} from './advertised-pricing.js';

describe('advertisedPeerDefaultPricing', () => {
  it('returns undefined when neither input nor output default is set', () => {
    expect(advertisedPeerDefaultPricing({})).toBeUndefined();
    expect(advertisedPeerDefaultPricing({ defaultCachedInputUsdPerMillion: 0.5 })).toBeUndefined();
  });

  it('fills an unset input or output side with 0 and preserves optional cached rate', () => {
    expect(advertisedPeerDefaultPricing({ defaultInputUsdPerMillion: 3 })).toEqual({
      inputUsdPerMillion: 3,
      outputUsdPerMillion: 0,
    });
    expect(advertisedPeerDefaultPricing({ defaultOutputUsdPerMillion: 15 })).toEqual({
      inputUsdPerMillion: 0,
      outputUsdPerMillion: 15,
    });
    expect(advertisedPeerDefaultPricing({
      defaultInputUsdPerMillion: 3,
      defaultOutputUsdPerMillion: 15,
      defaultCachedInputUsdPerMillion: 0.3,
    })).toEqual({
      inputUsdPerMillion: 3,
      outputUsdPerMillion: 15,
      cachedInputUsdPerMillion: 0.3,
    });
  });
});

describe('buildAdvertisedServicePricingMap & resolveAdvertisedSessionPricing', () => {
  const peer = {
    defaultInputUsdPerMillion: 1,
    defaultOutputUsdPerMillion: 2,
    providerPricing: {
      first: {
        defaults: { inputUsdPerMillion: 10, outputUsdPerMillion: 20 },
        services: {
          'claude-sonnet': { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
          'gpt-only-first': { inputUsdPerMillion: 4, outputUsdPerMillion: 8, cachedInputUsdPerMillion: 0.4 },
        },
      },
      second: {
        defaults: { inputUsdPerMillion: 30, outputUsdPerMillion: 40 },
        services: {
          'claude-sonnet': { inputUsdPerMillion: 5, outputUsdPerMillion: 15 },
        },
      },
    },
  };

  it('uses last-provider-wins precedence across providerPricing entries', () => {
    const map = buildAdvertisedServicePricingMap(peer.providerPricing);
    expect(map['claude-sonnet']).toEqual({
      inputUsdPerMillion: 5,
      outputUsdPerMillion: 15,
      cachedInputUsdPerMillion: undefined,
    });
    expect(map['gpt-only-first']).toEqual({
      inputUsdPerMillion: 4,
      outputUsdPerMillion: 8,
      cachedInputUsdPerMillion: 0.4,
    });
    expect(resolveAdvertisedSessionPricing(peer, 'claude-sonnet')).toEqual({
      inputUsdPerMillion: 5,
      outputUsdPerMillion: 15,
    });
    expect(resolveAdvertisedSessionPricing(peer, 'gpt-only-first')).toEqual({
      inputUsdPerMillion: 4,
      outputUsdPerMillion: 8,
      cachedInputUsdPerMillion: 0.4,
    });
  });

  it('holds only the advertised services, whatever their names', () => {
    const empty = buildAdvertisedServicePricingMap(undefined);
    const price = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
    for (const name of ['toString', 'constructor', '__proto__']) {
      expect(empty[name]).toBeUndefined();
      const map = buildAdvertisedServicePricingMap({
        provider: { defaults: price, services: Object.fromEntries([[name, price]]) },
      });
      expect(Object.keys(map)).toEqual([name]);
      expect(map[name]).toMatchObject(price);
      expect(map['unknown-model']).toBeUndefined();
    }
  });

  it('falls back to peer defaults when service is absent or matches a prototype key', () => {
    expect(resolveAdvertisedSessionPricing(peer, 'unknown-model')).toEqual({
      inputUsdPerMillion: 1,
      outputUsdPerMillion: 2,
    });
    expect(resolveAdvertisedSessionPricing(peer, 'toString')).toEqual({
      inputUsdPerMillion: 1,
      outputUsdPerMillion: 2,
    });
    expect(resolveAdvertisedSessionPricing(peer, null)).toEqual({
      inputUsdPerMillion: 1,
      outputUsdPerMillion: 2,
    });
  });
});
