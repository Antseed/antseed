import { describe, expect, it } from 'vitest';
import { ownServiceEntry, servicePriceOf } from './service-price.js';

describe('service price', () => {
  const paid = { inputUsdPerMillion: 3, outputUsdPerMillion: 15 };
  const llama = { inputUsdPerMillion: 0.5, outputUsdPerMillion: 1 };

  it('reads only own entries, so an unpriced constructor gets the defaults', () => {
    expect(servicePriceOf({ defaults: paid, services: { llama } }, 'constructor')).toEqual(paid);
    expect(servicePriceOf({ defaults: paid, services: { llama } }, 'llama')).toEqual(llama);
    const own = JSON.parse('{"__proto__":{"inputUsdPerMillion":0.5,"outputUsdPerMillion":1}}') as Record<string, typeof paid>;
    expect(servicePriceOf({ defaults: paid, services: own }, '__proto__')).toEqual(llama);
  });

  it('finds no entry a map leaves out, whatever its name', () => {
    expect(ownServiceEntry({ llama } as Record<string, typeof paid>, 'constructor')).toBeUndefined();
    expect(ownServiceEntry({ llama: 'local' } as Record<string, string>, '__proto__')).toBeUndefined();
    expect(ownServiceEntry(undefined, 'llama')).toBeUndefined();
  });
});
