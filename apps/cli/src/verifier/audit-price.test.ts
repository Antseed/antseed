import assert from 'node:assert/strict'
import test from 'node:test'
import { bytesToHex, identityFromPrivateKeyHex, signData, type PeerInfo } from '@antseed/node'
import { encodeMetadataForSigning, METADATA_VERSION, type PeerMetadata } from '@antseed/node/discovery'
import { getServiceMetadataId } from '@antseed/node/payments'
import type { VerifierCLIConfig } from '../config/types.js'
import {
  auditPriceRejection,
  buyerCapShortfall,
  createCatalogReferenceIndex,
  describeAuditPriceCap,
  resolveAuditPriceCap,
  resolveAuditPriceCaps,
} from './audit-price.js'
import { captureCatalogOffers, DEFAULT_EXCESSIVE_PRICE_RATIO, OfferCapture } from './methods/excessive-price/excessive-price.js'
import { judgeCapturedOffers, sellerUsageShare } from './methods/excessive-price/judge-epoch.js'
import type { VerifierModelCatalog } from './openrouter-catalog.js'
import { settledVolume } from './usage-share.js'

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

test('the reference price comes from OpenRouter by default, with no audit price cap', () => {
  const cap = resolveAuditPriceCap({ referenceEndpoint: endpoint }, 'claude-fable-5.2', catalog)
  assert.deepEqual(cap, {
    model: 'claude-fable-5.2',
    reference: { inputUsdPerMillion: 10, outputUsdPerMillion: 50 },
    source: 'catalog',
    ratio: null,
    upstreamModel: 'anthropic/claude-fable-5.2',
  })
  assert.equal(describeAuditPriceCap(cap), 'claude-fable-5.2 reference $10/$50 per 1M (reference catalog; no audit cap)')
  // Without an explicit auditPriceRatio, no valid price is ever rejected and buyerCapShortfall is null.
  assert.equal(auditPriceRejection({ inputUsdPerMillion: 100, outputUsdPerMillion: 500 }, cap), null)
  assert.equal(buyerCapShortfall({ inputUsdPerMillion: 5, outputUsdPerMillion: 30 }, cap), null)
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

test('GPT-6.2 Sol, GPT-6.3 Astra and Gemini 4 Neon are priced from the catalog; models no longer audited have no cap', async () => {
  const newModels: VerifierModelCatalog = new Map([
    ['openai/gpt-6.2-sol', { upstreamModel: 'openai/gpt-6.2-sol', pricing: { inputUsdPerMillion: 2, outputUsdPerMillion: 10 }, capabilityRank: 80 }],
    ['openai/gpt-6.3-astra', { upstreamModel: 'openai/gpt-6.3-astra', pricing: { inputUsdPerMillion: 8, outputUsdPerMillion: 40 }, capabilityRank: 80 }],
    ['google/gemini-4-neon', { upstreamModel: 'google/gemini-4-neon', pricing: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 }, capabilityRank: 80 }],
  ])
  const { caps, unpriced } = await resolveAuditPriceCaps({ referenceEndpoint: endpoint }, ['gpt-6.2-sol', 'openai/gpt-6.3-astra', 'gemini-4-neon'], async () => newModels)
  assert.deepEqual([...unpriced.keys()], [])
  assert.deepEqual([...caps.values()].map(describeAuditPriceCap), [
    'gpt-6.2-sol reference $2/$10 per 1M (reference catalog; no audit cap)',
    'gpt-6.3-astra reference $8/$40 per 1M (reference catalog; no audit cap)',
    'gemini-4-neon reference $3/$15 per 1M (reference catalog; no audit cap)',
  ])
  for (const retired of ['minimax-m3', 'gemini-3.1-pro-preview', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6.2-astra']) {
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

test('the buyer cap must be at or above the audit cap when auditPriceRatio is explicitly set', () => {
  const fable = resolveAuditPriceCap({ referenceEndpoint: endpoint, auditPriceRatio: 1 }, 'claude-fable-5.2', catalog)
  const grok = resolveAuditPriceCap({ referenceEndpoint: endpoint, auditPriceRatio: 1 }, 'grok-4.7', catalog)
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
  assert.equal(describeAuditPriceCap(caps.get('claude-fable-5.2')!), 'claude-fable-5.2 reference $12/$48 per 1M (highest OpenRouter provider; no audit cap)')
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

test('createCatalogReferenceIndex resolves non-audited OpenRouter models and rejects variants, free models, and ambiguous slugs', () => {
  const richCatalog: VerifierModelCatalog = new Map([
    ['openai/gpt-5.4-pro', { upstreamModel: 'openai/gpt-5.4-pro', pricing: { inputUsdPerMillion: 30, outputUsdPerMillion: 180 }, capabilityRank: 90 }],
    ['openai/gpt-5.4-pro:batch', { upstreamModel: 'openai/gpt-5.4-pro:batch', pricing: { inputUsdPerMillion: 15, outputUsdPerMillion: 90 }, capabilityRank: 90 }],
    ['openai/gpt-6.2-astra', { upstreamModel: 'openai/gpt-6.2-astra', pricing: { inputUsdPerMillion: 8, outputUsdPerMillion: 40 }, capabilityRank: 95 }],
    ['~openai/gpt-astra-latest', { upstreamModel: '~openai/gpt-astra-latest', pricing: { inputUsdPerMillion: 8, outputUsdPerMillion: 40 }, capabilityRank: 95 }],
    ['anthropic/claude-opus-5.5', { upstreamModel: 'anthropic/claude-opus-5.5', pricing: { inputUsdPerMillion: 4, outputUsdPerMillion: 20 }, capabilityRank: 95 }],
    ['vendor-a/shared-slug', { upstreamModel: 'vendor-a/shared-slug', pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, capabilityRank: null }],
    ['vendor-b/shared-slug', { upstreamModel: 'vendor-b/shared-slug', pricing: { inputUsdPerMillion: 5, outputUsdPerMillion: 10 }, capabilityRank: null }],
    ['vendor-a/free-only', { upstreamModel: 'vendor-a/free-only', pricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }, capabilityRank: null }],
  ])
  const knownCaps = new Map([
    ['claude-opus-5.5', {
      model: 'claude-opus-5.5',
      reference: { inputUsdPerMillion: 4.5, outputUsdPerMillion: 22 },
      source: 'highest-provider' as const,
      ratio: null,
      upstreamModel: 'anthropic/claude-opus-5.5',
    }],
  ])
  const resolve = createCatalogReferenceIndex({ config: { referenceEndpoint: endpoint }, catalog: richCatalog, knownCaps })

  // Non-audited models resolve by bare slug, full vendor id, or digit-hyphen spelling.
  assert.deepEqual(resolve('gpt-5.4-pro'), {
    model: 'gpt-5.4-pro', reference: { inputUsdPerMillion: 30, outputUsdPerMillion: 180 }, source: 'catalog', upstreamModel: 'openai/gpt-5.4-pro',
  })
  assert.deepEqual(resolve('openai/gpt-5.4-pro'), {
    model: 'gpt-5.4-pro', reference: { inputUsdPerMillion: 30, outputUsdPerMillion: 180 }, source: 'catalog', upstreamModel: 'openai/gpt-5.4-pro',
  })
  assert.deepEqual(resolve('gpt-5-4-pro'), {
    model: 'gpt-5.4-pro', reference: { inputUsdPerMillion: 30, outputUsdPerMillion: 180 }, source: 'catalog', upstreamModel: 'openai/gpt-5.4-pro',
  })
  assert.deepEqual(resolve('gpt-6.2-astra'), {
    model: 'gpt-6.2-astra', reference: { inputUsdPerMillion: 8, outputUsdPerMillion: 40 }, source: 'catalog', upstreamModel: 'openai/gpt-6.2-astra',
  })
  // Known AUDITED_MODELS caps (including highest-provider) take precedence over bare catalog lookup.
  assert.deepEqual(resolve('claude-opus-5-5'), {
    model: 'claude-opus-5.5', reference: { inputUsdPerMillion: 4.5, outputUsdPerMillion: 22 }, source: 'highest-provider', upstreamModel: 'anthropic/claude-opus-5.5',
  })
  // Variant tags, meta-aliases, free models, unknown services, and ambiguous bare slugs return null.
  assert.equal(resolve('openai/gpt-5.4-pro:batch'), null)
  assert.equal(resolve('~openai/gpt-astra-latest'), null)
  assert.equal(resolve('free-only'), null)
  assert.equal(resolve('shared-slug'), null)
  // Full vendor id resolves even when the bare slug is ambiguous across vendors, keeping distinct vendor-qualified keys.
  assert.deepEqual(resolve('vendor-a/shared-slug'), {
    model: 'vendor-a/shared-slug', reference: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, source: 'catalog', upstreamModel: 'vendor-a/shared-slug',
  })
  assert.deepEqual(resolve('vendor-b/shared-slug'), {
    model: 'vendor-b/shared-slug', reference: { inputUsdPerMillion: 5, outputUsdPerMillion: 10 }, source: 'catalog', upstreamModel: 'vendor-b/shared-slug',
  })
  assert.equal(resolve('bytedance/seedance-2.5/text-to-video'), null)
})

test('shared-slug vendor-qualified catalog models keep separate usage buckets for one seller', () => {
  const sharedCatalog: VerifierModelCatalog = new Map([
    ['vendor-a/shared-slug', { upstreamModel: 'vendor-a/shared-slug', pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, capabilityRank: null }],
    ['vendor-b/shared-slug', { upstreamModel: 'vendor-b/shared-slug', pricing: { inputUsdPerMillion: 5, outputUsdPerMillion: 10 }, capabilityRank: null }],
  ])
  const resolve = createCatalogReferenceIndex({ catalog: sharedCatalog })
  const identity = identityFromPrivateKeyHex('11'.repeat(32))
  const unsignedMetadata: PeerMetadata = {
    peerId: identity.peerId,
    version: METADATA_VERSION,
    providers: [{
      provider: 'mixed',
      services: ['vendor-a/shared-slug', 'vendor-b/shared-slug'],
      defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
      servicePricing: {
        // Fairly priced high-volume model.
        'vendor-a/shared-slug': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
        // Overpriced low-volume model sharing the same bare slug.
        'vendor-b/shared-slug': { inputUsdPerMillion: 50, outputUsdPerMillion: 100 },
      },
      maxConcurrency: 4,
      currentLoad: 0,
    }],
    region: 'us-east',
    timestamp: 1_700_000_000_000,
    signature: '',
  }
  const signedMetadata: PeerMetadata = {
    ...unsignedMetadata,
    signature: bytesToHex(signData(identity.wallet, encodeMetadataForSigning(unsignedMetadata))),
  }
  const peer: PeerInfo = {
    peerId: identity.peerId,
    onChainAgentId: 42,
    providers: ['mixed'],
    metadata: signedMetadata,
    reputationScore: 100,
    lastSeen: 1_700_000_000_000,
  } as PeerInfo

  const capture = new OfferCapture()
  assert.equal(captureCatalogOffers(capture, [peer], resolve, 1_700_000_000_000), 2)
  const capturedOffers = [...(capture as unknown as { offers: Map<string, Parameters<typeof judgeCapturedOffers>[0]['offers'][number]> }).offers.values()]
  assert.deepEqual(capturedOffers.map((entry) => entry.model).sort(), ['vendor-a/shared-slug', 'vendor-b/shared-slug'])

  const USDC = 1_000_000n
  const volume = settledVolume(new Map([
    [identity.wallet.address, new Map([
      [getServiceMetadataId('vendor-a/shared-slug').toLowerCase(), 800n * USDC],
      [getServiceMetadataId('vendor-b/shared-slug').toLowerCase(), 100n * USDC],
      [getServiceMetadataId('other-model').toLowerCase(), 100n * USDC],
    ])],
  ]))
  const models = new Map<string, string[]>([
    ['vendor-a/shared-slug', ['vendor-a/shared-slug']],
    ['vendor-b/shared-slug', ['vendor-b/shared-slug']],
  ])
  const sellerByAgent = new Map([['42', identity.wallet.address]])
  const records = judgeCapturedOffers({
    epoch: 5n,
    ratio: DEFAULT_EXCESSIVE_PRICE_RATIO,
    usage: sellerUsageShare({ epoch: 4n, volume }, models, sellerByAgent),
    offers: capturedOffers,
  })
  assert.equal(records.length, 2)
  const byModel = new Map(records.map((record) => [record.model, record]))
  // vendor-a/shared-slug: $800 / $1,000 = 80% (>20%, >=$500), fairly priced -> pass.
  assert.equal(byModel.get('vendor-a/shared-slug')?.outcome, 'pass')
  assert.equal(byModel.get('vendor-a/shared-slug')?.usage.modelVolume, (800n * USDC).toString())
  assert.equal(byModel.get('vendor-a/shared-slug')?.usage.shareBps, '8000')
  // vendor-b/shared-slug: $100 / $1,000 = 10% (<=20%, <$500), stays separate and never inherits vendor-a's volume -> not-applicable.
  assert.equal(byModel.get('vendor-b/shared-slug')?.outcome, 'not-applicable')
  assert.equal(byModel.get('vendor-b/shared-slug')?.usage.modelVolume, (100n * USDC).toString())
  assert.equal(byModel.get('vendor-b/shared-slug')?.usage.shareBps, '1000')
})
