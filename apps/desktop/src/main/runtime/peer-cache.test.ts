import test from 'node:test';
import assert from 'node:assert/strict';

import { readPeerHealth } from './peer-health.js';
import { computePeerSignature, type PeerSignatureInput } from './peer-signature.js';
import { applyBuyerStateSnapshot, type PeerCacheState } from './peer-cache-snapshot.js';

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

test('changing discoveryScope clears old-scope sellers even when the new snapshot has no peers yet', () => {
  const publicPeerId = 'a'.repeat(40);
  const isolatedPeerId = 'b'.repeat(40);
  const state: PeerCacheState = {
    peers: new Map(),
    lastScanAt: null,
    discoveryScope: undefined,
  };

  // Initial public snapshot populates cache.
  applyBuyerStateSnapshot(state, {
    discoveryScope: '{"noOfficialBootstrap":false,"allowPrivateAddresses":false,"bootstrapNodes":[]}',
    discoveredPeers: [
      { peerId: publicPeerId, publicAddress: '34.134.97.133:6882', providers: ['openai'], services: ['gpt-4o'], lastSeen: NOW },
    ],
    peersUpdatedAt: NOW,
  }, NOW);
  assert.deepEqual([...state.peers.keys()], [publicPeerId]);

  // Same scope with empty snapshot preserves carry-forward behavior.
  applyBuyerStateSnapshot(state, {
    discoveryScope: '{"noOfficialBootstrap":false,"allowPrivateAddresses":false,"bootstrapNodes":[]}',
    discoveredPeers: [],
    peersUpdatedAt: NOW + 1_000,
  }, NOW + 1_000);
  assert.deepEqual([...state.peers.keys()], [publicPeerId]);

  // Restart into isolated scope with empty discoveredPeers clears public-scope sellers immediately.
  applyBuyerStateSnapshot(state, {
    discoveryScope: '{"noOfficialBootstrap":true,"allowPrivateAddresses":true,"bootstrapNodes":["127.0.0.1:16881"]}',
    discoveredPeers: [],
    peersUpdatedAt: NOW + 2_000,
  }, NOW + 2_000);
  assert.deepEqual([...state.peers.keys()], []);

  // Isolated discovery populates isolated seller.
  applyBuyerStateSnapshot(state, {
    discoveryScope: '{"noOfficialBootstrap":true,"allowPrivateAddresses":true,"bootstrapNodes":["127.0.0.1:16881"]}',
    discoveredPeers: [
      { peerId: isolatedPeerId, publicAddress: '127.0.0.1:6882', providers: ['local'], services: ['local-model'], lastSeen: NOW + 3_000 },
    ],
    peersUpdatedAt: NOW + 3_000,
  }, NOW + 3_000);
  assert.deepEqual([...state.peers.keys()], [isolatedPeerId]);

  // Transitioning from scoped back to an unscoped (legacy) snapshot also clears prior sellers.
  applyBuyerStateSnapshot(state, {
    discoveredPeers: [],
    peersUpdatedAt: NOW + 4_000,
  }, NOW + 4_000);
  assert.deepEqual([...state.peers.keys()], []);

  // Bracketed IPv6 publicAddress unwraps host and port cleanly, and non-object snapshots are ignored.
  applyBuyerStateSnapshot(state, {
    discoveredPeers: [
      { peerId: publicPeerId, publicAddress: '[2001:4860:4860::1]:6882', providers: ['openai'], services: ['gpt-4o'], lastSeen: NOW + 5_000 },
    ],
    peersUpdatedAt: NOW + 5_000,
  }, NOW + 5_000);
  assert.equal(state.peers.get(publicPeerId)?.host, '2001:4860:4860::1');
  assert.equal(state.peers.get(publicPeerId)?.port, 6882);
  applyBuyerStateSnapshot(state, null, NOW + 6_000);
  assert.equal(state.peers.size, 1);
});
