import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { test } from 'vitest';
import type { ChatRouteCandidate } from '../../../types/bridge';
import { autoSummary, expectedAutoSeller, sellerSaving } from './ChatSellerPicker';
import { TeeCard } from './TeeTag';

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
  const pick = (lastSellerId: string | null, sellers = [first, last]) => expectedAutoSeller(sellers, { lastSellerId, freeSellerIds: null });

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
  assert.equal(expectedAutoSeller([paid, free], { lastSellerId: 'bb', freeSellerIds: ['ff'] }), free);
  assert.equal(expectedAutoSeller([paid, free], { lastSellerId: 'bb', freeSellerIds: null }), paid);
});

const free = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };

test('without funds Auto expects the first free seller in the policy\'s order, not in the catalog\'s', () => {
  const second = candidate('aa', { ...free, rank: 3, name: 'Second Seller', teeTier: 'sealed', teeUpstreams: ['api.example.com'] });
  const first = candidate('bb', { ...free, rank: 2, name: 'First Seller', teeTier: 'private', teeUpstreams: ['tee.example'] });
  const sellers = [candidate('cc'), first, second];
  const freeSellerIds = ['aa', 'bb'];
  const pick = (lastSellerId: string | null, list = sellers) => expectedAutoSeller(list, { lastSellerId, freeSellerIds });

  assert.equal(pick(null), first);
  const card = renderToStaticMarkup(<TeeCard seller={pick(null)!} name={pick(null)!.name!} expected />);
  assert.match(card, /Auto’s expected seller, not pinned: First Seller/);
  assert.match(card, /Private \(TEE\)/);
  assert.match(autoSummary({ model: 'm', modelAllowed: true, sort: null, candidates: sellers }, pick(null), null), /now First Seller$/);

  // The one that answered last goes first only where the buyer would grant it.
  assert.equal(pick('aa'), second);
  assert.equal(pick('0xAA'), second);
  assert.equal(pick('cc'), first, 'a paid one is out of reach');
  assert.equal(pick('aa', [first, { ...second, failing: true }]), first);
  assert.equal(pick('aa', [first, { ...second, coolingDown: true }]), first);
  assert.equal(pick('aa', [{ ...first, routeChain: true }, second])?.peerId, 'bb');
  assert.equal(pick('aa', [first, { ...second, eligible: false }]), first);
});

test('without funds Auto names no seller when none is known to be free', () => {
  const none = (candidates: ChatRouteCandidate[], freeSellerIds: string[]) => assert.equal(expectedAutoSeller(candidates, { lastSellerId: 'aa', freeSellerIds }), null);
  none([candidate('aa'), candidate('bb')], []);
  // $0 tokens alone don't make it free: for stakers only, or priced per image, as the catalog knows.
  none([candidate('aa', free)], []);
  // The preview prices it, or can't.
  none([candidate('aa')], ['aa']);
  none([candidate('aa', { inputUsdPerMillion: null, outputUsdPerMillion: null })], ['aa']);
  none([candidate('aa', { ...free, eligible: false })], ['aa']);

  const preview = (eligible: boolean) => ({ model: 'm', modelAllowed: true, sort: 'price', candidates: [candidate('aa', { eligible })] });
  assert.equal(autoSummary(preview(true), null, null), 'Your gateway\'s routing policy picks the seller.');
  assert.equal(autoSummary(preview(false), null, null), 'No seller passes your routing policy for this model right now.');
});

test('without funds Auto names no seller where one without a known price per image would answer', () => {
  const unpriced = candidate('aa', free);
  const known = candidate('bb', free);
  const paid = candidate('dd', free);
  const pick = (sellers: ChatRouteCandidate[], options: { lastSellerId?: string; modelRoute?: boolean } = {}) =>
    expectedAutoSeller(sellers, { freeSellerIds: ['bb'], unpricedSellerIds: ['aa'], ...options });

  assert.equal(pick([unpriced, known]), null);
  assert.equal(pick([unpriced, known], { lastSellerId: 'bb' }), known);
  assert.equal(pick([known, unpriced]), known);
  // The one that answered last would answer again, except where the buyer doesn't ask for it.
  assert.equal(pick([known, unpriced], { lastSellerId: 'aa' }), null);
  assert.equal(pick([known, unpriced], { lastSellerId: 'aa', modelRoute: true }), known);
  assert.equal(pick([known, { ...unpriced, failing: true }], { lastSellerId: 'aa' }), known);
  // Known to charge per image: the buyer skips it.
  assert.equal(pick([paid, known]), known);
  // With funds nothing is withheld.
  assert.equal(expectedAutoSeller([unpriced, known], { freeSellerIds: null, unpricedSellerIds: ['aa'] }), unpriced);
});
