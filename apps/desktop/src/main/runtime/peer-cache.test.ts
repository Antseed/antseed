import test from 'node:test';
import assert from 'node:assert/strict';

import { readPeerHealth } from './peer-health.js';
import { carryForwardCatalog, parsePeerFromRaw } from './peer-row.js';
import { computePeerSignature, type PeerSignatureInput } from './peer-signature.js';

const NOW = 1_700_000_000_000;

test('a missing health entry reads as healthy', () => {
  assert.deepEqual(readPeerHealth(undefined, NOW), {
    cooldownUntil: null,
    failureStreak: 0,
    lastFailureReason: null,
  });
});

test('an active cooldown is surfaced with its streak and reason', () => {
  assert.deepEqual(
    readPeerHealth({ cooldownUntil: NOW + 30_000, failureStreak: 3, lastReason: 'seller-5xx' }, NOW),
    { cooldownUntil: NOW + 30_000, failureStreak: 3, lastFailureReason: 'seller-5xx' },
  );
});

test('an expired cooldown is normalized away rather than left for callers to compare', () => {
  const health = readPeerHealth({ cooldownUntil: NOW - 1, failureStreak: 3 }, NOW);
  assert.equal(health.cooldownUntil, null);
  // The streak survives so a flaky peer still loses ties after the cooldown lapses.
  assert.equal(health.failureStreak, 3);
});

test('malformed fields fall back to healthy defaults', () => {
  assert.deepEqual(
    readPeerHealth({ cooldownUntil: 'soon', failureStreak: Number.NaN, lastReason: 42 } as never, NOW),
    { cooldownUntil: null, failureStreak: 0, lastFailureReason: null },
  );
});

test('a negative or fractional streak is clamped to a sane integer', () => {
  assert.equal(readPeerHealth({ failureStreak: -5 }, NOW).failureStreak, 0);
  assert.equal(readPeerHealth({ failureStreak: 2.9 }, NOW).failureStreak, 2);
});

test('peer signatures change when a pre-cooldown failure streak changes', () => {
  const peerId = 'peer-a';
  const peer = {
    services: ['model-a'],
    onChainReputationScore: null,
    cooldownUntil: null,
    failureStreak: 0,
  } as PeerSignatureInput;
  const healthy = computePeerSignature([[peerId, peer]]);
  const failed = computePeerSignature([[peerId, { ...peer, failureStreak: 1 }]]);

  assert.notEqual(healthy, failed);
});

test('a peer row that says it offers nothing clears what was offered before', () => {
  const peerId = 'a'.repeat(40);
  const free = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
  const populated = { peerId, providers: ['openai'], services: ['model-a'], providerPricing: { openai: { defaults: free, services: { 'model-a': free } } } };
  const read = (row: Record<string, unknown>) => {
    const peer = parsePeerFromRaw(row)!;
    carryForwardCatalog(peer, row, parsePeerFromRaw(populated)!);
    return { providers: peer.providers, services: peer.services, freeServices: peer.freeServices };
  };
  // The buyer writes empty lists and no prices when it can match none of the seller's names.
  assert.deepEqual(read({ peerId, providers: [], services: [], providerPricing: null }), { providers: [], services: [], freeServices: [] });
  // A service that is no longer free is not listed as free.
  const paid = { openai: { defaults: free, services: { 'model-a': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } } };
  assert.deepEqual(read({ ...populated, providerPricing: paid }).freeServices, []);
  // A row without these fields says nothing about them.
  assert.deepEqual(read({ peerId }), { providers: ['openai'], services: ['model-a'], freeServices: ['model-a'] });
});

test('a default price of 0 replaces an earlier price, and a missing one keeps it', () => {
  const peerId = 'a'.repeat(40);
  const earlier = parsePeerFromRaw({ peerId, defaultInputUsdPerMillion: 3, defaultOutputUsdPerMillion: 15 })!;
  const read = (row: Record<string, unknown>) => {
    const peer = parsePeerFromRaw({ peerId, ...row })!;
    carryForwardCatalog(peer, row, earlier);
    return [peer.inputUsdPerMillion, peer.outputUsdPerMillion];
  };
  assert.deepEqual(read({ defaultInputUsdPerMillion: 0, defaultOutputUsdPerMillion: 0 }), [0, 0]);
  assert.deepEqual(read({ defaultInputUsdPerMillion: 0 }), [0, 15]);
  assert.deepEqual(read({}), [3, 15]);
  // A value that is no price says nothing.
  for (const none of [null, NaN, Infinity, 'free', '', {}, []]) {
    assert.deepEqual(read({ defaultInputUsdPerMillion: none, defaultOutputUsdPerMillion: none }), [3, 15]);
    assert.equal(parsePeerFromRaw({ peerId, defaultInputUsdPerMillion: none })!.inputUsdPerMillion, 0);
  }
  assert.deepEqual(read({ defaultInputUsdPerMillion: 'free', defaultOutputUsdPerMillion: 0 }), [3, 0]);
});
