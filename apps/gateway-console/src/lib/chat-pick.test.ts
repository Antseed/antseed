import { describe, expect, it } from 'vitest'
import type { ChatModel, ChatModelPeer, RoutePreview } from '../api/types'
import { pinRefused, teeBadgeView } from './tee'
import { autoPick, chatModelTee, isFreeOffer, nextSeller, offerAt, pinnedOfferAt, pickModels, pickPeers, verdictsFrom } from './chat-pick'

const peer = (peerId: string, input: number, output: number, reputation: number, extra: Partial<ChatModelPeer> = {}): ChatModelPeer => ({
  peerId, name: peerId, toolUse: true, reasoning: false, vision: false, tee: false, inputUsdPerMillion: input, outputUsdPerMillion: output, cachedInputUsdPerMillion: null, reputation, freeTier: null, ...extra,
})
const model = (id: string, offers: number, input: number | null, extra: Partial<ChatModel> = {}): ChatModel => ({
  id, name: id.toUpperCase(), toolUse: true, reasoning: false, vision: false, free: false, freeForStakers: false, tee: false, offers, inputUsdPerMillion: input, outputUsdPerMillion: input, peers: [], ...extra,
})

describe('chat pickers', () => {
  it('filters models by every chosen capability and sorts them', () => {
    const models = [model('a', 3, 1), model('b', 9, 0, { free: true }), model('c', 1, 0.5, { reasoning: true, free: true })]
    expect(pickModels(models, new Set(), 'popular').map((m) => m.id)).toEqual(['b', 'a', 'c'])
    expect(pickModels(models, new Set(['free']), 'price').map((m) => m.id)).toEqual(['b', 'c'])
    expect(pickModels(models, new Set(['free', 'reasoning']), 'name').map((m) => m.id)).toEqual(['c'])
  })

  it('orders sellers like automatic routing, skipped ones last, and finds the auto pick', () => {
    const peers = [peer('aa', 0.06, 0.19, 74), peer('bb', 0, 0, 58, { toolUse: false }), peer('cc', 0.05, 0.1, 70)]
    const preview: RoutePreview = {
      model: 'm', policy: {}, sources: [], modelAllowed: true,
      candidates: [
        { peerId: 'AA', displayName: null, rank: 2, eligible: true, reasons: [], inputUsdPerMillion: 0.06, outputUsdPerMillion: 0.19, cachedInputUsdPerMillion: null, trustScore: 74, selection: null },
        { peerId: 'bb', displayName: null, rank: null, eligible: false, reasons: ['buyer config: trust 58 below 60'], inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion: null, trustScore: 58, selection: null },
        { peerId: 'cc', displayName: null, rank: 1, eligible: true, reasons: [], inputUsdPerMillion: 0.05, outputUsdPerMillion: 0.1, cachedInputUsdPerMillion: null, trustScore: 70, selection: null },
      ],
    }
    const verdicts = verdictsFrom(preview)
    expect(pickPeers(peers, new Set(), 'auto', verdicts).map((p) => p.peerId)).toEqual(['cc', 'aa', 'bb'])
    expect(pickPeers(peers, new Set(['free']), 'auto', verdicts).map((p) => p.peerId)).toEqual(['bb'])
    expect(pickPeers(peers, new Set(), 'price', verdicts).map((p) => p.peerId)).toEqual(['bb', 'cc', 'aa'])
    expect(autoPick(preview)?.peerId).toBe('cc')
    expect(autoPick({ ...preview, modelAllowed: false })).toBeNull()
  })
})

describe('pinRefused', () => {
  it('names a seller routing skips below the policy\'s TEE level, which a pin can\'t reach either, but not one still to be checked', () => {
    const candidate = (peerId: string, eligible: boolean, teeTier?: 'none' | 'sealed' | 'private') => ({ peerId, eligible, rank: eligible ? 1 : null, reasons: [], ...(teeTier ? { teeTier } : {}) })
    const below = (policy: RoutePreview['policy']) => {
      const candidates = [candidate('AA', false, 'none'), candidate('bb', false, 'sealed'), candidate('cc', false, 'private'), candidate('dd', true), candidate('ee', false)]
      const preview = { model: 'm', policy, sources: [], modelAllowed: true, candidates } as unknown as RoutePreview
      return ['aa', 'bb', 'cc', 'dd', 'ee'].filter((peerId) => pinRefused(preview, peerId))
    }
    expect(below({})).toEqual([])
    expect(below({ requireTee: true })).toEqual(['aa'])
    expect(below({ requireTee: true, teeLevel: 'private' })).toEqual(['aa', 'bb'])
  })

  it('names one the gateway says a pin can\'t reach, and every one of a model the policy rules out', () => {
    const candidates = [{ peerId: 'AA', eligible: false, rank: null, reasons: [], pinRefused: true }, { peerId: 'bb', eligible: false, rank: null, reasons: [] }]
    const preview = { model: 'm', policy: {}, sources: [], modelAllowed: true, candidates } as unknown as RoutePreview
    const refused = (of: RoutePreview | undefined) => ['aa', 'bb', 'zz'].filter((peerId) => pinRefused(of, peerId))
    expect(refused(preview)).toEqual(['aa'])
    expect(refused({ ...preview, modelAllowed: false, candidates: [] })).toEqual(['aa', 'bb', 'zz'])
    expect(refused(undefined)).toEqual([])
  })
})

describe('nextSeller', () => {
  it('is the next one routing ranks, else another a pin can reach, never one below the policy\'s TEE level', () => {
    const candidate = (peerId: string, rank: number | null, teeTier: 'none' | 'private') => ({ peerId: peerId.toUpperCase(), eligible: rank !== null, rank, reasons: [], teeTier })
    const next = (served: string, ...candidates: Array<ReturnType<typeof candidate>>) =>
      nextSeller([peer('aa', 0, 0, 50), peer('bb', 1, 1, 50), peer('cc', 1, 1, 50)], candidates.length > 0 ? { model: 'm', policy: { teeLevel: 'private' }, sources: [], modelAllowed: true, candidates } as unknown as RoutePreview : undefined, served)
    expect(next('bb')).toBe('aa')
    expect(next('bb', candidate('aa', null, 'none'), candidate('bb', 1, 'private'), candidate('cc', 2, 'private'))).toBe('cc')
    expect(next('cc', candidate('aa', 2, 'private'), candidate('bb', 1, 'private'), candidate('cc', 3, 'private'))).toBe('bb')
    // Left out for something else: a pin may still reach it.
    expect(next('bb', candidate('aa', null, 'none'), candidate('bb', 1, 'private'), candidate('cc', null, 'private'))).toBe('cc')
    expect(next('bb', candidate('aa', null, 'none'), candidate('bb', 1, 'private'), candidate('cc', null, 'none'))).toBeNull()
  })

  it('knows a seller however its peer id is written', () => {
    const candidates = [{ peerId: '0xabcd', eligible: false, rank: null, reasons: [], teeTier: 'none' }, { peerId: '0xbbbb', eligible: true, rank: 1, reasons: [], teeTier: 'private' }, { peerId: '0xcccc', eligible: true, rank: 2, reasons: [], teeTier: 'private' }]
    const next = (served: string, ...ids: string[]) =>
      nextSeller(ids.map((id) => peer(id, 0, 0, 50)), { model: 'm', policy: { teeLevel: 'private' }, sources: [], modelAllowed: true, candidates } as unknown as RoutePreview, served)
    expect(next('0xbbbb', '0xAbCd', '0xBbBb')).toBeNull()
    expect(next('0xBBBB', '0xbbbb', '0xAbCd')).toBeNull()
    expect(next('0xAbCd', '0xCcCc', '0xBbBb')).toBe('0xBbBb')
  })
})

describe('nextSeller at a level, with a seller that has no tier yet', () => {
  const next = (of: Partial<ChatModelPeer>, candidate: object = {}) => nextSeller([peer('aa', 1, 1, 50, of), peer('bb', 1, 1, 50, { teeTier: 'private' })], {
    model: 'm', policy: { teeLevel: 'private' }, sources: [], modelAllowed: true,
    candidates: [{ peerId: 'aa', eligible: true, rank: 2, reasons: [], ...candidate }, { peerId: 'bb', eligible: true, rank: 1, reasons: [], teeTier: 'private' }],
  } as unknown as RoutePreview, 'bb', 'private')

  it('is that one while routing ranks it: it is checked before anything is sent', () => {
    expect(next({})).toBe('aa')
    expect(pinnedOfferAt(peer('aa', 1, 1, 50), 'private')?.peerId).toBe('aa')
  })

  it('is not one known to be below the level, by the list or by the preview, nor one not ranked or refused', () => {
    expect([next({ teeTier: 'none' }), next({ teeTier: 'sealed' }), next({}, { teeTier: 'none' }), next({}, { teeTier: 'sealed' })]).toEqual([null, null, null, null])
    expect([next({}, { eligible: false, rank: null }), next({}, { rank: null }), next({}, { pinRefused: true })]).toEqual([null, null, null])
    expect([pinnedOfferAt(peer('aa', 1, 1, 50, { teeTier: 'none' }), 'private'), pinnedOfferAt(undefined, 'none')]).toEqual([null, null])
  })
})

describe('chatModelTee', () => {
  const seller = (peerId: string, teeTier: 'none' | 'sealed' | 'private', ...teeUpstreams: string[]) => peer(peerId, 1, 1, 50, { teeTier, teeUpstreams })

  it('keeps every host the best tier sends prompts to, once, and no other tier\'s', () => {
    const tee = chatModelTee({ peers: [seller('aa', 'sealed', 'api.example.com'), seller('bb', 'sealed', 'eu.example.net', 'api.example.com'), seller('cc', 'none', 'relay.example'), peer('dd', 1, 1, 50)] })
    expect(tee).toEqual({ teeTier: 'sealed', teeUpstreams: ['api.example.com', 'eu.example.net'] })
    const badge = teeBadgeView(tee)!
    expect(badge.label).toBe('Sealed (TEE)')
    for (const host of tee.teeUpstreams) expect(badge.title).toContain(host)
    expect(chatModelTee({ peers: [seller('aa', 'sealed', 'api.example.com'), seller('bb', 'private', 'tee.example')] })).toEqual({ teeTier: 'private', teeUpstreams: ['tee.example'] })
  })

  it('names no host when no seller earned a tier', () => {
    expect(chatModelTee({ peers: [seller('cc', 'none', 'relay.example')] })).toEqual({ teeTier: 'none', teeUpstreams: [] })
  })
})

describe('a seller with a free offer without a TEE and a dearer Private one', () => {
  const secret = peer('aa', 4, 4, 50, { teeTier: 'private', teeUpstreams: ['tee.example'] })
  const free = peer('aa', 0, 0, 50, { teeTier: 'none', teeUpstreams: [], teeOffer: secret })
  const offers = (...filters: Array<'free' | 'tee' | 'tools'>) => pickPeers([free], new Set(filters), 'auto', new Map()).map((offer) => [isFreeOffer(offer), offer.teeTier])

  it('is listed with each offer, and no offer passes for both Free and TEE', () => {
    expect(offers()).toEqual([[true, 'none'], [false, 'private']])
    expect(offers('free')).toEqual([[true, 'none']])
    expect(offers('tee')).toEqual([[false, 'private']])
    expect(offers('free', 'tee')).toEqual([])
  })

  it('makes its model neither both at once', () => {
    const models = (peers: ChatModelPeer[], ...filters: Array<'free' | 'tee'>) => pickModels([model('m', 1, 0, { free: true, peers })], new Set(filters), 'name').length
    expect([models([free], 'free'), models([free], 'tee'), models([free], 'free', 'tee')]).toEqual([1, 1, 0])
    const both = peer('bb', 0, 0, 50, { teeTier: 'sealed', teeUpstreams: ['api.example.com'] })
    expect(models([free, both], 'free', 'tee')).toBe(1)
    // Filtered to free, the badge is the free offer's.
    expect([chatModelTee({ peers: [free, both] }).teeTier, chatModelTee({ peers: [free, both] }, true).teeTier]).toEqual(['private', 'sealed'])
  })

  it('answers at a level with the offer that meets it, and is no next seller at one it can\'t reach', () => {
    expect([offerAt(free, 'none'), offerAt(free, 'sealed'), offerAt(free, 'private')]).toEqual([free, secret, secret])
    expect(offerAt(peer('bb', 0, 0, 50), 'sealed')).toBeNull()
    expect([nextSeller([peer('bb', 0, 0, 50), free], undefined, 'cc', 'private'), nextSeller([peer('bb', 0, 0, 50)], undefined, 'cc', 'private')]).toEqual(['aa', null])
  })
})

describe('isFreeOffer', () => {
  it('is not free when only cached input is charged', () => {
    expect(isFreeOffer(peer('a', 0, 0, 1, { cachedInputUsdPerMillion: 0.1 }))).toBe(false)
    expect(isFreeOffer(peer('b', 0, 0, 1, { cachedInputUsdPerMillion: 0 }))).toBe(true)
    expect(isFreeOffer(peer('c', 0, 0, 1))).toBe(true)
  })
})
