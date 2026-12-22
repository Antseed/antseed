import assert from 'node:assert/strict'
import test from 'node:test'
import type { PeerInfo, SerializedHttpRequest } from '@antseed/node'
import { billedTokenPricing, highestTokenPrices, maxPricingRejection, requestPricer } from './offer-pricing.js'

const CAP = { inputUsdPerMillion: 5, outputUsdPerMillion: 20, cachedInputUsdPerMillion: 1 }
const BASE = { inputUsdPerMillion: 3, outputUsdPerMillion: 15 }
const tier = (prices: Record<string, number>) => ({ aboveInputTokens: 200_000, inputUsdPerMillion: 4, outputUsdPerMillion: 18, ...prices })

test('a cap judges the dearest price an offer can bill, in every context tier', () => {
  assert.equal(maxPricingRejection({ ...BASE, cacheWriteUsdPerMillion: 10, contextTiers: [tier({ cacheWriteUsdPerMillion: 10 })] }, CAP), null)
  assert.equal(maxPricingRejection({ ...BASE, contextTiers: [tier({ inputUsdPerMillion: 6 })] }, CAP), 'input price $6 over buyer cap $5')
  assert.equal(maxPricingRejection({ ...BASE, contextTiers: [tier({ outputUsdPerMillion: 25 })] }, CAP), 'output price $25 over buyer cap $20')
  assert.equal(maxPricingRejection({ ...BASE, contextTiers: [tier({ cacheWriteUsdPerMillion: 11 })] }, CAP), 'cache-write price $11 over buyer cap $10')
})

test('a tier that names no cached price is judged by its input price, once the offer advertises a cached one', () => {
  assert.equal(maxPricingRejection({ ...BASE, cachedInputUsdPerMillion: 0.3, contextTiers: [tier({ cachedInputUsdPerMillion: 0.6 })] }, CAP), null)
  assert.equal(maxPricingRejection({ ...BASE, cachedInputUsdPerMillion: 0.3, contextTiers: [tier({})] }, CAP), 'cached input price $4 over buyer cap $1')
  // As for flat prices: an offer without any cached price has none to judge.
  assert.equal(highestTokenPrices({ ...BASE, contextTiers: [tier({})] }).cachedInputUsdPerMillion, undefined)
})

test('the price is the one the buyer would be billed at: of its own choice of provider and exact service', () => {
  const dear = { inputUsdPerMillion: 900, outputUsdPerMillion: 900 }
  const defaults = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }
  const peer = {
    peerId: 'a'.repeat(40), lastSeen: 0, providers: ['OpenAI', 'openai'],
    providerPricing: { OpenAI: { defaults, services: { 'glm-5.3': dear, 'glm-5-3': BASE } }, openai: { defaults, services: { 'glm-5.3': BASE } } },
  } as unknown as PeerInfo
  const price = (model: string, provider?: string, from = peer) => billedTokenPricing(from, {
    requestId: 'r', method: 'POST', path: '/v1/chat/completions', body: new TextEncoder().encode(JSON.stringify({ model })),
    headers: { 'content-type': 'application/json', ...(provider ? { 'x-antseed-provider': provider } : {}) },
  } as SerializedHttpRequest)
  assert.deepEqual(price('glm-5.3', 'openai'), dear)
  assert.deepEqual(price('glm-5.3'), dear)
  assert.deepEqual(price('other'), defaults)
  // A provider named for a service it doesn't offer hides nothing.
  assert.deepEqual(price('glm-5.3', 'b', { ...peer, providers: ['OpenAI', 'b'] }), dear)
  assert.equal(price('glm-5.3', undefined, { peerId: peer.peerId, lastSeen: 0, providers: [] } as unknown as PeerInfo), undefined)
})

test('an image counts as an image when a request\'s tier is picked, and each routed body is estimated once', () => {
  const offer = { serviceId: 'a', ...BASE, contextTiers: [tier({ aboveInputTokens: 1_000 }), tier({ aboveInputTokens: 50_000, inputUsdPerMillion: 9 })] }
  for (const url of ['https://example.com/seed.png', `data:image/png;base64,${'A'.repeat(400_000)}`]) {
    const read: string[] = []
    const pricesOf = requestPricer((serviceId) => {
      read.push(serviceId)
      return new TextEncoder().encode(JSON.stringify({ model: serviceId, messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url } }] }] }))
    })
    assert.equal(pricesOf(offer).inputUsdPerMillion, 4)
    assert.equal(pricesOf({ ...offer, contextTiers: undefined, serviceId: 'flat' }).inputUsdPerMillion, 3)
    pricesOf(offer)
    pricesOf({ ...offer, serviceId: 'b' })
    assert.deepEqual(read, ['a', 'b'])
  }
})
