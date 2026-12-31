import { describe, expect, it } from 'vitest';
import {
  VERIFICATION_STATUS_STALE_MAX_MS,
  DIFF_VERIFICATION_REPUTATION_MULTIPLIER,
  compareEffectiveModelReputation,
  effectiveModelReputationScore,
  hasLiveDiffVerdict,
  hasLiveSameVerdict,
  liveVerificationVerdict,
  normalizedModelReputationScore,
  rotateEqualReputationHead,
  verificationServiceKey,
} from '../src/reputation/model-reputation.js';

describe('model reputation', () => {
  it('prefers the buyer trust score over the seller-reported score', () => {
    expect(normalizedModelReputationScore({ reputationScore: 100, onChainReputationScore: 78.4 })).toBe(78.4);
    expect(normalizedModelReputationScore({ reputationScore: 55 })).toBe(55);
    expect(normalizedModelReputationScore({})).toBeNull();
  });

  it('penalizes missing cached-input pricing only when the model supports it', () => {
    expect(effectiveModelReputationScore(100, false, true)).toBe(50);
    expect(effectiveModelReputationScore(100, false, false)).toBe(100);
  });

  it('never penalizes a free offer for omitting cached-input pricing', () => {
    expect(effectiveModelReputationScore(100, false, true, true)).toBe(100);
    expect(effectiveModelReputationScore(null, false, true, true)).toBeNull();
  });

  it('keeps 10% of the reputation for a service with a live DIFF verdict', () => {
    expect(DIFF_VERIFICATION_REPUTATION_MULTIPLIER).toBe(0.1);
    expect(effectiveModelReputationScore(80, true, true, false, true)).toBeCloseTo(8);
    expect(effectiveModelReputationScore(80, false, false, false, true)).toBeCloseTo(8);
  });

  it('applies the DIFF penalty to free offers too', () => {
    expect(effectiveModelReputationScore(100, false, true, true, true)).toBeCloseTo(10);
  });

  it('compounds the DIFF and missing cached-input penalties', () => {
    expect(effectiveModelReputationScore(100, false, true, false, true)).toBeCloseTo(5);
  });

  it('leaves missing reputation null with a DIFF verdict', () => {
    expect(effectiveModelReputationScore(null, false, true, false, true)).toBeNull();
  });

  it('matches DIFF verdicts per service, the way the contract hashes names', () => {
    const peer = { onChainDiffServices: ['gpt-6.1-sol'], onChainVerificationFetchedAt: Date.now() };
    expect(verificationServiceKey('  GPT-6.1-Sol ')).toBe('gpt-6.1-sol');
    expect(hasLiveDiffVerdict(peer, 'GPT-6.1-Sol')).toBe(true);
    expect(hasLiveDiffVerdict(peer, 'claude-opus-5.5')).toBe(false);
    // A differently spelled alias is a different service on-chain.
    expect(hasLiveDiffVerdict(peer, 'gpt-6-1-sol')).toBe(false);
    expect(hasLiveDiffVerdict({}, 'gpt-6.1-sol')).toBe(false);
    expect(hasLiveDiffVerdict(undefined, 'gpt-6.1-sol')).toBe(false);
  });

  it('fails open on a DIFF list from a read older than 15 minutes or of unknown age', () => {
    const now = 1_700_000_000_000;
    const fresh = { onChainDiffServices: ['gpt-6.1-sol'], onChainVerificationFetchedAt: now - VERIFICATION_STATUS_STALE_MAX_MS + 1 };
    expect(hasLiveDiffVerdict(fresh, 'gpt-6.1-sol', now)).toBe(true);
    // A list carried forward or restored from saved state while the contract could not be read.
    const stale = { ...fresh, onChainVerificationFetchedAt: now - VERIFICATION_STATUS_STALE_MAX_MS };
    expect(hasLiveDiffVerdict(stale, 'gpt-6.1-sol', now)).toBe(false);
    expect(hasLiveDiffVerdict({ onChainDiffServices: ['gpt-6.1-sol'] }, 'gpt-6.1-sol', now)).toBe(false);
    expect(hasLiveDiffVerdict({ onChainDiffServices: ['gpt-6.1-sol'], onChainVerificationFetchedAt: null }, 'gpt-6.1-sol', now)).toBe(false);
  });

  it('counts each service by the time of its own check when checks of different reads answer for a seller', () => {
    const minute = 60_000;
    const start = 1_700_000_000_000;
    const source = {
      onChainAgentId: 7, onChainDiffServices: ['early-diff', 'late-diff', 'both'], onChainSameServices: ['early-same', 'late-same'], onChainVerificationFetchedAt: start + 10 * minute,
      onChainAgentVerdicts: [
        { agentId: 7, fetchedAt: start + 10 * minute, services: [
          { service: 'early-diff', fetchedAt: start, verdict: 'diff' as const }, { service: 'early-same', fetchedAt: start, verdict: 'same' as const },
          { service: 'late-diff', fetchedAt: start + 10 * minute, verdict: 'diff' as const }, { service: 'late-same', fetchedAt: start + 10 * minute, verdict: 'same' as const },
          { service: 'both', fetchedAt: start + 10 * minute, verdict: 'same' as const }, { service: 'unknown', fetchedAt: start + 10 * minute },
        ] },
        // An agent id the seller used before: its DIFF verdicts count, its SAME ones do not.
        { agentId: 6, fetchedAt: start, services: [{ service: 'both', fetchedAt: start, verdict: 'diff' as const }, { service: 'other', fetchedAt: start + 10 * minute, verdict: 'same' as const }] },
      ],
    };
    const services = ['Early-Diff ', 'early-same', 'late-diff', 'late-same', 'both', 'unknown', 'other'];
    const at = (now: number) => services.map((service) => {
      const verdict = liveVerificationVerdict(source, service, now);
      expect([hasLiveDiffVerdict(source, service, now), hasLiveSameVerdict(source, service, now)]).toEqual([verdict === 'diff', verdict === 'same']);
      return verdict;
    });
    expect(at(start + 14 * minute)).toEqual(['diff', 'same', 'diff', 'same', 'diff', null, null]);
    expect(at(start + 16 * minute)).toEqual([null, null, 'diff', 'same', 'same', null, null]);
    expect(at(start + 25 * minute)).toEqual(services.map(() => null));
  });

  it('sorts by effective model reputation', () => {
    const offers = [
      { peerId: 'flash', effectiveReputationScore: 50 },
      { peerId: 'venice', effectiveReputationScore: 98.3 },
      { peerId: 'apex', effectiveReputationScore: 78.4 },
    ];
    expect(offers.sort(compareEffectiveModelReputation).map((offer) => offer.peerId))
      .toEqual(['venice', 'apex', 'flash']);
  });

  it('rotates a reputation tie and leaves a higher score in front', () => {
    const alpha = { peerId: 'a', effectiveReputationScore: 80 };
    const beta = { peerId: 'b', effectiveReputationScore: 80 };
    const tied = [alpha, beta].sort(compareEffectiveModelReputation);
    const first = rotateEqualReputationHead([...tied]).map((offer) => offer.peerId);
    const second = rotateEqualReputationHead([...tied]).map((offer) => offer.peerId);
    expect(new Set([first[0], second[0]])).toEqual(new Set(['a', 'b']));
    expect(first[1]).not.toBe(first[0]);

    const ahead = { peerId: 'a', effectiveReputationScore: 90 };
    const ordered = [beta, ahead].sort(compareEffectiveModelReputation);
    const picks = Array.from({ length: 4 }, () => rotateEqualReputationHead([...ordered])[0]?.peerId);
    expect(picks).toEqual(['a', 'a', 'a', 'a']);
  });

  it('keeps peer id order on the first request, then rotates the whole leading tie', () => {
    const tied = ['c', 'a', 'b']
      .map((peerId) => ({ peerId, effectiveReputationScore: 80 }))
      .sort(compareEffectiveModelReputation);
    const tail = { peerId: 'd', effectiveReputationScore: 70 };
    const pick = (advance = true) => rotateEqualReputationHead([...tied, tail], {
      key: 'first-request-order', advance,
    }).map((offer) => offer.peerId);
    expect(pick(false)).toEqual(['a', 'b', 'c', 'd']);
    expect(pick(false)).toEqual(['a', 'b', 'c', 'd']);
    expect(pick()).toEqual(['a', 'b', 'c', 'd']);
    expect(pick(false)).toEqual(['b', 'c', 'a', 'd']);
    expect(pick()).toEqual(['b', 'c', 'a', 'd']);
    expect(pick()).toEqual(['c', 'a', 'b', 'd']);
    expect(pick()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('returns an empty reputation list unchanged', () => {
    expect(rotateEqualReputationHead([])).toEqual([]);
  });

  it('peeks the next seller without spending that turn', () => {
    const alpha = { peerId: 'p', effectiveReputationScore: 80 };
    const beta = { peerId: 'q', effectiveReputationScore: 80 };
    const tied = [alpha, beta].sort(compareEffectiveModelReputation);
    const preview = rotateEqualReputationHead([...tied], { advance: false, key: 'preview-model' })[0]?.peerId;
    const live = rotateEqualReputationHead([...tied], { key: 'preview-model' })[0]?.peerId;
    const nextLive = rotateEqualReputationHead([...tied], { key: 'preview-model' })[0]?.peerId;
    expect(preview).toBe(live);
    expect(nextLive).not.toBe(live);
    expect(new Set([live, nextLive])).toEqual(new Set(['p', 'q']));
  });

  it('rotates two models that share sellers on their own', () => {
    const alpha = { peerId: 'a', effectiveReputationScore: 50 };
    const beta = { peerId: 'b', effectiveReputationScore: 50 };
    const tied = [alpha, beta].sort(compareEffectiveModelReputation);
    const modelA: string[] = [];
    const modelB: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      modelA.push(rotateEqualReputationHead([...tied], { key: 'model-a' })[0]?.peerId ?? '');
      modelB.push(rotateEqualReputationHead([...tied], { key: 'model-b' })[0]?.peerId ?? '');
    }
    expect(new Set(modelA)).toEqual(new Set(['a', 'b']));
    expect(new Set(modelB)).toEqual(new Set(['a', 'b']));
    for (let i = 1; i < modelA.length; i += 1) {
      expect(modelA[i]).not.toBe(modelA[i - 1]);
      expect(modelB[i]).not.toBe(modelB[i - 1]);
    }
  });

  it('rotates two seller pools of one model on their own', () => {
    const pool = (left: string, right: string) => [left, right]
      .map((peerId) => ({ peerId, effectiveReputationScore: 80 }))
      .sort(compareEffectiveModelReputation);
    const first = pool('a', 'b');
    const second = pool('c', 'd');
    const firstPicks: string[] = [];
    const secondPicks: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      firstPicks.push(rotateEqualReputationHead([...first], { key: 'model-a' })[0]?.peerId ?? '');
      secondPicks.push(rotateEqualReputationHead([...second], { key: 'model-a' })[0]?.peerId ?? '');
    }
    expect(new Set(firstPicks)).toEqual(new Set(['a', 'b']));
    expect(new Set(secondPicks)).toEqual(new Set(['c', 'd']));
    for (let i = 1; i < firstPicks.length; i += 1) {
      expect(firstPicks[i]).not.toBe(firstPicks[i - 1]);
      expect(secondPicks[i]).not.toBe(secondPicks[i - 1]);
    }
  });
});
