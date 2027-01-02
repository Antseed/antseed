import { describe, expect, it } from 'vitest'
import type { Peer, RoutePreview, RoutingPolicy } from '../api/types'
import { exclusionCounts, exclusionsFor, policySentences } from './policy-explain'

const A = 'aa'.repeat(20)
const B = 'bb'.repeat(20)
const C = 'cc'.repeat(20)
const peer = (peerId: string, name: string) => ({ peerId, displayName: name, tee: true, verified: false, reputationScore: null }) as unknown as Peer
const PEERS = [peer(A, 'Alpha'), peer(B, 'Beta'), peer(C, 'Gamma')]

const candidate = (peerId: string, eligible: boolean, trustScore: number, input = 1): RoutePreview['candidates'][number] => ({
  peerId, displayName: null, rank: eligible ? 1 : null, eligible, reasons: [], inputUsdPerMillion: input, outputUsdPerMillion: 2, cachedInputUsdPerMillion: null, trustScore, selection: null,
})

describe('policy sentences', () => {
  it('says each rule in words, with seller names', () => {
    expect(policySentences({
      allowedModels: ['m1'], blockedPeerIds: [B], requireTee: true, minTrustScore: 40, maxInputUsdPerMillion: 2,
      modelRoutes: { m1: { peerIds: [A, C], strict: true } }, sort: 'price', preferFreePeers: true,
    }, PEERS)).toEqual([
      'Only these models: m1.',
      'Never uses Beta.',
      'Only Sealed (TEE) or Private (TEE) sellers.',
      'Only sellers with trust 40 or more.',
      'Pays at most $2.00/M input.',
      'For m1: tries Alpha, then Gamma first, and no other seller.',
      'Ranks the cheapest seller first.',
      'Free sellers first.',
    ])
  })

  it('is empty for no policy, and names seller lists', () => {
    expect(policySentences(null, PEERS)).toEqual([])
    expect(policySentences({ allowedPeerLists: ['pl_1'] }, PEERS, [{ id: 'pl_1', name: 'Ours', description: null, peerIds: [A], createdAt: 0 }]))
      .toEqual(['Only these sellers: the “Ours” seller list (1).'])
  })
})

describe('which level keeps a seller out', () => {
  const preview: RoutePreview = {
    model: 'm1', modelAllowed: true, policy: {},
    sources: [
      { level: 'buyer', id: null, policy: { minTrustScore: 60 } },
      { level: 'gateway', id: null, policy: { blockedPeerIds: [B] } },
      { level: 'workspace', id: 'ws', policy: { maxInputUsdPerMillion: 2 } },
    ],
    candidates: [candidate(A, true, 90), candidate(B, false, 90), candidate(C, false, 50, 3)],
  }

  it('names every level that excludes it, top to bottom', () => {
    expect(exclusionsFor(preview, preview.candidates[1]!, PEERS)).toEqual([{ level: 'gateway', levelId: null, rule: 'blocks it' }])
    expect(exclusionsFor(preview, preview.candidates[2]!, PEERS).map((entry) => `${entry.level}: ${entry.rule}`)).toEqual([
      'buyer: requires trust 60+ (it has 50)',
      'workspace: caps input at $2.00/M (it asks $3.00)',
    ])
    expect(exclusionsFor(preview, preview.candidates[0]!, PEERS)).toEqual([])
  })

  it('judges every level\'s trust minimum on the 10% a DIFF model check leaves', () => {
    const flagged = [{ ...PEERS[0]!, diffServices: ['m1'] }, PEERS[1]!, PEERS[2]!]
    const withTrustFloor = { ...preview, sources: [...preview.sources, { level: 'key' as const, id: 'k', policy: { minTrustScore: 60 } }] }
    expect(exclusionsFor(withTrustFloor, candidate(A, false, 90), flagged).map((entry) => `${entry.level}: ${entry.rule}`)).toEqual([
      'buyer: requires trust 60+ (it has 9, 10% of 90 after a DIFF model check)',
      'key: requires trust 60+ (it has 9, 10% of 90 after a DIFF model check)',
    ])
    // A buyer that already cut the score reports the score before the cut; it is cut once,
    // even when the peer list is missing or has not seen the DIFF yet.
    expect(exclusionsFor(withTrustFloor, { ...candidate(A, false, 9), trustScoreBeforeCut: 90 }, PEERS)
      .map((entry) => entry.rule)).toEqual([
      'requires trust 60+ (it has 9, 10% of 90 after a DIFF model check)',
      'requires trust 60+ (it has 9, 10% of 90 after a DIFF model check)',
    ])
    expect(exclusionsFor({ ...withTrustFloor, model: 'm2' }, candidate(A, false, 90), flagged)).toEqual([])
  })

  it('explains a cached-input price over the input cap when no cached-input cap is set', () => {
    const cachedOnly = { ...candidate(A, false, 90, 0), outputUsdPerMillion: 0, cachedInputUsdPerMillion: 0.75 }
    const at = (policy: RoutingPolicy) => exclusionsFor({ ...preview, sources: [{ level: 'key', id: 'k', policy }] }, cachedOnly, PEERS).map((entry) => entry.rule)
    expect(at({ maxInputUsdPerMillion: 0, maxOutputUsdPerMillion: 0 })).toEqual(['allows only free input, cached input too (it asks $0.75 for cached input)'])
    expect(at({ maxInputUsdPerMillion: 0.5 })).toEqual(['caps input at $0.50/M, cached input too (it asks $0.75 for cached input)'])
    expect(at({ maxInputUsdPerMillion: 0, maxCachedInputUsdPerMillion: 0.5 })).toEqual(['caps cached input at $0.50/M (it asks $0.75 for cached input)'])
    expect(at({ maxInputUsdPerMillion: 0, maxCachedInputUsdPerMillion: 1 })).toEqual([])
    expect(exclusionsFor({ ...preview, sources: [{ level: 'key', id: 'k', policy: { maxInputUsdPerMillion: 0 } }] }, { ...cachedOnly, cachedInputUsdPerMillion: null }, PEERS)).toEqual([])
  })

  it('counts what each level keeps out', () => {
    expect(Object.fromEntries(exclusionCounts(preview, PEERS))).toEqual({ buyer: 1, gateway: 1, workspace: 1 })
  })
})

describe('a TEE level keeps sellers out', () => {
  const at = (level: 'sealed' | 'private' | undefined, teeTier: 'none' | 'sealed' | 'private' | undefined) => exclusionsFor({
    model: 'm1', modelAllowed: true, policy: {}, candidates: [],
    sources: [{ level: 'workspace', id: 'ws', policy: level ? { requireTee: true, teeLevel: level } : { requireTee: true } }],
  }, { ...candidate(A, false, 90), ...(teeTier ? { teeTier } : {}) }, PEERS).map((entry) => entry.rule)
  it('by the tier it earned for the model, not by what it advertises', () => {
    expect(at('private', 'sealed')).toEqual(['requires Private (TEE)'])
    expect(at('sealed', 'none')).toEqual(['requires Sealed (TEE) or stricter'])
    expect(at(undefined, undefined)).toEqual(['requires Sealed (TEE) or stricter'])
    expect(at('sealed', 'private')).toEqual([])
    expect(at(undefined, 'sealed')).toEqual([])
  })
})
