import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { SellerMarketOffer } from '../api/types'

const page = vi.hoisted(() => ({ offer: {} as object, services: [] as object[], opened: false }))
// The page opens on its only model, as after a click on it.
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>()
  return { ...react, useState: (initial: unknown) => (initial === null && !page.opened ? (page.opened = true, ['openai/example-model', () => {}]) : react.useState(initial)) }
})
vi.mock('@tanstack/react-query', async (original) => ({ ...await original<object>(), useQueryClient: () => ({}) }))
vi.mock('../components/SellerPage', () => ({ SellerPage: ({ children }: { children: () => ReactNode }) => children(), NetworkLine: () => null, RefreshFailed: () => null }))
vi.mock('../lib/queries', async (original) => ({
  ...await original<object>(),
  usePeers: () => ({ data: [{ peerId: 'aa', teeTier: 'private', teeUpstreams: [], services: page.services }] }),
  useSellerMarket: () => ({ data: { network: { peers: 1, refreshedAt: 1, source: null }, found: true, notOffered: [], services: [{
    provider: 'openai', service: 'example-model', mine: { inputUsdPerMillion: 1, outputUsdPerMillion: 1, cachedInputUsdPerMillion: null, blendedUsdPerMillion: 1, unitPrice: null }, unit: null,
    competitors: 1, unique: false, cheapest: null, median: null, rank: 1, of: 2, deltaPct: null, offers: [page.offer],
  }] } }),
}))
const { default: SellerMarket } = await import('./SellerMarket')

const service = (provider: string, teeTier: string | undefined, id = 'example-model') => ({ provider, service: id, ...(teeTier ? { teeTier, teeUpstreams: [] } : {}) })
/** The market row of a seller's offer at `provider`, with the seller's offers as the network has them. */
function row(provider: string, ...services: object[]): string {
  page.opened = false
  page.services = services
  page.offer = { peerId: 'AA', provider, service: 'example-model', name: 'Example seller', mine: false, inputUsdPerMillion: 1, outputUsdPerMillion: 1, cachedInputUsdPerMillion: null, blendedUsdPerMillion: 1, unitPrice: null, trustScore: 50, tee: true, load: null } satisfies SellerMarketOffer
  const html = renderToStaticMarkup(createElement(SellerMarket))
  const text = html.match(/<tr[^>]*>(?:(?!<\/tr>).)*Example seller.*?<\/tr>/s)?.[0]
  expect(text).toBeDefined()
  return text!
}

describe('SellerMarket', () => {
  it('shows the TEE level of the offer it prices, not of the seller\'s dearer one for the same model', () => {
    const offers = [service('relay', 'none'), service('enclave', 'private')]
    expect(row('relay', ...offers)).not.toContain('(TEE)')
    expect(row('enclave', ...offers)).toContain('Private (TEE)')
  })

  it('shows none for an offer the network no longer has', () => {
    expect(row('relay', service('enclave', 'private'))).not.toContain('(TEE)')
    expect(row('relay', service('relay', 'private', 'other-model'))).not.toContain('(TEE)')
  })
})
