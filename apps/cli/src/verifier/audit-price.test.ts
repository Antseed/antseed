import assert from 'node:assert/strict'
import test from 'node:test'
import type { VerifierCLIConfig } from '../config/types.js'
import {
  auditPriceRejection,
  buyerCapShortfall,
  describeAuditPriceCap,
  resolveAuditPriceCap,
  resolveAuditPriceCaps,
} from './audit-price.js'
import type { VerifierModelCatalog } from './openrouter-catalog.js'

const endpoint = {
  baseUrl: 'https://openrouter.test/api/v1',
  apiKeyEnv: 'OPENROUTER_TEST_KEY',
  sourceId: 'openrouter',
  trust: 'trusted' as const,
}

const catalog: VerifierModelCatalog = new Map([
  ['anthropic/claude-fable-5.2', {
    upstreamModel: 'anthropic/claude-fable-5.2',
    pricing: { inputUsdPerMillion: 10, outputUsdPerMillion: 50 },
    capabilityRank: 80,
  }],
  ['x-ai/grok-4.7', {
    upstreamModel: 'x-ai/grok-4.7',
    pricing: { inputUsdPerMillion: 2, outputUsdPerMillion: 6 },
    capabilityRank: 70,
  }],
])

test('the audit price cap is the OpenRouter catalog price by default', () => {
  const cap = resolveAuditPriceCap({ referenceEndpoint: endpoint }, 'claude-fable-5.2', catalog)
  assert.deepEqual(cap, {
    model: 'claude-fable-5.2',
    reference: { inputUsdPerMillion: 10, outputUsdPerMillion: 50 },
    source: 'catalog',
    ratio: 1,
  })
  assert.equal(describeAuditPriceCap(cap), 'claude-fable-5.2 ≤ $10/$50 per 1M (reference catalog)')
  // Aliases resolve to the built-in model.
  assert.equal(resolveAuditPriceCap({ referenceEndpoint: endpoint }, 'grok-4-7', catalog).model, 'grok-4.7')
})

test('a reference route or upstream price wins over configured pricing and the catalog', () => {
  const config: VerifierCLIConfig = {
    referenceEndpoint: endpoint,
    upstreams: { trusted: { type: 'antseed', peerId: 'a'.repeat(40) } },
    models: { 'claude-fable-5.2': { upstream: { name: 'trusted', pricing: { inputUsdPerMillion: 8, outputUsdPerMillion: 40 } } } },
  }
  const cap = resolveAuditPriceCap(config, 'claude-fable-5.2', catalog)
  assert.equal(cap.source, 'reference-route')
  assert.deepEqual(cap.reference, { inputUsdPerMillion: 8, outputUsdPerMillion: 40 })

  const configured = resolveAuditPriceCap({
    referenceEndpoint: endpoint,
    models: { 'claude-fable-5.2': { pricing: { inputUsdPerMillion: 9, outputUsdPerMillion: 45 } } },
  }, 'claude-fable-5.2', catalog)
  assert.equal(configured.source, 'configured')
  assert.deepEqual(configured.reference, { inputUsdPerMillion: 9, outputUsdPerMillion: 45 })
})

test('what an attested seller may charge for a reference answer is no audit price', async () => {
  const pricing = { inputUsdPerMillion: 9, outputUsdPerMillion: 45 }
  const attested = (ceiling: typeof pricing, own?: typeof pricing): VerifierCLIConfig => ({
    referenceEndpoint: endpoint,
    upstreams: { attested: { type: 'antseed', requireTee: true } },
    models: { 'claude-fable-5.2': { upstream: { name: 'attested', pricing: ceiling }, ...(own ? { pricing: own } : {}) } },
  })
  const capOf = async (config: VerifierCLIConfig) =>
    (await resolveAuditPriceCaps(config, ['claude-fable-5.2'], async () => catalog, async () => null)).caps.get('claude-fable-5.2')!

  // Below the model's price: a seller between the two is audited.
  const low = await capOf(attested({ inputUsdPerMillion: 1, outputUsdPerMillion: 5 }, pricing))
  assert.deepEqual([low.source, low.reference], ['configured', pricing])
  assert.equal(auditPriceRejection({ inputUsdPerMillion: 8, outputUsdPerMillion: 40 }, low), null)

  // Above it: a buyer that allows the model's price is enough, and no seller above that price is audited.
  for (const [own, source, price] of [[pricing, 'configured', pricing], [undefined, 'catalog', { inputUsdPerMillion: 10, outputUsdPerMillion: 50 }]] as const) {
    const high = await capOf(attested({ inputUsdPerMillion: 30, outputUsdPerMillion: 150 }, own))
    assert.deepEqual([high.source, high.reference], [source, price])
    assert.equal(buyerCapShortfall(price, high), null)
    assert.match(auditPriceRejection({ inputUsdPerMillion: 11, outputUsdPerMillion: 50 }, high) ?? '', /not audited/)
  }
})

test('a model without any reference price cannot be audited', () => {
  assert.throws(
    () => resolveAuditPriceCap({ referenceEndpoint: endpoint }, 'kimi-k3', catalog),
    /no reference price for kimi-k3: moonshotai\/kimi-k3 is not priced/,
  )
})

test('auditPriceRatio scales the cap', () => {
  const cap = resolveAuditPriceCap({ referenceEndpoint: endpoint, auditPriceRatio: 1.1 }, 'grok-4.7', catalog)
  assert.equal(cap.ratio, 1.1)
  assert.equal(auditPriceRejection({ inputUsdPerMillion: 2.2, outputUsdPerMillion: 6.6 }, cap), null)
  assert.match(auditPriceRejection({ inputUsdPerMillion: 2.3, outputUsdPerMillion: 6 }, cap) ?? '', /above the grok-4.7 reference \$2\/\$6 × 1.1/)
})

test('GPT-6.2 Sol, GPT-6.2 Astra and Gemini 4 Neon are priced from the catalog; models no longer audited have no cap', async () => {
  const newModels: VerifierModelCatalog = new Map([
    ['openai/gpt-6.2-sol', { upstreamModel: 'openai/gpt-6.2-sol', pricing: { inputUsdPerMillion: 2, outputUsdPerMillion: 10 }, capabilityRank: 80 }],
    ['openai/gpt-6.2-astra', { upstreamModel: 'openai/gpt-6.2-astra', pricing: { inputUsdPerMillion: 8, outputUsdPerMillion: 40 }, capabilityRank: 80 }],
    ['google/gemini-4-neon', { upstreamModel: 'google/gemini-4-neon', pricing: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 }, capabilityRank: 80 }],
  ])
  const { caps, unpriced } = await resolveAuditPriceCaps({ referenceEndpoint: endpoint }, ['gpt-6.2-sol', 'openai/gpt-6.2-astra', 'gemini-4-neon'], async () => newModels)
  assert.deepEqual([...unpriced.keys()], [])
  assert.deepEqual([...caps.values()].map(describeAuditPriceCap), [
    'gpt-6.2-sol ≤ $2/$10 per 1M (reference catalog)',
    'gpt-6.2-astra ≤ $8/$40 per 1M (reference catalog)',
    'gemini-4-neon ≤ $3/$15 per 1M (reference catalog)',
  ])
  for (const retired of ['minimax-m3', 'gemini-3.1-pro-preview', 'gpt-6.1-sol', 'gpt-6-astra']) {
    assert.throws(() => resolveAuditPriceCap({ referenceEndpoint: endpoint }, retired, newModels), /is not an audited model/, retired)
  }
})

test('the run resolves every model, loads the catalog at most once, and reports unpriced models', async () => {
  let loads = 0
  const { caps, unpriced } = await resolveAuditPriceCaps(
    { referenceEndpoint: endpoint },
    ['claude-fable-5.2', 'grok-4.7', 'kimi-k3'],
    async () => { loads += 1; return catalog },
  )
  assert.equal(loads, 1)
  assert.deepEqual([...caps.keys()], ['claude-fable-5.2', 'grok-4.7'])
  assert.deepEqual([...unpriced.keys()], ['kimi-k3'])

  const failed = await resolveAuditPriceCaps({ referenceEndpoint: endpoint }, ['grok-4.7'], async () => {
    throw new Error('OpenRouter model catalog 503: down')
  })
  assert.equal(failed.caps.size, 0)
  assert.match(failed.unpriced.get('grok-4.7') ?? '', /loading the reference catalog failed: OpenRouter model catalog 503/)
})

test('the buyer cap must be at or above the reference price, input, output and cached input', () => {
  const fable = resolveAuditPriceCap({ referenceEndpoint: endpoint }, 'claude-fable-5.2', catalog)
  const grok = resolveAuditPriceCap({ referenceEndpoint: endpoint }, 'grok-4.7', catalog)
  const buyer = { inputUsdPerMillion: 5, outputUsdPerMillion: 30 }
  assert.equal(buyerCapShortfall(buyer, grok), null)
  assert.equal(
    buyerCapShortfall(buyer, fable),
    'claude-fable-5.2: the buyer price cap is below its reference price (input $5 < $10, output $30 < $50, cached input $5 < $10 per 1M)',
  )
  // Equal or higher is enough; the caps don't have to match.
  assert.equal(buyerCapShortfall({ inputUsdPerMillion: 10, outputUsdPerMillion: 50 }, fable), null)
  assert.equal(buyerCapShortfall({ inputUsdPerMillion: 100, outputUsdPerMillion: 500 }, fable), null)
  assert.equal(
    buyerCapShortfall({ inputUsdPerMillion: 12, outputUsdPerMillion: 40 }, fable),
    'claude-fable-5.2: the buyer price cap is below its reference price (output $40 < $50 per 1M)',
  )
  // A cached-input cap below the reference input price refuses sellers the audit allows.
  assert.match(
    buyerCapShortfall({ inputUsdPerMillion: 10, outputUsdPerMillion: 50, cachedInputUsdPerMillion: 1 }, fable) ?? '',
    /\(cached input \$1 < \$10 per 1M\)/,
  )
  // The ratio raises the cap the buyer has to allow.
  const scaled = resolveAuditPriceCap({ referenceEndpoint: endpoint, auditPriceRatio: 1.1 }, 'grok-4.7', catalog)
  assert.match(buyerCapShortfall({ inputUsdPerMillion: 2, outputUsdPerMillion: 6 }, scaled) ?? '', /input \$2 < \$2\.2, output \$6 < \$6\.6/)
})

test('the cap is the highest provider price, unless the reference route or configured price is higher', async () => {
  const highest = async (upstreamModel: string) => upstreamModel === 'anthropic/claude-fable-5.2'
    ? { inputUsdPerMillion: 12, outputUsdPerMillion: 48 }
    : null
  let loads = 0
  const { caps, unpriced } = await resolveAuditPriceCaps(
    {
      referenceEndpoint: endpoint,
      models: { 'grok-4.7': { pricing: { inputUsdPerMillion: 3, outputUsdPerMillion: 9 } } },
    },
    ['claude-fable-5.2', 'grok-4.7'],
    async () => { loads += 1; return catalog },
    highest,
  )
  assert.equal(loads, 0)
  assert.deepEqual(unpriced.size, 0)
  // Input and output each take the highest price.
  assert.deepEqual(caps.get('claude-fable-5.2')?.reference, { inputUsdPerMillion: 12, outputUsdPerMillion: 48 })
  assert.equal(caps.get('claude-fable-5.2')?.source, 'highest-provider')
  assert.equal(describeAuditPriceCap(caps.get('claude-fable-5.2')!), 'claude-fable-5.2 ≤ $12/$48 per 1M (highest OpenRouter provider)')
  // No provider list: the configured price is kept.
  assert.equal(caps.get('grok-4.7')?.source, 'configured')

  const raised = await resolveAuditPriceCaps(
    { referenceEndpoint: endpoint, models: { 'claude-fable-5.2': { pricing: { inputUsdPerMillion: 9, outputUsdPerMillion: 60 } } } },
    ['claude-fable-5.2'],
    async () => catalog,
    highest,
  )
  assert.deepEqual(raised.caps.get('claude-fable-5.2')?.reference, { inputUsdPerMillion: 12, outputUsdPerMillion: 60 })

  // A failed lookup falls back to the catalog.
  const fallback = await resolveAuditPriceCaps({ referenceEndpoint: endpoint }, ['claude-fable-5.2'], async () => catalog, async () => {
    throw new Error('down')
  })
  assert.equal(fallback.caps.get('claude-fable-5.2')?.source, 'catalog')
})
