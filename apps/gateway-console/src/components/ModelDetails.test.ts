import { createElement, isValidElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { NetworkModel, NetworkModelOffer, RoutePreview } from '../api/types'

// The seller list and the call snippets read the signed-in console; here the list shows what each row was given.
vi.mock('./SellerSelection', () => ({
  SellerSelection: ({ preview, row, pin }: { preview: RoutePreview; pin?: object; row: (peerId: string) => Record<'meta' | 'badges' | 'actions', ReactNode> & { selected?: boolean } }) => preview.candidates.map((candidate) => {
    const extras = row(candidate.peerId)
    page.rows.push(extras.meta, extras.actions)
    return createElement('li', { key: candidate.peerId, 'data-peer': candidate.peerId, 'data-selected': String(extras.selected) }, extras.meta, extras.badges,
      // As the real list does: a row that names no actions gets the seller's own Pin.
      extras.actions ?? (pin && createElement('button', { 'aria-pressed': false }, 'Pin')))
  }),
}))
vi.mock('./ApiCall', () => ({ ApiCall: ({ model, teeLevel }: { model: string; teeLevel?: string }) => createElement('code', { 'data-call': model, 'data-level': teeLevel }) }))
// A static render forgets its state: the Models page's own pin is kept here from one render to the next.
const page = vi.hoisted(() => ({ route: '', rows: [] as unknown[] }))
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>()
  return { ...react, useState: (initial: unknown) => (initial === '' ? [page.route, (next: string) => { page.route = next }] : react.useState(initial)) }
})

const { ModelDetails } = await import('./ModelDetails')
const { offerKey } = await import('../lib/serving-offer')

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

function render(offers: NetworkModelOffer[], order: string[], pinnedPeer?: string | null, extra: Partial<NetworkModel> = {}, policy = {}, teeLevel: 'none' | 'sealed' | 'private' = 'none'): string {
  const pin = pinnedPeer === undefined ? undefined : { peerId: pinnedPeer, teeLevel, onChange: () => {} }
  page.rows = []
  return renderToStaticMarkup(createElement(ModelDetails, { model: model(offers, extra), preview: { ...preview(...order), policy }, previewLoading: false, pin }))
}
/** Clicks the button of this name among the seller rows of the last render. */
function click(label: string): void {
  const buttons = (node: unknown): Array<{ onClick: () => void }> => {
    if (Array.isArray(node)) return node.flatMap(buttons)
    if (!isValidElement<{ children?: unknown; onClick: () => void }>(node)) return []
    return [...((node.props as Record<string, unknown>)['aria-label'] === label ? [node.props] : []), ...buttons(node.props.children)]
  }
  const found = buttons(page.rows)
  expect(found, label).toHaveLength(1)
  found[0]!.onClick()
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

  it('shows no proof of a listing whose upstream hosts are not those the preview has for the seller', () => {
    const show = (...teeUpstreams: string[]) => {
      const routed = preview('bb')
      Object.assign(routed.candidates[0]!, { teeTier: 'sealed', teeUpstreams, inputUsdPerMillion: 1, outputUsdPerMillion: 2 })
      const two = offer('bb', 'example-model', { teeTier: 'sealed', teeUpstreams: ['eu.example.net', 'api.example.com'] })
      return renderToStaticMarkup(createElement(ModelDetails, { model: model([two]), preview: routed, previewLoading: false })).includes(PROOF)
    }
    expect(show('api.example.com', 'EU.example.net')).toBe(true)
    expect(show('api.example.com')).toBe(false)
    expect(show('api.example.com', 'us.example.net')).toBe(false)
    expect(show('api.example.com', 'eu.example.net', 'us.example.net')).toBe(false)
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

  it('calls a pinned offer at the level it is shown with, where the seller has the same service through a cheaper provider', () => {
    const free = offer('aa', 'example-model', { provider: 'relayer', inputUsdPerMillion: 0, outputUsdPerMillion: 0, free: true, teeTier: 'none', teeUpstreams: ['relay.example'] })
    const dear = offer('aa', 'example-model', { inputUsdPerMillion: 7, teeTier: 'private', teeUpstreams: ['tee.example'] })
    const show = (policy = {}) => render([free, dear], ['aa'], undefined, { privateTeeSellers: 1 }, policy)
    page.route = ''
    // Automatic, the free offer may answer: Private is there to choose, and nothing says this call gets it.
    const auto = show()
    expect(auto).not.toContain(PROOF)
    expect(auto).toContain('data-level="none"')
    expect(auto).toContain('An available option, not a guarantee: your routing policy does not ask for Private (TEE).')
    click('Pin example-model · Private (TEE)')
    const secretly = show()
    expect(secretly).toContain('data-call="aa@example-model" data-level="private"')
    expect(secretly).toContain('Direct to tee.example')
    expect(secretly).toContain(PROOF)
    expect(secretly).not.toContain('not a guarantee')
    expect(secretly.match(/aria-pressed="true"/g)).toHaveLength(1)
    click('Pin example-model')
    const freely = show()
    expect(freely).toContain('data-call="aa@example-model" data-level="none"')
    expect(freely).not.toContain(PROOF)
    page.route = ''
    // A policy that asks for the level holds every call to it.
    const required = show({ requireTee: true, teeLevel: 'private' })
    expect(required).toContain('data-level="private"')
    expect(required).not.toContain('not a guarantee')
  })

  it('shows the pinned offer\'s own price, and each offer of a seller beside its own badges and Pin', () => {
    const free = offer('aa', 'example-model', { provider: 'relayer', inputUsdPerMillion: 0, outputUsdPerMillion: 0, free: true })
    const dear = offer('aa', 'example-model', { inputUsdPerMillion: 7, outputUsdPerMillion: 2, teeTier: 'private', teeUpstreams: ['tee.example'] })
    const show = () => {
      const html = render([free, dear], ['aa'], undefined, { free: true, privateTeeSellers: 1, inputUsdPerMillion: { min: 0, max: 7 }, outputUsdPerMillion: { min: 0, max: 2 } })
      const [head, row] = html.split('data-peer="aa"') as [string, string]
      return { head, groups: row.split('role="group"').slice(1) }
    }
    const names = (part: string) => ['Free</span>', 'Private (TEE)</span>', '$0.00', '$7.00', '$2.00'].filter((name) => part.includes(name))
    page.route = ''
    const auto = show()
    expect(auto.head).toContain('Free</span>')
    expect(auto.groups).toHaveLength(2)
    expect(names(auto.groups[0]!)).toEqual(['Free</span>'])
    expect(names(auto.groups[1]!)).toEqual(['Private (TEE)</span>', '$7.00', '$2.00'])
    for (const [index, name] of ['Pin example-model', 'Pin example-model · Private (TEE)'].entries()) {
      expect(auto.groups[index]!.match(/aria-label="(Pin [^"]*)"/g)).toEqual([`aria-label="${name}"`])
    }
    click('Pin example-model · Private (TEE)')
    expect(names(show().head)).toEqual(['Private (TEE)</span>', '$7.00', '$2.00'])
    click('Pin example-model')
    expect(names(show().head)).toContain('Free</span>')
    expect(names(show().head)).not.toContain('Private (TEE)</span>')
    expect(auto.head).toContain('No free offer has this level.')
    page.route = ''
  })

  it('prices only the offers the routing policy lets answer, and lets no other be pinned', () => {
    const free = offer('aa', 'example-model', { provider: 'relayer', inputUsdPerMillion: 0, outputUsdPerMillion: 0, free: true, teeTier: 'none' })
    const dear = offer('aa', 'example-model', { inputUsdPerMillion: 7, outputUsdPerMillion: 2, teeTier: 'private', teeUpstreams: ['tee.example'] })
    const show = (policy: object, pinnedPeer?: string) => {
      const html = render([free, dear], ['aa'], pinnedPeer, { free: true, privateTeeSellers: 1, inputUsdPerMillion: { min: 0, max: 7 }, outputUsdPerMillion: { min: 0, max: 2 } }, policy)
      const [head, rest] = html.split('data-peer="aa"') as [string, string]
      const button = /<button[^>]*aria-label="Pin(?:ned)? example-model"[^>]*>/.exec(rest)?.[0] ?? ''
      return { head, button, call: /data-call="[^"]*" data-level="[^"]*"/.exec(rest)![0], routes: (rest.match(/<option/g) ?? []).length }
    }
    page.route = ''
    const open = show({})
    expect(open.button).not.toContain('disabled')
    click('Pin example-model')
    expect(show({}).call).toBe('data-call="aa@example-model" data-level="none"')
    // The pin was made before the policy asked for Private: it no longer holds.
    for (const pinnedPeer of [undefined, 'aa']) {
      const { head, call } = show({ requireTee: true, teeLevel: 'private' }, pinnedPeer)
      expect(head).not.toContain('Free')
      for (const part of ['$7.00', '$2.00', 'Private (TEE)</span>', PROOF]) expect(head).toContain(part)
      expect(call).toBe(`data-call="${pinnedPeer ? 'aa@' : ''}example-model" data-level="private"`)
    }
    const held = show({ requireTee: true, teeLevel: 'private' })
    expect(held.button).toContain('disabled')
    expect(held.button).toContain('aria-pressed="false"')
    expect(held.button).toContain('Below the level your routing policy asks for: Private (TEE)')
    expect([open.routes, held.routes]).toEqual([3, 2])
    page.route = ''
  })

  it('quotes no other seller for a chat pinned to one below the policy\'s level, and lets none like it be pinned', () => {
    const free = offer('aa', 'example-model', { provider: 'relayer', inputUsdPerMillion: 0, outputUsdPerMillion: 0, free: true, teeTier: 'none' })
    const dear = offer('bb', 'example-model', { inputUsdPerMillion: 7, outputUsdPerMillion: 2, teeTier: 'private', teeUpstreams: ['tee.example'] })
    const needsPrivate = { requireTee: true, teeLevel: 'private' }
    const show = (offers: NetworkModelOffer[], pinnedPeer: string | null, policy: object = needsPrivate) => {
      const html = render(offers, offers.map(({ peerId }) => peerId), pinnedPeer, { free: true, privateTeeSellers: 1, inputUsdPerMillion: { min: 0, max: 7 }, outputUsdPerMillion: { min: 0, max: 2 } }, policy)
      const rows = html.split('data-peer=')
      return { head: rows[0]!, pinOf: (index: number) => /<button[^>]*aria-pressed="[^>]*>/.exec(rows[index + 1]!)![0], routes: [...html.matchAll(/<option[^>]*>([^<]*)/g)].map((match) => match[1]) }
    }
    for (const offers of [[free], [free, dear]]) {
      const { head, pinOf, routes } = show(offers, 'aa')
      for (const part of ['Free', '$7.00', '$2.00', '$0', '(TEE)', PROOF]) expect(head, part).not.toContain(part)
      expect(head).toContain('Example aa has no offer at the level your routing policy asks for: requests pinned to it are refused.')
      // It can be taken off, and is still named where the call is.
      expect(pinOf(0)).not.toContain('disabled')
      expect(routes).toContain('Example aa')
    }
    for (const pinnedPeer of [null, 'bb']) {
      const { head, pinOf, routes } = show([free, dear], pinnedPeer)
      for (const part of ['$7.00', '$2.00', 'Private (TEE)</span>']) expect(head).toContain(part)
      expect(head).not.toContain('are refused')
      expect(pinOf(0)).toContain('disabled')
      expect(pinOf(1)).not.toContain('disabled')
      expect(routes).toEqual(['Best provider (automatic)', 'Example bb'])
    }
    expect(show([free, dear], null, {}).pinOf(0)).not.toContain('disabled')
    // Not checked yet, and routing would try it: the check comes with the request.
    expect(show([offer('cc', 'example-model')], null).pinOf(0)).not.toContain('disabled')
  })

  it('quotes a chat the offer that serves the policy\'s level, where the seller has a stronger one too', () => {
    const tiers = [
      offer('aa', 'example-model', { provider: 'relayer', inputUsdPerMillion: 0, outputUsdPerMillion: 0, free: true, teeTier: 'none' }),
      offer('aa', 'example-model', { provider: 'lab', inputUsdPerMillion: 3, outputUsdPerMillion: 2, teeTier: 'sealed', teeUpstreams: ['api.example.com'] }),
      offer('aa', 'example-model', { provider: 'enclave', inputUsdPerMillion: 7, outputUsdPerMillion: 7, teeTier: 'private', teeUpstreams: ['tee.example'] }),
    ]
    const show = (policy: object) => {
      const html = render(tiers, ['aa'], 'aa', { free: true, sealedTeeSellers: 1, privateTeeSellers: 1 }, policy)
      return { head: html.split('data-peer')[0]!, level: /data-level="([^"]*)"/.exec(html)![1] }
    }
    const sealedChat = show({ requireTee: true, teeLevel: 'sealed' })
    for (const part of ['$3.00', '$2.00', 'Sealed (TEE)</span>', 'api.example.com', PROOF]) expect(sealedChat.head, part).toContain(part)
    for (const part of ['$7.00', 'Private (TEE)', 'tee.example', 'Free', 'not a guarantee']) expect(sealedChat.head, part).not.toContain(part)
    expect(sealedChat.level).toBe('sealed')
    const privateChat = show({ requireTee: true, teeLevel: 'private' })
    for (const part of ['$7.00', 'Private (TEE)</span>', 'tee.example']) expect(privateChat.head, part).toContain(part)
    // Without a level any of the three may serve: a range of this seller's, and no claim.
    const open = show({})
    expect(open.head).toContain('$0–$7.00')
    expect(open.head).not.toContain('(TEE)')
  })

  it('quotes nothing as sure where routing leaves the seller out, or would use another of its offers', () => {
    const lab = offer('aa', 'example-model', { provider: 'lab', inputUsdPerMillion: 3, outputUsdPerMillion: 2, teeTier: 'sealed', teeUpstreams: ['api.example.com'] })
    const enclave = offer('aa', 'example-model', { provider: 'enclave', inputUsdPerMillion: 2, outputUsdPerMillion: 7, teeTier: 'private', teeUpstreams: ['tee.example'] })
    const show = (peerId: string | null, candidate: object, policy: object = { teeLevel: 'sealed', maxInputUsdPerMillion: 2 }) => {
      const previewed = { ...preview('aa'), policy }
      previewed.candidates = [{ ...previewed.candidates[0]!, ...candidate }]
      page.rows = []
      const element = createElement(ModelDetails, { model: model([lab, enclave], { privateTeeSellers: 1 }), preview: previewed as unknown as RoutePreview, previewLoading: false, pin: { peerId, teeLevel: 'none' as const, onChange: () => {} } })
      return renderToStaticMarkup(element).split('data-peer')[0]!
    }
    const overCap = { eligible: false, rank: null, reasons: ['over input price cap'], inputUsdPerMillion: 3, outputUsdPerMillion: 2, teeTier: 'sealed' }
    for (const peerId of ['aa', null]) {
      const refused = show(peerId, overCap)
      for (const part of ['$3.00', '$2.00', '$7.00', '(TEE)', PROOF]) expect(refused, `${peerId} ${part}`).not.toContain(part)
      // The preview speaks of the other offer, as one from an older gateway or a moment ago can.
      const other = show(peerId, { inputUsdPerMillion: 2, outputUsdPerMillion: 7, teeTier: 'private' })
      expect(other).not.toContain(PROOF)
      const served = show(peerId, { inputUsdPerMillion: 3, outputUsdPerMillion: 2, teeTier: 'sealed' }, { teeLevel: 'sealed', maxInputUsdPerMillion: 4 })
      for (const part of ['$3.00', '$2.00', 'api.example.com', PROOF]) expect(served, `${peerId} ${part}`).toContain(part)
    }
    expect(show('aa', overCap)).toContain('Automatic routing leaves out Example aa: over input price cap. Requests pinned to it may be refused.')
    expect(show('aa', overCap, {})).not.toContain(PROOF)
  })

  const sealedAt = (price: Partial<NetworkModelOffer>) => offer('aa', 'example-model', { teeTier: 'sealed', teeUpstreams: ['api.example.com'], ...price })
  const paidOffer = sealedAt({ inputUsdPerMillion: 3, outputUsdPerMillion: 2 })
  const freeOffer = sealedAt({ inputUsdPerMillion: 0, outputUsdPerMillion: 0, free: true })
  const cachedOffer = sealedAt({ inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion: 3 })
  const pricesOf = ({ inputUsdPerMillion, outputUsdPerMillion, cachedInputUsdPerMillion }: NetworkModelOffer) => ({ inputUsdPerMillion, outputUsdPerMillion, cachedInputUsdPerMillion })
  /** The whole panel of a model with this one offer, its provider rows included, pinned and on Auto, in the chat and on the Models page. */
  const panels = (listed: NetworkModelOffer, candidate: object | null, modelAllowed = true): Array<[string, string]> => (
    [['chat pin', { peerId: 'aa' }, ''], ['chat on Auto', { peerId: null }, ''], ['models page pin', undefined, 'aa:openai:example-model'], ['models page on Auto', undefined, '']] as const
  ).flatMap(([name, pin, route]) => [{}, { teeLevel: 'sealed', maxInputUsdPerMillion: 10 }].map((policy): [string, string] => {
    page.route = route
    page.rows = []
    const candidates = candidate ? [{ ...preview('aa').candidates[0]!, teeTier: 'sealed', ...candidate }] : []
    const previewed = { ...preview(), policy, modelAllowed, candidates } as unknown as RoutePreview
    const html = renderToStaticMarkup(createElement(ModelDetails, { model: model([listed]), preview: previewed, previewLoading: false, ...(pin ? { pin: { teeLevel: 'none' as const, ...pin, onChange: () => {} } } : {}) }))
    page.route = ''
    const [panel, call] = html.split('>API call<')
    expect(call).toBeDefined()
    expect(panel).toMatch(/>Pin(ned)?</)
    return [`${name}, ${JSON.stringify(policy)}`, panel!]
  }))
  const quotesNothing = (shown: Array<[string, string]>) => {
    for (const [name, panel] of shown) for (const part of [/\$\d/, /Free/, /\(TEE\)/, new RegExp(PROOF)]) expect(panel, `${name} ${part}`).not.toMatch(part)
  }

  it('quotes no price and no proof from a list the preview contradicts, or for a model the policy rules out', () => {
    for (const listed of [paidOffer, freeOffer]) quotesNothing(panels(listed, { inputUsdPerMillion: 5, outputUsdPerMillion: 6, cachedInputUsdPerMillion: null }))
    for (const listed of [paidOffer, freeOffer, cachedOffer]) for (const candidate of [null, pricesOf(listed)]) quotesNothing(panels(listed, candidate, false))
    for (const [listed, parts] of [[paidOffer, ['$3.00', '$2.00']], [freeOffer, ['Free']], [cachedOffer, ['$0', '$3.00']]] as const) for (const [name, panel] of panels(listed, pricesOf(listed))) {
      expect(panel, name).toContain(PROOF)
      for (const place of panel.split('data-peer')) for (const part of [...parts, '(TEE)']) expect(place, `${name} ${part}`).toContain(part)
    }
  })

  it('does not call an offer free once the preview knows no price for it', () => {
    for (const unknown of [{ inputUsdPerMillion: null, outputUsdPerMillion: null }, { inputUsdPerMillion: null }, { outputUsdPerMillion: null }]) {
      quotesNothing(panels(freeOffer, { ...pricesOf(freeOffer), eligible: false, rank: null, reasons: ['input price unknown'], ...unknown }))
    }
    // No rate for cached input and one of zero are both no charge, and a rate the preview leaves out takes nothing back.
    for (const candidate of [{ ...pricesOf(freeOffer), cachedInputUsdPerMillion: 0 }, {}]) for (const [name, panel] of panels(freeOffer, candidate)) for (const place of panel.split('data-peer')) expect(place, name).toContain('Free')
  })

  it('quotes no price and no proof once the one rate listed, for cached input, is no longer charged', () => {
    quotesNothing(panels(cachedOffer, { ...pricesOf(cachedOffer), cachedInputUsdPerMillion: null }))
  })

  it('shows a charge for cached input at the top, beside plain zeroes', () => {
    const cached = offer('aa', 'example-model', { inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion: 1 })
    const other = offer('bb', 'example-model', { inputUsdPerMillion: 3, outputUsdPerMillion: 4 })
    const free = offer('cc', 'example-model', { inputUsdPerMillion: 0, outputUsdPerMillion: 0, free: true })
    const head = (offers: NetworkModelOffer[], extra: Partial<NetworkModel> = {}) => render(offers, offers.map(({ peerId }) => peerId), undefined, extra).split('data-peer')[0]!
    const zero = { min: 0, max: 0 }
    page.route = ''
    expect(head([cached, other])).not.toContain('Cached input')
    page.route = 'aa:openai:example-model'
    for (const html of [head([cached, other]), (page.route = '', head([cached], { inputUsdPerMillion: zero, outputUsdPerMillion: zero }))]) {
      expect(html).not.toContain('Free')
      expect(html.match(/\$0(?![.\d–])/g)).toHaveLength(2)
      expect(html).toContain('Cached input $/M')
      expect(html).toContain('$1.00')
    }
    // Beside a free seller the charge is a range, and the model is still free from that one.
    const both = head([cached, free], { free: true, inputUsdPerMillion: zero, outputUsdPerMillion: zero })
    expect(both).toContain('Free</span>')
    expect(both).toContain('$0–$1.00')
    expect(head([free], { free: true, inputUsdPerMillion: zero, outputUsdPerMillion: zero })).not.toContain('Cached input')
  })

  it('takes a preview without a rate for cached input at the price of ordinary input', () => {
    // At a paid price for input, cached input is charged at it where there is no rate, and is free where the rate is zero.
    for (const [listed, previewed] of [[null, 0], [0, null]] as const) {
      quotesNothing(panels({ ...paidOffer, cachedInputUsdPerMillion: listed }, { ...pricesOf(paidOffer), cachedInputUsdPerMillion: previewed }))
    }
    for (const [listed, previewed] of [[null, null], [0, 0], [null, 3], [3, null], [0, undefined]] as const) {
      for (const [name, panel] of panels({ ...paidOffer, cachedInputUsdPerMillion: listed }, { ...pricesOf(paidOffer), cachedInputUsdPerMillion: previewed })) expect(panel, `${name} ${listed} ${previewed}`).toContain('$3.00')
    }
    for (const [listed, previewed] of [[null, 0], [0, null]] as const) {
      for (const [name, panel] of panels({ ...freeOffer, cachedInputUsdPerMillion: listed }, { ...pricesOf(freeOffer), cachedInputUsdPerMillion: previewed })) expect(panel, `${name} ${listed} ${previewed}`).toContain('Free')
    }
  })

  it('lists a seller once without a preview too, with one Pin per level in the chat and one per offer on the Models page', () => {
    const list = (pinnedPeer?: string) => render([sealed, secret, single], [], pinnedPeer, { sellers: 2 } as Partial<NetworkModel>).split('Providers offering this model')[1]!.split('</ul>')[0]!
    const chat = list('aa')
    expect(chat.match(/aria-pressed="true"/g)).toHaveLength(1)
    expect(chat.match(/aria-pressed=/g)).toHaveLength(3)
    expect(chat.match(/role="group"/g)).toHaveLength(2)
    page.route = ''
    expect(list().match(/aria-pressed=/g)).toHaveLength(3)
  })

  it('pins a chat at the level of the offer picked, one Pin for each level a seller has', () => {
    const pins: unknown[][] = []
    const show = (offers: NetworkModelOffer[], peerId: string | null = null, teeLevel: 'none' | 'private' = 'none') => {
      page.rows = []
      const element = createElement(ModelDetails, { model: model(offers), preview: preview('aa', 'bb'), previewLoading: false, pin: { peerId, teeLevel, onChange: (...pin: unknown[]) => { pins.push(pin) } } })
      return renderToStaticMarkup(element).split('data-peer')
    }
    const free = offer('aa', 'example-model', { provider: 'relayer', teeTier: 'none', inputUsdPerMillion: 0, outputUsdPerMillion: 0, free: true })
    const tee = offer('aa', 'example-model', { provider: 'enclave', teeTier: 'private', teeUpstreams: ['tee.example'] })
    show([free, tee, single])
    click('Pin example-model')
    click('Pin example-model · Private (TEE)')
    expect(pins).toEqual([['aa', 'none'], ['aa', 'private']])
    // Pinned at Private, the free offer isn't the one that answers.
    const pressed = (rows: string[]) => [...rows[1]!.matchAll(/aria-pressed="(\w+)"/g)].map((match) => match[1])
    expect(pressed(show([free, tee, single], 'aa', 'private'))).toEqual(['false', 'true'])
    click('Pinned example-model · Private (TEE)')
    expect(pins.at(-1)![0]).toBeNull()
  })

  it('still offers a chat a pin to a seller that is to be checked and only automatic routing leaves out', () => {
    const unchecked = offer('aa', 'example-model', { teeCapable: true } as object)
    const pin = (candidate: object) => {
      const previewed = { ...preview('aa'), policy: { teeLevel: 'sealed' } }
      previewed.candidates = [{ ...previewed.candidates[0]!, eligible: false, rank: null, reasons: ['buyer config: trust 50 below 60'], ...candidate }] as never
      page.rows = []
      const html = renderToStaticMarkup(createElement(ModelDetails, { model: model([unchecked]), preview: previewed as unknown as RoutePreview, previewLoading: false, pin: { peerId: null, teeLevel: 'none' as const, onChange: () => {} } }))
      return /<button[^>]*aria-pressed[^>]*>/.exec(html)![0]
    }
    expect(pin({})).not.toContain('disabled')
    expect(pin({ pinRefused: true })).toContain('disabled')
    expect(pin({ teeTier: 'none' })).toContain('disabled')
  })

  it('lets the Models page pin a seller that is to be checked, at the policy\'s level and without a claim of it', () => {
    const unchecked = offer('aa', 'example-model', { teeCapable: true } as object)
    const below = offer('bb', 'example-model', { teeTier: 'none' })
    const show = (candidate: object = {}) => {
      const previewed = { ...preview('aa', 'bb'), policy: { teeLevel: 'sealed' } }
      previewed.candidates = [{ ...previewed.candidates[0]!, ...candidate }, { ...previewed.candidates[1]!, eligible: false, rank: null, teeTier: 'none' }] as never
      page.rows = []
      const html = renderToStaticMarkup(createElement(ModelDetails, { model: model([unchecked, below]), preview: previewed as unknown as RoutePreview, previewLoading: false }))
      return { head: html.split('data-peer')[0]!, pins: [...html.matchAll(/<button[^>]*aria-pressed[^>]*>/g)].map((match) => match[0]), routes: [...html.matchAll(/<option[^>]*>([^<]*)/g)].map((match) => match[1]), call: /data-call="([^"]*)" data-level="([^"]*)"/.exec(html)?.slice(1) }
    }
    page.route = ''
    const open = show()
    expect(open.pins[0]).not.toContain('disabled')
    expect(open.pins[1]).toContain('Below the level your routing policy asks for: Sealed (TEE)')
    expect(open.routes).toEqual(['Best provider (automatic)', 'Example aa'])
    const refused = show({ eligible: false, pinRefused: true })
    expect(refused.pins[0]).toContain('disabled')
    expect(refused.pins[0]).toContain('Your routing policy refuses requests pinned to this provider')
    expect(refused.routes).toEqual(['Best provider (automatic)'])
    page.route = offerKey(unchecked)
    const pinned = show()
    page.route = ''
    expect(pinned.pins[0]).toContain('aria-pressed="true"')
    expect(pinned.call).toEqual(['aa@example-model', 'sealed'])
    expect(pinned.head).toContain('$1.00')
    expect(pinned.head).not.toContain('(TEE)')
  })

  it('says of a chat pinned to a TEE seller that only the policy can require its level', () => {
    expect(render([single], ['bb'], 'bb')).toContain('not a guarantee: your routing policy does not ask for Sealed (TEE)')
    expect(render([single], ['bb'], 'bb', {}, { requireTee: true })).not.toContain('not a guarantee')
  })

  it('calls a chat\'s pinned seller at the level the chat asks for, also where it is open which of its offers answers', () => {
    const level = (html: string) => html.match(/data-call="([^"]*)" data-level="([^"]*)"/)!.slice(1)
    const free = offer('aa', 'example-model', { teeTier: 'none', inputUsdPerMillion: 0, outputUsdPerMillion: 0, free: true })
    const asked = (teeLevel: 'none' | 'private', policy = {}) => render([free, secret], ['aa'], 'aa', {}, policy, teeLevel)
    expect(level(asked('private'))).toEqual(['aa@example-model', 'private'])
    expect(asked('private')).toContain('keeps the call at Private (TEE) or better')
    expect(level(asked('private', { requireTee: true }))[1]).toBe('private')
    expect(level(asked('none'))[1]).toBe('none')
    // What the chat asks for is no mere option.
    expect(render([single], ['bb'], 'bb', {}, {}, 'sealed')).not.toContain('not a guarantee')
  })

  it('gives every service of a seller its own price, badge and Pin', () => {
    const html = render([sealed, secret], ['aa'])
    for (const part of ['Sealed (TEE)</span>', 'Private (TEE)</span>', 'Direct to api.example.com', 'Direct to tee.example', '$7', 'aria-label="Pin example-model"', 'aria-label="Pin example-model-tee"']) expect(html).toContain(part)
  })
})
