import assert from 'node:assert/strict';
import {test} from 'node:test';
import {antscanFallback} from './statsFallback.ts';

test('live prices and models fall back to the Antscan marketplace', () => {
  assert.equal(antscanFallback('https://antseedstats.com/network'), 'https://antscan.co/view/marketplace');
  assert.equal(antscanFallback('https://antseedstats.com/models/kimi-k3'), 'https://antscan.co/view/marketplace');
  assert.equal(antscanFallback('https://antseedstats.com/staking/free'), 'https://antscan.co/view/marketplace');
});

test('sellers fall back to Antscan sellers', () => {
  assert.equal(antscanFallback('https://antseedstats.com/sellers'), 'https://antscan.co/view/sellers');
  assert.equal(antscanFallback('https://www.antseedstats.com/sellers?sort=volume'), 'https://antscan.co/view/sellers');
});

test('links that name AntSeedStats itself stay (the ecosystem card, the footer)', () => {
  assert.equal(antscanFallback('https://antseedstats.com'), null);
  assert.equal(antscanFallback('https://antseedstats.com/'), null);
  assert.equal(antscanFallback('https://antseedstats.com/faq'), null);
});

test('other links are left alone', () => {
  assert.equal(antscanFallback('https://antscan.co/view/marketplace'), null);
  assert.equal(antscanFallback('https://notantseedstats.com/network'), null);
  assert.equal(antscanFallback('/network/'), null);
});
