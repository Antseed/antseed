import assert from 'node:assert/strict'
import test from 'node:test'
import type { PeerInfo, SerializedHttpRequest } from '@antseed/node'
import { buyerMaxPricingRejection, offerMaxPriceRejection, resolveBuyerMaxPrice, type BuyerMaxPricingCaps } from './max-pricing.js'

const CAP = { inputUsdPerMillion: 5, outputUsdPerMillion: 20 }

function chat(model: string, provider?: string): SerializedHttpRequest {
  return {
    requestId: 'r1',
    method: 'POST',
    path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json', ...(provider ? { 'x-antseed-provider': provider } : {}) },
    body: Buffer.from(JSON.stringify({ model, messages: [] })),
  }
}

function peerWith(services: Record<string, unknown>): PeerInfo {
  return {
    peerId: 'a'.repeat(40),
    lastSeen: 0,
    providers: ['openai'],
    providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services } },
  } as unknown as PeerInfo
}

test('an offer within the caps at every level passes', () => {
  assert.equal(offerMaxPriceRejection({ inputUsdPerMillion: 3, outputUsdPerMillion: 15 }, CAP), null)
  assert.equal(offerMaxPriceRejection({
    inputUsdPerMillion: 3,
    outputUsdPerMillion: 15,
    cachedInputUsdPerMillion: 0.3,
    cacheWriteUsdPerMillion: 6.25,
    contextTiers: [{ aboveInputTokens: 200_000, inputUsdPerMillion: 5, outputUsdPerMillion: 20, cacheWriteUsdPerMillion: 10 }],
  }, CAP), null)
})

test('a context tier above a cap is refused, even with a base level within it', () => {
  assert.equal(
    offerMaxPriceRejection({
      inputUsdPerMillion: 3,
      outputUsdPerMillion: 15,
      contextTiers: [{ aboveInputTokens: 10_000_000, inputUsdPerMillion: 900, outputUsdPerMillion: 15 }],
    }, CAP),
    'input price $900 over buyer cap $5',
  )
  assert.equal(
    offerMaxPriceRejection({
      inputUsdPerMillion: 3,
      outputUsdPerMillion: 15,
      contextTiers: [{ aboveInputTokens: 200_000, inputUsdPerMillion: 4, outputUsdPerMillion: 25 }],
    }, CAP),
    'output price $25 over buyer cap $20',
  )
})

test('a cache-write price is capped at twice the input cap', () => {
  assert.equal(offerMaxPriceRejection({ inputUsdPerMillion: 3, outputUsdPerMillion: 15, cacheWriteUsdPerMillion: 10 }, CAP), null)
  assert.equal(
    offerMaxPriceRejection({ inputUsdPerMillion: 3, outputUsdPerMillion: 15, cacheWriteUsdPerMillion: 12.5 }, CAP),
    'cache write price $12.5 over buyer cap $10 (2× input cap)',
  )
  // In a tier too.
  assert.equal(
    offerMaxPriceRejection({
      inputUsdPerMillion: 3,
      outputUsdPerMillion: 15,
      contextTiers: [{ aboveInputTokens: 200_000, inputUsdPerMillion: 5, outputUsdPerMillion: 20, cacheWriteUsdPerMillion: 11 }],
    }, CAP),
    'cache write price $11 over buyer cap $10 (2× input cap)',
  )
})

test('an advertised cached price is capped by the cached cap, else the input cap', () => {
  assert.equal(
    offerMaxPriceRejection({ inputUsdPerMillion: 3, outputUsdPerMillion: 15, cachedInputUsdPerMillion: 1 }, { ...CAP, cachedInputUsdPerMillion: 0.5 }),
    'cached input price $1 over buyer cap $0.5',
  )
  assert.equal(offerMaxPriceRejection({ inputUsdPerMillion: 3, outputUsdPerMillion: 15, cachedInputUsdPerMillion: 1 }, CAP), null)
})

test('an offer whose prices cannot be bounded is refused', () => {
  assert.equal(offerMaxPriceRejection({ inputUsdPerMillion: Number.NaN, outputUsdPerMillion: 1 }, CAP), 'no valid price advertised')
  assert.equal(
    offerMaxPriceRejection({
      inputUsdPerMillion: 1,
      outputUsdPerMillion: 1,
      contextTiers: [{ aboveInputTokens: 10, inputUsdPerMillion: Number.POSITIVE_INFINITY, outputUsdPerMillion: 1 }],
    }, CAP),
    'no valid price advertised',
  )
})

test('the cap resolves per service, then provider, then the defaults, as the local router does', () => {
  const caps: BuyerMaxPricingCaps = {
    defaults: CAP,
    providers: {
      openai: { defaults: { inputUsdPerMillion: 2, outputUsdPerMillion: 2 }, services: { special: { inputUsdPerMillion: 50, outputUsdPerMillion: 50 } } },
    },
  }
  assert.deepEqual(resolveBuyerMaxPrice(caps, 'openai', 'special'), { inputUsdPerMillion: 50, outputUsdPerMillion: 50 })
  assert.deepEqual(resolveBuyerMaxPrice(caps, 'openai', 'other'), { inputUsdPerMillion: 2, outputUsdPerMillion: 2 })
  assert.deepEqual(resolveBuyerMaxPrice(caps, 'anthropic', 'special'), CAP)
  // An unusable override falls through.
  assert.deepEqual(resolveBuyerMaxPrice({ defaults: CAP, providers: { openai: { services: { x: { inputUsdPerMillion: -1, outputUsdPerMillion: 1 } } } } }, 'openai', 'x'), CAP)
})

test('a request is judged by the offer of the service and provider it goes to', () => {
  const tiered = {
    inputUsdPerMillion: 3,
    outputUsdPerMillion: 15,
    contextTiers: [{ aboveInputTokens: 10_000_000, inputUsdPerMillion: 900, outputUsdPerMillion: 900 }],
  }
  const peer = peerWith({ tiered, flat: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 } })
  assert.equal(buyerMaxPricingRejection({ defaults: CAP }, chat('tiered', 'openai'), peer), 'input price $900 over buyer cap $5')
  assert.equal(buyerMaxPricingRejection({ defaults: CAP }, chat('flat', 'openai'), peer), null)
  // A service without its own prices: the provider defaults.
  assert.equal(buyerMaxPricingRejection({ defaults: CAP }, chat('unlisted'), peer), null)
  // No offered price at all: nothing for the caps to refuse.
  assert.equal(buyerMaxPricingRejection({ defaults: CAP }, chat('tiered'), { peerId: 'b'.repeat(40), lastSeen: 0, providers: ['openai'] } as unknown as PeerInfo), null)
})

test('a provider announced with uppercase letters is judged by its own prices, not the flat peer defaults', () => {
  const peer = {
    peerId: 'c'.repeat(40),
    lastSeen: 0,
    providers: ['OpenAI'],
    defaultInputUsdPerMillion: 1,
    defaultOutputUsdPerMillion: 2,
    providerPricing: {
      OpenAI: {
        defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
        services: {
          tiered: {
            inputUsdPerMillion: 3,
            outputUsdPerMillion: 15,
            contextTiers: [{ aboveInputTokens: 200_000, inputUsdPerMillion: 900, outputUsdPerMillion: 15 }],
          },
          writes: { inputUsdPerMillion: 3, outputUsdPerMillion: 15, cacheWriteUsdPerMillion: 12.5 },
          flat: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 },
        },
      },
    },
  } as unknown as PeerInfo
  // Automatic (provider from the peer, lowercased) and named in either case.
  for (const provider of [undefined, 'openai', 'OpenAI']) {
    assert.equal(buyerMaxPricingRejection({ defaults: CAP }, chat('tiered', provider), peer), 'input price $900 over buyer cap $5')
    assert.equal(buyerMaxPricingRejection({ defaults: CAP }, chat('writes', provider), peer), 'cache write price $12.5 over buyer cap $10 (2× input cap)')
    assert.equal(buyerMaxPricingRejection({ defaults: CAP }, chat('flat', provider), peer), null)
  }
  // A service named in another case is the same service to routing.
  assert.equal(buyerMaxPricingRejection({ defaults: CAP }, chat('TIERED'), peer), 'input price $900 over buyer cap $5')
  // Provider defaults above the cap count too.
  const expensiveDefaults = {
    ...peer,
    providerPricing: { OpenAI: { defaults: { inputUsdPerMillion: 9, outputUsdPerMillion: 2 } } },
  } as unknown as PeerInfo
  assert.equal(buyerMaxPricingRejection({ defaults: CAP }, chat('unlisted'), expensiveDefaults), 'input price $9 over buyer cap $5')
})

test('every pricing entry naming the provider in any case is judged', () => {
  const peer = {
    peerId: 'd'.repeat(40),
    lastSeen: 0,
    providers: ['openai'],
    providerPricing: {
      openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { m: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } },
      ' OpenAI ': { services: { m: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cacheWriteUsdPerMillion: 50 } } },
    },
  } as unknown as PeerInfo
  assert.equal(buyerMaxPricingRejection({ defaults: CAP }, chat('m'), peer), 'cache write price $50 over buyer cap $10 (2× input cap)')
})

test('provider and service caps match case-insensitively', () => {
  const caps: BuyerMaxPricingCaps = {
    defaults: CAP,
    providers: {
      OpenAI: { defaults: { inputUsdPerMillion: 2, outputUsdPerMillion: 2 }, services: { Special: { inputUsdPerMillion: 50, outputUsdPerMillion: 50 } } },
    },
  }
  assert.deepEqual(resolveBuyerMaxPrice(caps, 'openai', 'special'), { inputUsdPerMillion: 50, outputUsdPerMillion: 50 })
  assert.deepEqual(resolveBuyerMaxPrice(caps, 'openai', 'other'), { inputUsdPerMillion: 2, outputUsdPerMillion: 2 })
  // The proxy judges a lowercased provider against the uppercase cap.
  const peer = peerWith({ m: { inputUsdPerMillion: 3, outputUsdPerMillion: 3 } })
  assert.equal(buyerMaxPricingRejection(caps, chat('m'), peer), 'input price $3 over buyer cap $2')
})
