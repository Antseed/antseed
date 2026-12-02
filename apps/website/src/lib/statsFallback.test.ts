import assert from 'node:assert/strict';
import {test} from 'node:test';
import {pickStatsLink, STATS_LINKS} from './statsFallback.ts';

test('a stats link shows its own href and label until AntSeedStats is found down', () => {
  assert.deepEqual(pickStatsLink(STATS_LINKS.livePrices, false), STATS_LINKS.livePrices);
  assert.equal(pickStatsLink(STATS_LINKS.home, false).label, 'AntSeedStats');
});

test('while AntSeedStats is down, live data goes to the Antscan marketplace', () => {
  assert.equal(pickStatsLink(STATS_LINKS.livePrices, true).href, 'https://antscan.co/view/marketplace');
  assert.equal(pickStatsLink(STATS_LINKS.freeOffers, true).href, 'https://antscan.co/view/marketplace');
  // no fallback label: the link keeps its own ("Live prices")
  assert.equal(pickStatsLink(STATS_LINKS.livePrices, true).label, undefined);
});

test('while AntSeedStats is down, a link to the site itself goes to Antscan and says so', () => {
  assert.deepEqual(pickStatsLink(STATS_LINKS.home, true), {href: 'https://antscan.co', label: 'Antscan'});
});
