import { describe, expect, it } from 'vitest';
import { parseServiceAliasMap, serviceAliasGroups, upstreamModelOf } from './service-alias.js';

describe('serviceAliasGroups', () => {
  it('groups the services an alias map would give one model, as it keys them', () => {
    expect(serviceAliasGroups(['demo', 'Demo', 'other', ' demo ', 'x', 'X'])).toEqual([['demo', 'Demo', ' demo '], ['x', 'X']]);
    expect(serviceAliasGroups(['a', 'b'])).toEqual([]);
    // The map itself keys them the same way.
    expect(parseServiceAliasMap(JSON.stringify({ ' Demo ': 'model' }))).toEqual({ demo: 'model' });
  });
});

describe('upstreamModelOf', () => {
  it('maps a service through its own alias entry, keyed as the map keys it, else to itself', () => {
    const modelOf = upstreamModelOf(parseServiceAliasMap(JSON.stringify({ Demo: 'upstream-model' })));
    expect(modelOf(' demo ')).toBe('upstream-model');
    expect(modelOf('other')).toBe('other');
    // An inherited property is not an alias.
    expect(modelOf('constructor')).toBe('constructor');
    expect(upstreamModelOf(undefined)('demo')).toBe('demo');
  });
});

describe('parseServiceAliasMap own entries', () => {
  it('keeps an alias for a service named __proto__, and resolves constructor only from its own entry', () => {
    const map = parseServiceAliasMap('{"__proto__":"model-p","other":"model-o"}');
    expect(map && Object.hasOwn(map, '__proto__')).toBe(true);
    expect(map && Object.getPrototypeOf(map)).toBe(Object.prototype);
    const modelOf = upstreamModelOf(map);
    expect(modelOf('__proto__')).toBe('model-p');
    expect(modelOf('constructor')).toBe('constructor');
  });
});
