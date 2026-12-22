import assert from 'node:assert/strict'
import test from 'node:test'
import type { PeerInfo } from '@antseed/node'
import { advertisedTokenPricing, highestTokenPrices, maxPricingRejection } from './offer-pricing.js'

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

test('the price is the resolved service\'s own, whatever the case of its provider name, never that of an alias', () => {
  const peer = {
    peerId: 'a'.repeat(40), lastSeen: 0, providers: ['OpenAI'],
    providerPricing: { OpenAI: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'glm-5.3': BASE, 'glm-5-3': { inputUsdPerMillion: 900, outputUsdPerMillion: 900 } } } },
  } as unknown as PeerInfo
  assert.deepEqual(advertisedTokenPricing(peer, 'openai', 'glm-5.3'), BASE)
  assert.deepEqual(advertisedTokenPricing(peer, 'openai', 'other'), { inputUsdPerMillion: 1, outputUsdPerMillion: 2 })
  assert.equal(advertisedTokenPricing(peer, 'unknown', 'glm-5.3'), null)
})
