import { expect, it } from 'vitest';
import type { ChatRouteCandidate, ChatRoutePreview } from '../../types/bridge';
import { sealedOnly, sealedWouldAnswer, teeGapFromPreview, teeGapText, teeNoticeText } from './tee-guidance';

const seller = (extra: Partial<ChatRouteCandidate>): ChatRouteCandidate => ({
  peerId: '<peerId>', name: 'Example Seller', rank: 1, eligible: false, reasons: [], inputUsdPerMillion: 1, outputUsdPerMillion: 1,
  cachedInputUsdPerMillion: null, trustScore: null, successRate: null, firstTokenMs: null, tokensPerSecond: null, failing: false, ...extra,
});
const preview = (candidates: ChatRouteCandidate[], modelAllowed = true): ChatRoutePreview => ({ sort: null, modelAllowed, candidates } as ChatRoutePreview);
const sealed = seller({ teeTier: 'sealed', teeOnly: true, teeUpstreams: ['api.example.com'] });

it('says Sealed is the most a model offers when only sealed sellers serve it', () => {
  const gap = teeGapFromPreview(preview([sealed, seller({ teeTier: 'none' }), seller({})]), 'private')!;
  expect(gap).toEqual({ level: 'private', available: 'sealed', upstreams: ['api.example.com'] });
  expect(sealedWouldAnswer(gap)).toBe(true);
  expect(teeGapText(gap, 'Example Model')).toBe('No seller offers Example Model with Private (TEE) right now. Its verified Sealed (TEE) sellers send prompts to api.example.com, which receives them in plain text.');
});

it('offers no switch when no seller earns a level, a TEE in front of an unapproved upstream included', () => {
  const gap = teeGapFromPreview(preview([seller({ teeTier: 'none', teeUpstreams: ['relay.example'] })]), 'private')!;
  expect(gap).toEqual({ level: 'private', available: 'none', upstreams: [] });
  expect(sealedWouldAnswer(gap)).toBe(false);
  expect(teeGapText(gap, 'Example Model')).toBe('No seller offers Example Model with Private (TEE) right now, so nothing is sent. Pick another model or mode.');
  expect(teeGapFromPreview(preview([seller({})]), 'sealed')).toMatchObject({ level: 'sealed', available: 'none' });
});

it('has nothing to explain when a seller meets the mode, or the mode asks for no TEE', () => {
  expect(teeGapFromPreview(preview([seller({ teeTier: 'private' }), sealed]), 'private')).toBeNull();
  expect(teeGapFromPreview(preview([seller({ eligible: true }), sealed]), 'private')).toBeNull();
  expect(teeGapFromPreview(preview([sealed]), 'sealed')).toBeNull();
  expect(teeGapFromPreview(preview([sealed]), 'anonymous')).toBeNull();
  expect(teeGapFromPreview(preview([sealed], false), 'private')).toBeNull();
  expect(teeGapFromPreview(preview([]), 'private')).toBeNull();
  expect(teeGapFromPreview(null, 'private')).toBeNull();
});

it('knows a model that stops at Sealed', () => {
  expect(sealedOnly({ teeHasSealed: true })).toBe(true);
  expect(sealedOnly({ teeHasSealed: true, teeHasPrivate: true })).toBe(false);
  expect(sealedOnly({})).toBe(false);
});

it('names every host the Sealed sellers send prompts to, and claims nothing about who made the model', () => {
  const second = seller({ peerId: '<peerId2>', teeTier: 'sealed', teeOnly: true, teeUpstreams: ['eu.example.net', 'api.example.com'] });
  const gap = teeGapFromPreview(preview([sealed, second]), 'private')!;
  expect(gap.upstreams).toEqual(['api.example.com', 'eu.example.net']);
  const text = teeGapText(gap, 'Example Model');
  expect(text).toContain('api.example.com or eu.example.net');
  expect(text).not.toMatch(/\blabs?\b|closed|proprietary|weights/i);
});

it('offers no switch to a Sealed seller another rule leaves out too', () => {
  const blocked = seller({ teeTier: 'sealed', teeUpstreams: ['blocked.example'], reasons: ['Above the price cap'] });
  const gap = teeGapFromPreview(preview([blocked]), 'private')!;
  expect(gap).toEqual({ level: 'private', available: 'none', upstreams: [] });
  expect(sealedWouldAnswer(gap)).toBe(false);
  // Beside one that would answer, its hosts aren't named either.
  expect(teeGapFromPreview(preview([blocked, sealed]), 'private')!.upstreams).toEqual(['api.example.com']);
});

it('judges a pinned seller alone, and names the other ways on', () => {
  const pinned = seller({ peerId: 'aa', teeTier: 'sealed', teeOnly: true, teeUpstreams: ['api.example.com'] });
  const other = seller({ peerId: 'bb', eligible: true, teeTier: 'private' });
  // Auto, or a pin to the other seller, has an answer.
  expect(teeGapFromPreview(preview([pinned, other]), 'private')).toBeNull();
  expect(teeGapFromPreview(preview([pinned, other]), 'private', 'bb')).toBeNull();

  const gap = teeGapFromPreview(preview([pinned, other]), 'private', 'aa')!;
  expect(gap).toEqual({ level: 'private', available: 'sealed', upstreams: ['api.example.com'], pinned: { othersAnswer: true } });
  expect(teeGapText(gap, 'Example Model')).toBe("The pinned seller doesn't offer Example Model with Private (TEE) right now, so nothing is sent. In Sealed (TEE) it sends prompts to api.example.com, which receives them in plain text. Another seller offers it with Private (TEE): pick that one or Auto.");

  // Another Sealed seller's hosts say nothing about this one, and no other seller answers either.
  const none = teeGapFromPreview(preview([seller({ peerId: 'aa', teeTier: 'none' }), { ...pinned, peerId: 'bb' }]), 'private', 'aa')!;
  expect(none).toEqual({ level: 'private', available: 'none', upstreams: [], pinned: { othersAnswer: false } });
  expect(teeGapText(none, 'Example Model')).toBe("The pinned seller doesn't offer Example Model with Private (TEE) right now, so nothing is sent. Pick another model or mode.");
  // A pin the preview doesn't list says nothing about its level.
  expect(teeGapFromPreview(preview([pinned]), 'private', 'cc')).toBeNull();
});

it('says of a refused pin that its own seller does not answer, not that none does', () => {
  const block = { teeLevel: 'private' as const, blockedReason: 'tee_level_unmet', availableTier: 'sealed' as const, upstreams: ['api.example.com'], message: 'No private seller' };
  const pinned = "Not sent. The pinned seller doesn't offer Example Model with Private (TEE) right now, so nothing is sent. In Sealed (TEE) it sends prompts to api.example.com, which receives them in plain text. ";
  expect(teeNoticeText(block, 'Example Model', { othersAnswer: true })).toBe(`${pinned}Another seller offers it with Private (TEE): pick that one or Auto.`);
  expect(teeNoticeText(block, 'Example Model', { othersAnswer: false })).toBe(`${pinned}Pick another model or mode.`);
  expect(teeNoticeText(block, 'Example Model')).toContain('No seller offers Example Model with Private (TEE) right now.');
});
