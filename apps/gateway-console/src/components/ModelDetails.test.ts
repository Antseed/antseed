import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { NetworkModel, NetworkModelOffer, RoutePreview } from '../api/types'

// The seller list and the call snippets read the signed-in console; here the list shows what each row was given.
vi.mock('./SellerSelection', () => ({
  SellerSelection: ({ preview, row }: { preview: RoutePreview; row: (peerId: string) => Record<'meta' | 'badges' | 'actions', ReactNode> & { selected?: boolean } }) => preview.candidates.map((candidate) => {
    const extras = row(candidate.peerId)
    return createElement('li', { key: candidate.peerId, 'data-peer': candidate.peerId, 'data-selected': String(extras.selected) }, extras.meta, extras.badges, extras.actions)
  }),
}))
vi.mock('./ApiCall', () => ({ ApiCall: ({ model }: { model: string }) => createElement('code', { 'data-call': model }) }))

const { ModelDetails } = await import('./ModelDetails')

const offer = (peerId: string, serviceId: string, extra: Partial<NetworkModelOffer> = {}) => ({
  peerId, displayName: `Example ${peerId}`, serviceId, provider: 'openai', protocols: ['openai-chat-completions'], inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: null,
  usdPerImage: null, contextLength: null, free: false, agentId: null, freeTier: null, reputationScore: null, trustScore: null, verified: false, verificationLinks: [], tee: false, teeScope: null,
  latencyMsP50: null, firstTokenMsP50: null, tokensPerSecondP50: null, modelCheck: null, ...extra,
}) as unknown as NetworkModelOffer

const sealed = offer('aa', 'example-model', { teeTier: 'sealed', teeUpstreams: ['api.example.com'], teeDisclosures: ['upstream_receives_plaintext'] })
const secret = offer('aa', 'example-model-tee', { inputUsdPerMillion: 7, teeTier: 'private', teeUpstreams: ['tee.example'] })
const single = offer('bb', 'example-model', { teeTier: 'sealed', teeUpstreams: ['eu.example.net'] })

const model = (offers: NetworkModelOffer[], extra: Partial<NetworkModel> = {}) => ({
  id: 'example-model', name: 'Example Model', type: 'text', free: false, contextLength: null, capabilities: [], tags: [], aliases: [], offers,
  inputUsdPerMillion: null, outputUsdPerMillion: null, sealedTeeSellers: 1, privateTeeSellers: 0, ...extra,
}) as unknown as NetworkModel

/** Automatic routing in the order given. */
const preview = (...peerIds: string[]) => ({
  model: 'example-model', policy: {}, sources: [], modelAllowed: true,
  candidates: peerIds.map((peerId, index) => ({ peerId, displayName: null, rank: index + 1, eligible: true, reasons: [], selection: null })),
}) as unknown as RoutePreview

function render(offers: NetworkModelOffer[], order: string[], pinnedPeer?: string | null, extra: Partial<NetworkModel> = {}): string {
  const pin = pinnedPeer === undefined ? undefined : { peerId: pinnedPeer, onChange: () => {} }
  return renderToStaticMarkup(createElement(ModelDetails, { model: model(offers, extra), preview: preview(...order), previewLoading: false, pin }))
}
const PROOF = 'View technical proof'

describe('ModelDetails', () => {
  it('shows the proof of the one service a seller has, as expected under Auto and as pinned once pinned', () => {
    const auto = render([sealed, secret, single], ['bb', 'aa'])
    expect(auto).toContain(PROOF)
    expect(auto).toContain('expected seller, not pinned: Example bb')
    const pinned = render([sealed, secret, single], ['aa', 'bb'], 'bb')
    expect(pinned).toContain(PROOF)
    expect(pinned).not.toContain('expected seller')
    expect(pinned).toContain('data-call="bb@example-model"')
  })

  it('shows no one service\'s proof for a seller with several, under Auto or pinned in the chat', () => {
    expect(render([sealed, secret, single], ['aa', 'bb'])).not.toContain(PROOF)
    const pinned = render([sealed, secret, single], ['bb', 'aa'], 'aa')
    expect(pinned).not.toContain(PROOF)
    expect(pinned).toContain('data-peer="aa" data-selected="true"')
    // What the chat sends: the seller, and the model rather than one of its services.
    expect(pinned).toContain('data-call="aa@example-model"')
    expect(pinned.match(/aria-pressed="true"/g)).toHaveLength(1)
  })

  it('shows no other seller\'s proof while the chat is pinned to one that dropped the model', () => {
    expect(render([single], ['bb'], 'cc')).not.toContain(PROOF)
    expect(render([single], ['bb'], null)).toContain(PROOF)
  })

  it('shows the best tier of any seller on Auto, and once pinned only what that route earned', () => {
    const plain = offer('cc', 'example-model')
    const offers = [offer('dd', 'example-model', { teeTier: 'private', teeUpstreams: ['tee.example'] }), sealed, secret, plain]
    /** The tiers named above the seller list, where the model and the route stand. */
    const badges = (pinnedPeer: string | null) => {
      const html = render(offers, ['dd', 'aa', 'cc'], pinnedPeer, { privateTeeSellers: 2 })
      expect(html).toContain('data-peer="dd"')
      return html.slice(0, html.indexOf('data-peer')).match(/(Private|Sealed) \(TEE\)(?=<\/span>)/g) ?? []
    }
    expect(badges(null)).toEqual(['Private (TEE)'])
    expect(badges('dd')).toEqual(['Private (TEE)'])
    // No tier, several services to choose from, and a seller that left: nothing is claimed for the route.
    for (const peer of ['cc', 'aa', 'ee']) expect(badges(peer), peer).toEqual([])
    expect(render([single, plain], ['bb', 'cc'], 'bb').split('data-peer')[0]).toContain('Sealed (TEE)</span>')
  })

  it('gives every service of a seller its own price, badge and Pin', () => {
    const html = render([sealed, secret], ['aa'])
    for (const part of ['Sealed (TEE)</span>', 'Private (TEE)</span>', 'Direct to api.example.com', 'Direct to tee.example', '$7', 'aria-label="Pin example-model"', 'aria-label="Pin example-model-tee"']) expect(html).toContain(part)
  })
})
