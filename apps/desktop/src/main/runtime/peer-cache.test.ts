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
  const publicScope = '{"noOfficialBootstrap":false,"allowPrivateAddresses":false,"bootstrapNodes":[]}';
  const isolatedScope = '{"noOfficialBootstrap":true,"allowPrivateAddresses":true,"bootstrapNodes":["127.0.0.1:16881"]}';
  const scopedSnapshot = (scope: string, peers: unknown[], updatedAt: number) => ({
    discoveredPeers: peers,
    peersUpdatedAt: updatedAt,
    scopedDiscoveredPeers: { version: 1, scope, peers, updatedAt },
  });
  const state: PeerCacheState = {
    peers: new Map(),
    lastScanAt: null,
    discoveryScope: undefined,
  };

  // Initial public snapshot populates cache.
  applyBuyerStateSnapshot(state, scopedSnapshot(publicScope, [
    { peerId: publicPeerId, publicAddress: '34.134.97.133:6882', providers: ['openai'], services: ['gpt-4o'], lastSeen: NOW },
  ], NOW), NOW);
  assert.deepEqual([...state.peers.keys()], [publicPeerId]);

  // Same scope with empty snapshot preserves carry-forward behavior.
  applyBuyerStateSnapshot(state, scopedSnapshot(publicScope, [], NOW + 1_000), NOW + 1_000);
  assert.deepEqual([...state.peers.keys()], [publicPeerId]);

  // Restart into isolated scope with empty discoveredPeers clears public-scope sellers immediately.
  applyBuyerStateSnapshot(state, scopedSnapshot(isolatedScope, [], NOW + 2_000), NOW + 2_000);
  assert.deepEqual([...state.peers.keys()], []);

  // Isolated discovery populates isolated seller.
  applyBuyerStateSnapshot(state, scopedSnapshot(isolatedScope, [
    { peerId: isolatedPeerId, publicAddress: '127.0.0.1:6882', providers: ['local'], services: ['local-model'], lastSeen: NOW + 3_000 },
  ], NOW + 3_000), NOW + 3_000);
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

test('downgraded legacy buyer rewriting discoveredPeers clears prior scoped desktop peers', () => {
  const isolatedPeerId = 'b'.repeat(40);
  const publicPeerId = 'a'.repeat(40);
  const isolatedScope = '{"noOfficialBootstrap":true,"allowPrivateAddresses":true,"bootstrapNodes":["127.0.0.1:16881"]}';
  const isolatedPeer = {
    peerId: isolatedPeerId,
    publicAddress: '127.0.0.1:6882',
    providers: ['local'],
    services: ['local-model'],
    lastSeen: NOW,
  };
  const publicPeer = {
    peerId: publicPeerId,
    publicAddress: '34.134.97.133:6882',
    providers: ['openai'],
    services: ['gpt-4o'],
    lastSeen: NOW + 1_000,
  };

  const state: PeerCacheState = {
    peers: new Map(),
    lastScanAt: null,
    discoveryScope: undefined,
  };

  // Upgraded buyer writes scoped envelope + legacy mirror.
  applyBuyerStateSnapshot(state, {
    discoveredPeers: [isolatedPeer],
    peersUpdatedAt: NOW,
    scopedDiscoveredPeers: {
      version: 1,
      scope: isolatedScope,
      peers: [isolatedPeer],
      updatedAt: NOW,
    },
  }, NOW);
  assert.deepEqual([...state.peers.keys()], [isolatedPeerId]);
  assert.equal(state.discoveryScope, isolatedScope);

  // Downgraded buyer overwrites top-level discoveredPeers and peersUpdatedAt while preserving scopedDiscoveredPeers.
  applyBuyerStateSnapshot(state, {
    discoveredPeers: [publicPeer],
    peersUpdatedAt: NOW + 1_000,
    scopedDiscoveredPeers: {
      version: 1,
      scope: isolatedScope,
      peers: [isolatedPeer],
      updatedAt: NOW,
    },
  }, NOW + 1_000);
  assert.equal(state.discoveryScope, null);
  assert.deepEqual([...state.peers.keys()], [publicPeerId]);

  // Re-upgraded isolated buyer writes a fresh empty scoped snapshot: legacy publicPeer is cleared immediately.
  applyBuyerStateSnapshot(state, {
    discoveredPeers: [],
    peersUpdatedAt: NOW + 2_000,
    scopedDiscoveredPeers: {
      version: 1,
      scope: isolatedScope,
      peers: [],
      updatedAt: NOW + 2_000,
    },
  }, NOW + 2_000);
  assert.equal(state.discoveryScope, isolatedScope);
  assert.deepEqual([...state.peers.keys()], []);
});
