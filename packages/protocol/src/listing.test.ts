import { describe, expect, it } from 'vitest';
import { withListedProviderNames } from './listing.js';

describe('withListedProviderNames', () => {
  const named = (providers: string[], ...keys: string[]) =>
    Object.keys(withListedProviderNames({ providers, providerPricing: Object.fromEntries(keys.map((key) => [key, {}])) }).providerPricing);

  it('names a provider in every map as the provider list does', () => {
    const peer = { providers: ['a', 'B'], providerPricing: { A: 1, b: 2 }, providerServiceHealth: { a: 3 }, defaultInputUsdPerMillion: 4 };
    const { providerPricing, ...rest } = withListedProviderNames(peer);
    expect({ ...providerPricing }).toEqual({ a: 1, B: 2 });
    expect(rest).toEqual({ providers: ['a', 'B'], providerServiceHealth: { a: 3 }, defaultInputUsdPerMillion: 4 });
    expect(Object.keys(peer.providerPricing)).toEqual(['A', 'b']);
    expect(named(['__proto__'], '__PROTO__')).toEqual(['__proto__']);
  });

  it('leaves a key that could mean two providers, or none, as it is', () => {
    expect(named(['a', 'A'], 'A')).toEqual(['A']);
    expect(named(['Ab', 'aB'], 'ab')).toEqual(['ab']);
    expect(named(['a'], 'a', 'A')).toEqual(['a', 'A']);
    expect(named(['ab'], 'Ab', 'aB')).toEqual(['Ab', 'aB']);
    expect(named(['a'], 'b')).toEqual(['b']);
    expect(named([12 as unknown as string, 'a'], 'A')).toEqual(['a']);
  });

  it('returns the same peer when there is nothing to rename', () => {
    for (const peer of [{ providers: ['a'], providerPricing: { a: 1 } }, { providers: ['a'] }, { providerPricing: { A: 1 } }]) expect(withListedProviderNames(peer)).toBe(peer);
  });
});
