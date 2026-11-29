import { describe, expect, it } from 'vitest';
import { parseServiceAliasMap, serviceAliasCollisions } from './service-alias.js';

describe('serviceAliasCollisions', () => {
  it('pairs the services an alias map would give one model, as it keys them', () => {
    expect(serviceAliasCollisions(['demo', 'Demo', 'other', ' demo '])).toEqual([['demo', 'Demo'], ['Demo', ' demo ']]);
    expect(serviceAliasCollisions(['a', 'b'])).toEqual([]);
    // The map itself keys them the same way.
    expect(parseServiceAliasMap(JSON.stringify({ ' Demo ': 'model' }))).toEqual({ demo: 'model' });
  });
});
