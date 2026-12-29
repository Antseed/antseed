import assert from 'node:assert/strict'
import test from 'node:test'
import { estimateRequestPromptTokens } from '@antseed/node'
import { highestTokenPrices, maxPricingRejection, requestPricer } from './offer-pricing.js'
import { takesToolResultImages, transformRequest } from './service-api-adapter.js'

const CAP = { inputUsdPerMillion: 5, outputUsdPerMillion: 20, cachedInputUsdPerMillion: 1 }
const BASE = { inputUsdPerMillion: 3, outputUsdPerMillion: 15 }
const tier = (prices: Record<string, number>) => ({ aboveInputTokens: 200_000, inputUsdPerMillion: 4, outputUsdPerMillion: 18, ...prices })

test('a cap judges the dearest price an offer can bill, in every context tier', () => {
  assert.equal(maxPricingRejection({ ...BASE, cachedInputUsdPerMillion: 0.3, cacheWriteUsdPerMillion: 10, contextTiers: [tier({ cachedInputUsdPerMillion: 0.6, cacheWriteUsdPerMillion: 10 })] }, CAP), null)
  assert.equal(maxPricingRejection({ ...BASE, contextTiers: [tier({ inputUsdPerMillion: 6 })] }, CAP), 'input price $6 over buyer cap $5')
  assert.equal(maxPricingRejection({ ...BASE, contextTiers: [tier({ outputUsdPerMillion: 25 })] }, CAP), 'output price $25 over buyer cap $20')
  assert.equal(maxPricingRejection({ ...BASE, cachedInputUsdPerMillion: 0.3, contextTiers: [tier({ cachedInputUsdPerMillion: 0.6, cacheWriteUsdPerMillion: 11 })] }, CAP), 'cache-write price $11 over buyer cap $10')
})

test('a level that names no cached price is judged by its input price, but not in an offer with flat prices', () => {
  assert.equal(maxPricingRejection({ ...BASE, cachedInputUsdPerMillion: 0.3, contextTiers: [tier({ cachedInputUsdPerMillion: 0.6 })] }, CAP), null)
  assert.equal(maxPricingRejection({ ...BASE, cachedInputUsdPerMillion: 0.3, contextTiers: [tier({})] }, CAP), 'cached input price $4 over buyer cap $1')
  assert.equal(maxPricingRejection({ ...BASE, contextTiers: [tier({})] }, CAP), 'cached input price $4 over buyer cap $1')
  assert.equal(maxPricingRejection({ ...BASE, cacheWriteUsdPerMillion: 4 }, CAP), 'cached input price $3 over buyer cap $1')
  assert.equal(maxPricingRejection({ ...BASE, contextTiers: [tier({})] }, { ...CAP, cachedInputUsdPerMillion: undefined }), null)
  assert.equal(highestTokenPrices(BASE).cachedInputUsdPerMillion, undefined)
})

test('an image counts as an image when a request\'s tier is picked, and each body is estimated once', () => {
  const offer = { ...BASE, contextTiers: [tier({ aboveInputTokens: 1_000 }), tier({ aboveInputTokens: 50_000, inputUsdPerMillion: 9 })] }
  for (const url of ['https://example.com/seed.png', `data:image/png;base64,${'A'.repeat(400_000)}`]) {
    const body = new TextEncoder().encode(JSON.stringify({ model: 'a', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url } }] }] }))
    let reads = 0
    const pricesOf = requestPricer({ requestId: 'r', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, get body() { reads += 1; return body } })
    assert.equal(pricesOf({ ...offer, contextTiers: undefined }, null).billed.inputUsdPerMillion, 3)
    assert.equal(reads, 0)
    assert.equal(pricesOf(offer, 'openai-chat-completions').billed.inputUsdPerMillion, 4)
    const once = reads
    assert.equal(pricesOf({ ...offer }, 'openai-chat-completions').billed.inputUsdPerMillion, 4)
    assert.equal(reads, once)
  }
})

test('a tier goes by the body a seller is sent, whichever API it is translated from and to', () => {
  const text = 'Tell me about seeds. '.repeat(3_000)
  const apis = {
    'anthropic-messages': ['/v1/messages', { max_tokens: 100, system: 'Be short.', messages: [{ role: 'user', content: [{ type: 'text', text }] }] }],
    'openai-chat-completions': ['/v1/chat/completions', { messages: [{ role: 'system', content: 'Be short.' }, { role: 'user', content: text }] }],
    'openai-responses': ['/v1/responses', { instructions: 'Be short.', input: [{ role: 'user', content: [{ type: 'input_text', text }] }] }],
  } as const
  const names = Object.keys(apis) as Array<keyof typeof apis>
  for (const [from, to] of names.flatMap((from) => names.filter((to) => to !== from).map((to) => [from, to] as const))) {
    const [path, body] = apis[from]
    const request = { requestId: 'r', method: 'POST', path, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ model: 'a', ...body })) }
    const { body: sent } = transformRequest(request, { from, to, streamRequested: false, chatCacheControl: from === 'anthropic-messages', toolResultImages: takesToolResultImages(undefined) })!.request
    const inputTokens = estimateRequestPromptTokens(sent)
    assert.notEqual(inputTokens, estimateRequestPromptTokens(request.body))
    const priceAbove = (aboveInputTokens: number) => requestPricer(request)({ ...BASE, contextTiers: [tier({ aboveInputTokens })] }, to).billed.inputUsdPerMillion
    assert.deepEqual([priceAbove(inputTokens), priceAbove(inputTokens - 1)], [3, 4], `${from} to ${to}`)
  }
})
