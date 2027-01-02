import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { NetworkModel, NetworkModelOffer, RoutePreview } from '../api/types'

vi.mock('../app/context', () => ({ useConsole: () => ({ viewer: {} }) }))
vi.mock('../lib/mutations', () => ({ useConsoleMutation: () => ({ mutate: () => {} }) }))
vi.mock('../lib/queries', async (original) => ({ ...await original<object>(), usePeers: () => ({ data: [] }) }))
vi.mock('./PeerActionDialog', () => ({ PeerActionDialog: () => null }))
vi.mock('./ApiCall', () => ({ ApiCall: () => null }))

const page = vi.hoisted(() => ({ pins: [] as Array<() => void> }))
vi.mock('@antseed/ui', async (original) => {
  const ui = await original<typeof import('@antseed/ui')>()
  return { ...ui, Button: (props: Parameters<typeof ui.Button>[0]) => { if (props.children === 'Pin') page.pins.push(props.onClick as unknown as () => void); return createElement(ui.Button, props) } }
})

const { SellerSelection } = await import('./SellerSelection')
const { ModelDetails } = await import('./ModelDetails')

const ranked = (extra: object = {}) => ({ peerId: 'aa', displayName: 'Example aa', rank: 1, eligible: true, reasons: [], trustScore: 90, inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: null, selection: null, ...extra })
const preview = (...candidates: object[]) => ({ model: 'example-model', policy: {}, sources: [], modelAllowed: true, candidates }) as unknown as RoutePreview
const selection = { ordering: 'expected-cost', record: 'model', observations: 20, successRate: 0.99, firstTokenMs: null, tokensPerSecond: null, sharesTraffic: false, trafficShare: null, poolSize: 1, channel: 'free', inFlight: 0, maxConcurrency: null, routeChainPosition: null, expectedCostUsd: 0, failing: false, coolingDown: false }

describe('SellerSelection', () => {
  it('offers no pin for a ranked seller that refuses one, and only taking it off for one pinned before', () => {
    const pinButton = (candidate: object, peerId: string | null) => renderToStaticMarkup(createElement(SellerSelection, { preview: preview(candidate), loading: false, pin: { peerId, onChange: () => {} } }))
      .match(/<button[^>]*aria-pressed[^>]*>/g)!
    expect(pinButton(ranked(), null)).toEqual([expect.not.stringContaining('disabled')])
    expect(pinButton(ranked({ pinRefused: true }), null)).toEqual([expect.stringContaining('disabled')])
    expect(pinButton(ranked({ pinRefused: true }), 'aa')).toEqual([expect.not.stringContaining('disabled')])
  })

  it('pins a seller at the level the preview names for it', () => {
    const pins: unknown[][] = []
    page.pins = []
    renderToStaticMarkup(createElement(SellerSelection, { preview: preview(ranked({ teeTier: 'sealed' })), loading: false, pin: { peerId: null, onChange: (...pin: unknown[]) => { pins.push(pin) } } }))
    page.pins[0]!()
    expect(pins).toEqual([['aa', 'sealed']])
  })

  it('offers none either where the model\'s offers lack that seller', () => {
    const model = { id: 'example-model', type: 'text', capabilities: [], tags: [], aliases: [], offers: [] } as unknown as NetworkModel
    const html = renderToStaticMarkup(createElement(ModelDetails, { model, preview: preview(ranked({ pinRefused: true })), previewLoading: false, pin: { peerId: null, teeLevel: 'none' as const, onChange: () => {} } }))
    expect(html.match(/<button[^>]*aria-pressed[^>]*>/g)).toEqual([expect.stringContaining('disabled')])
  })

  it('marks a seller free only where its row quotes no charge and no price in doubt', () => {
    const offer = (cachedInputUsdPerMillion: number | null) => ({
      peerId: 'aa', displayName: 'Example aa', serviceId: 'example-model', provider: 'openai', protocols: ['openai-chat-completions'], inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion,
      usdPerImage: null, contextLength: null, free: !cachedInputUsdPerMillion, agentId: null, freeTier: null, trustScore: null, verificationLinks: [], modelCheck: null,
    }) as unknown as NetworkModelOffer
    const row = (listed: number | null, previewed: number | null | undefined) => {
      const model = { id: 'example-model', type: 'text', capabilities: [], tags: [], aliases: [], offers: [offer(listed)] } as unknown as NetworkModel
      const candidate = ranked({ inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion: previewed, selection })
      return renderToStaticMarkup(createElement(ModelDetails, { model, preview: preview(candidate), previewLoading: false })).split('Sellers in range')[1]!.split('</ol>')[0]!
    }
    expect(row(null, null)).toContain('Free')
    expect(row(3, 3)).toContain('$3.00')
    expect(row(3, 3)).not.toContain('Free')
    // An older buyer's preview leaves the cached rate out: the listed one stands.
    expect(row(3, undefined)).toContain('$3.00')
    expect(row(3, undefined)).not.toContain('Free')
    expect(row(null, undefined)).toContain('Free')
    expect(row(3, null)).toContain('Price —')
    expect(row(3, null)).not.toContain('Free')
    // Without the offer's own facts the preview's rate decides.
    const bare = (previewed: number | null, rates: object = {}) => renderToStaticMarkup(createElement(SellerSelection, { preview: preview(ranked({ inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion: previewed, selection, ...rates })), loading: false }))
    expect(bare(null)).toContain('Free')
    expect(bare(3)).not.toContain('Free')
    for (const unknown of [null, undefined]) for (const rates of [{ inputUsdPerMillion: unknown, outputUsdPerMillion: unknown }, { inputUsdPerMillion: unknown }, { outputUsdPerMillion: unknown }]) {
      expect(bare(null, rates)).not.toContain('Free')
    }
  })
})
