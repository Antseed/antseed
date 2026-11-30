import { describe, expect, it } from 'vitest';
import { parseServiceAliasMap, serviceAliasGroups } from './service-alias.js';

describe('serviceAliasGroups', () => {
  it('groups the services an alias map would give one model, as it keys them', () => {
    expect(serviceAliasGroups(['demo', 'Demo', 'other', ' demo ', 'x', 'X'])).toEqual([['demo', 'Demo', ' demo '], ['x', 'X']]);
    expect(serviceAliasGroups(['a', 'b'])).toEqual([]);
    // The map itself keys them the same way.
    expect(parseServiceAliasMap(JSON.stringify({ ' Demo ': 'model' }))).toEqual({ demo: 'model' });
  });
});
