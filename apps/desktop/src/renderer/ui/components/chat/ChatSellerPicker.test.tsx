import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { ChatRouteCandidate } from '../../../types/bridge';
import { expectedAutoSeller, sellerSaving } from './ChatSellerPicker';

test('a seller shows its saving against the retail price as the old VPN did: input and output together', () => {
  const reference = { inputUsdPerMillion: 0.4, outputUsdPerMillion: 3.4 };
  // (0.02 + 0.37) against (0.4 + 3.4): 90% cheaper.
  assert.equal(sellerSaving({ inputUsdPerMillion: 0.02, outputUsdPerMillion: 0.37 }, reference), 'save 90%');
  // A pricier input still saves overall when output is much cheaper.
  assert.equal(sellerSaving({ inputUsdPerMillion: 0.5, outputUsdPerMillion: 0.37 }, reference), 'save 77%');
  // At or above retail, or with no reference: nothing.
  assert.equal(sellerSaving({ inputUsdPerMillion: 0.04, outputUsdPerMillion: 0.49 }, { inputUsdPerMillion: 0.0434, outputUsdPerMillion: 0.3 }), null);
  assert.equal(sellerSaving({ inputUsdPerMillion: 0.02, outputUsdPerMillion: 0.37 }, undefined), null);
});

const candidate = (peerId: string, extra: Partial<ChatRouteCandidate> = {}): ChatRouteCandidate => ({
  peerId, name: null, rank: 1, eligible: true, reasons: [], inputUsdPerMillion: 1, outputUsdPerMillion: 1,
  cachedInputUsdPerMillion: null, trustScore: null, successRate: null, firstTokenMs: null, tokensPerSecond: null, failing: false, ...extra,
});

test('Auto expects the seller that answered last, with its own tier, not the policy\'s first pick', () => {
  const first = candidate('aa', { teeTier: 'private', teeUpstreams: ['tee.example'] });
  const last = candidate('bb', { rank: 2, teeTier: 'sealed', teeUpstreams: ['api.example.com'] });
  const pick = (lastSellerId: string | null, sellers = [first, last], freeSellerId: string | null = null) => expectedAutoSeller(sellers, { lastSellerId, freeSellerId });

  assert.equal(pick(null), first);
  assert.equal(pick('bb'), last);
  assert.equal(pick('0xBB'), last);
  // The mode now asks for Private: the sealed seller no longer qualifies.
  assert.equal(pick('bb', [first, { ...last, eligible: false }]), first);
  // Not preferred while it fails or cools down, once gone, or when the policy routes the model itself.
  assert.equal(pick('bb', [first, { ...last, failing: true }]), first);
  assert.equal(pick('bb', [first, { ...last, coolingDown: true }]), first);
  assert.equal(pick('cc'), first);
  assert.equal(pick('bb', [{ ...first, routeChain: true }, last] as ChatRouteCandidate[])?.peerId, 'aa');
  assert.equal(pick('bb', [{ ...first, eligible: false }, { ...last, eligible: false }]), null);
});

test('without funds Auto expects the free seller over a paid one that answered last', () => {
  const free = candidate('ff', { rank: 3, inputUsdPerMillion: 0, outputUsdPerMillion: 0 });
  const paid = candidate('bb');
  assert.equal(expectedAutoSeller([paid, free], { lastSellerId: 'bb', freeSellerId: 'ff' }), free);
  assert.equal(expectedAutoSeller([paid, free], { lastSellerId: 'bb', freeSellerId: null }), paid);
});
