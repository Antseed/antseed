import { describe, expect, it } from 'vitest'
import type { Peer } from '../api/types'
import {
  applyPeerAction, blockEmptiesAllowList, describePolicy, draftToPolicy, emptyDraft, mergeTemplate, policyChips, policyToDraft, templateConflicts,
  templateDraft, templatePolicy, withTeeLevel,
} from './policy'
import { combinePolicies, hasReputationData, matchingPeers } from './policy-match'

const A = '0xfa1e00000000000000000000000000000000000a'
const B = '0xfa1e00000000000000000000000000000000000b'

function peer(id: string, overrides: Partial<Peer> = {}): Peer {
  return {
    peerId: id, displayName: null, trustScore: 80, reputationScore: null, verified: false, verificationLinks: [], tee: false, teeScope: null, stakeAnts: null, agentId: null, freeTier: null, usageShareBps: null,
    washFlagged: false, lastSeen: null, health: { failureStreak: 0, coolingDownUntil: null }, latencyMsP50: null, firstTokenMsP50: null, tokensPerSecondP50: null, requests24h: 0,
    services: [{ provider: 'p', service: 'kimi-k2', inputUsdPerMillion: 1, outputUsdPerMillion: 3, cachedInputUsdPerMillion: null, categories: [] }],
    ...overrides,
  }
}

describe('TEE level', () => {
  it('reads a policy from before the levels as Sealed, and saves it back as it was', () => {
    const draft = policyToDraft({ requireTee: true })
    expect(draft.requireTee).toBe(true)
    expect(draftToPolicy(draft)).toEqual({ requireTee: true })
    expect(describePolicy({ requireTee: true })).toBe('Sealed (TEE) only')
  })
  it('round-trips each level and describes it', () => {
    for (const teeLevel of ['sealed', 'private'] as const) {
      expect(draftToPolicy(policyToDraft({ requireTee: true, teeLevel }))).toEqual({ requireTee: true, teeLevel })
    }
    expect(describePolicy({ requireTee: true, teeLevel: 'private' })).toBe('Private (TEE) only')
    expect(policyChips({ requireTee: true, teeLevel: 'private' })).toEqual(['Private (TEE) only'])
  })
  it('sets and clears both fields together', () => {
    expect(draftToPolicy(withTeeLevel(emptyDraft(), 'private'))).toEqual({ requireTee: true, teeLevel: 'private' })
    expect(draftToPolicy(withTeeLevel(policyToDraft({ requireTee: true }), 'none'))).toEqual({})
  })
})

describe('templates merge into the draft', () => {
  it('reports the level a policy from before the levels asks for, unless the template asks for the same', () => {
    const before = policyToDraft({ requireTee: true })
    const sealed = templateDraft(templatePolicy('sealed'))
    const secret = templateDraft(templatePolicy('private'))
    expect([templateConflicts(before, secret), templateConflicts(before, sealed)]).toEqual([['TEE level'], []])
    expect([templateConflicts(withTeeLevel(emptyDraft(), 'private'), secret), templateConflicts(emptyDraft(), secret)]).toEqual([[], []])
  })
  it('keeps unrelated settings and only reports real conflicts', () => {
    const draft = { ...emptyDraft(), blockedPeerIds: [A], maxInputUsdPerMillion: '2' }
    const tee = templateDraft(templatePolicy('sealed'))
    expect(templateConflicts(draft, tee)).toEqual([])
    expect(templateConflicts(withTeeLevel(emptyDraft(), 'private'), tee)).toEqual(['TEE level'])
    expect(draftToPolicy(mergeTemplate(draft, tee))).toEqual({ blockedPeerIds: [A], requireTee: true, teeLevel: 'sealed', maxInputUsdPerMillion: 2 })
  })
  it('flags fields the template would overwrite', () => {
    const draft = { ...emptyDraft(), sort: 'latency' as const, minTrustScore: '90' }
    expect(templateConflicts(draft, templateDraft(templatePolicy('trusted')))).toEqual(['minimum trust', 'sort order'])
    expect(templateConflicts({ ...emptyDraft(), sort: 'trust' as const }, templateDraft(templatePolicy('trusted')))).toEqual([])
  })
})

describe('blocking the only allowed seller', () => {
  it('drops an emptied allow list instead of leaving "no seller"', () => {
    expect(blockEmptiesAllowList({ allowedPeerIds: [A] }, A)).toBe(true)
    expect(blockEmptiesAllowList({ allowedPeerIds: [A, B] }, A)).toBe(false)
    expect(blockEmptiesAllowList({ allowedPeerIds: [A], allowedPeerLists: ['pl'] }, A)).toBe(false)
    expect(applyPeerAction({ allowedPeerIds: [A], sort: 'price' }, 'block', A)).toEqual({ blockedPeerIds: [A], sort: 'price' })
  })
})

describe('policy matching', () => {
  const peers = [peer(A, { tee: true, teeTier: 'sealed', reputationScore: 70 }), peer(B)]
  it('counts sellers left by the combined policy', () => {
    expect(matchingPeers({ requireTee: true }, peers)).toHaveLength(1)
    expect(matchingPeers(combinePolicies({ requireTee: true }, { blockedPeerIds: [A] }), peers)).toHaveLength(0)
    expect(matchingPeers({ maxInputUsdPerMillion: 0.5 }, peers)).toHaveLength(0)
    // The strictest level of the chain holds, whichever side set it, and `requireTee` alone never loosens it.
    expect(combinePolicies({ requireTee: true, teeLevel: 'private' }, { requireTee: true, teeLevel: 'sealed' })).toEqual({ requireTee: true, teeLevel: 'private' })
    expect(combinePolicies({ requireTee: true }, { requireTee: true, teeLevel: 'private' })).toEqual({ requireTee: true, teeLevel: 'private' })
    expect(combinePolicies({ requireTee: true, teeLevel: 'private' }, { requireTee: true })).toEqual({ requireTee: true, teeLevel: 'private' })
    expect(matchingPeers({ requireTee: true, teeLevel: 'private' }, peers)).toHaveLength(0)
  })
  it('judges the TEE level per model, and an advertised TEE earns nothing', () => {
    const service = peer(A, {}).services[0]!
    const mixed = peer(A, { tee: true, teeTier: 'none', services: [{ ...service, teeTier: 'sealed' }] })
    const advertised = peer(B, { tee: true })
    expect(matchingPeers({ requireTee: true }, [mixed, advertised])).toEqual([mixed])
    // The seller as a whole earns Sealed, this model of its does not.
    expect(matchingPeers({ requireTee: true }, [peer(A, { tee: true, teeTier: 'sealed', services: [{ ...service, teeTier: 'none' }] })])).toEqual([])
    expect(matchingPeers({ allowedPeerLists: ['own'] }, peers, [{ id: 'own', name: 'Own', description: null, peerIds: [B], createdAt: 0 }])).toEqual([peers[1]])
  })
  it('narrows like the gateway: allow lists intersect, caps take the lower', () => {
    expect(combinePolicies({ allowedPeerIds: [A, B], maxInputUsdPerMillion: 3 }, { allowedPeerIds: [B], maxInputUsdPerMillion: 5 }))
      .toEqual({ allowedPeerIds: [B], maxInputUsdPerMillion: 3 })
  })
  it('caps cached input by the input cap when no cached-input cap is set', () => {
    const cached = [peer(A, { services: [{ provider: 'p', service: 'm1', inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion: 0.75, categories: [] }] })]
    const uncached = [peer(A, { services: [{ provider: 'p', service: 'm1', inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion: null, categories: [] }] })]
    expect(matchingPeers({ maxInputUsdPerMillion: 0, maxOutputUsdPerMillion: 0 }, cached)).toHaveLength(0)
    expect(matchingPeers({ maxInputUsdPerMillion: 0, maxOutputUsdPerMillion: 0 }, uncached)).toHaveLength(1)
    expect(matchingPeers({ maxInputUsdPerMillion: 0, maxCachedInputUsdPerMillion: 1 }, cached)).toHaveLength(1)
    expect(combinePolicies({ maxInputUsdPerMillion: 0 }, { maxCachedInputUsdPerMillion: 5 }))
      .toEqual({ maxInputUsdPerMillion: 0, maxCachedInputUsdPerMillion: 0 })
  })
  it('knows when the network has reputation data', () => {
    expect(hasReputationData(peers)).toBe(true)
    expect(hasReputationData([peer(B)])).toBe(false)
    expect(hasReputationData(undefined)).toBe(false)
  })
})

describe('policyChips', () => {
  it('summarises each rule as a short chip', async () => {
    const { policyChips } = await import('./policy')
    expect(policyChips(null)).toEqual([])
    expect(policyChips({})).toEqual([])
    expect(policyChips({
      allowedPeerIds: ['a', 'b', 'c'], requireTee: true, maxInputUsdPerMillion: 2, sort: 'price', preferFreePeers: true,
    })).toEqual(['Allow 3 sellers', 'Sealed (TEE) only', '≤ $2/M in', 'Sort: price', 'Free sellers first'])
    expect(policyChips({ allowedPeerIds: [], allowedPeerLists: ['l1'] })).toEqual(['Allow 1 list'])
    expect(policyChips({ allowedPeerIds: [] })).toEqual(['No seller allowed'])
    expect(policyChips({ blockedPeerIds: ['x'], blockedPeerLists: ['l1', 'l2'] })).toEqual(['Block 1 seller + 2 lists'])
    expect(policyChips({ allowedModels: ['m'], modelRoutes: { m: { peerIds: ['a'] } }, minTrustScore: 70 })).toEqual(['Trust ≥ 70', '1 model', '1 fallback chain'])
  })
})
