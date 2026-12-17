import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { Wallet, getAddress } from 'ethers'
import { bytesToHex, identityFromPrivateKeyHex, signData, type PeerInfo } from '@antseed/node'
import { encodeMetadataForSigning, METADATA_VERSION, type PeerMetadata } from '@antseed/node/discovery'
import { getServiceMetadataId } from '@antseed/node/payments'
import { createCatalogReferenceIndex } from '../../audit-price.js'
import { VerifierConfigSchema } from '../../config-schema.js'
import type { VerifierModelCatalog } from '../../openrouter-catalog.js'
import { settledVolume } from '../../usage-share.js'
import {
  aboveCap, captureCatalogOffers, capturedOffersPath, DEFAULT_EXCESSIVE_PRICE_MIN_MODEL_VOLUME_USDC, DEFAULT_EXCESSIVE_PRICE_RATIO,
  judgeExcessivePrice, OfferCapture, ratioBps, readCapturedOffers, signedOfferProblem, type CapturedOfferV1, type SignedOfferV1,
} from './excessive-price.js'
import { judgeCapturedOffers, sellerUsageShare } from './judge-epoch.js'
import { signedOfferFixture } from './signed-offer.test-support.js'

/** A test key, not a real seller's. */
const SELLER_KEY = '11'.repeat(32)
const SELLER_B_KEY = '22'.repeat(32)
const offer = (pricing: SignedOfferV1['pricing'], receivedAt = 1, tamper?: 'offer-price' | 'signature', key = SELLER_KEY): SignedOfferV1 => (
  signedOfferFixture({ privateKeyHex: key, service: 'Example-Model', pricing, receivedAt, ...(tamper ? { tamper } : {}) })
)
const USDC = 1_000_000n
const cap = { model: 'example-model', reference: { inputUsdPerMillion: 2, outputUsdPerMillion: 8 }, source: 'configured' as const }
const usage = (topUsed: boolean, modelVolume = topUsed ? 600n * USDC : 200n * USDC, totalVolume = 2_000n * USDC) => ({
  model: 'example-model',
  seller: new Wallet(`0x${SELLER_KEY}`).address,
  modelVolume,
  totalVolume,
  shareBps: totalVolume === 0n ? 0n : (modelVolume * 10_000n) / totalVolume,
  topUsed,
  serviceIds: [],
  epoch: 4n,
})

test('the default line is 20% above the reference', () => {
  assert.equal(DEFAULT_EXCESSIVE_PRICE_RATIO, 1.2)
  assert.equal(ratioBps(DEFAULT_EXCESSIVE_PRICE_RATIO), 12_000)
  assert.equal(aboveCap(2.4, 2, 12_000), false, 'exactly 20% above is not above')
  assert.equal(aboveCap(2.400001, 2, 12_000), true)
})

test('the cap is compared in integer micro-dollars and bps', () => {
  assert.equal(ratioBps(1.5), 15_000)
  assert.equal(aboveCap(3, 2, 15_000), false)
  assert.equal(aboveCap(3.000001, 2, 15_000), true)
  assert.throws(() => ratioBps(0.9))
})

test("a top-used model's seller above the cap flags, with its evidence", () => {
  const record = judgeExcessivePrice({ epoch: 5n, model: 'example-model', agentId: 7n, offer: offer({ inputUsdPerMillion: 2, outputUsdPerMillion: 20 }), cap, ratio: 1.5, usage: usage(true) })
  assert.equal(record.outcome, 'flag')
  assert.match(record.reason, /output \$20 > \$8 × 1.5/)
  assert.equal(record.usage.epoch, '4')
  assert.equal(record.ratioBps, 15_000)
  assert.equal(signedOfferProblem(record.offer), null)
})

test('an offer its signed metadata does not back is inconclusive, never a flag', () => {
  const judge = (tamper: 'offer-price' | 'signature') => judgeExcessivePrice({
    epoch: 5n, model: 'example-model', agentId: 7n, offer: offer({ inputUsdPerMillion: 2, outputUsdPerMillion: 20 }, 1, tamper), cap, ratio: 1.5, usage: usage(true),
  })
  const repriced = judge('offer-price')
  assert.equal(repriced.outcome, 'inconclusive')
  assert.match(repriced.reason, /prices Example-Model otherwise than the offer/)
  const forged = judge('signature')
  assert.equal(forged.outcome, 'inconclusive')
  assert.match(forged.reason, /signature is not the peer's/)
  const unsigned = judgeExcessivePrice({
    epoch: 5n, model: 'example-model', agentId: 7n, cap, ratio: 1.5, usage: usage(true),
    offer: { ...offer({ inputUsdPerMillion: 2, outputUsdPerMillion: 20 }), signedMetadata: '0x00' },
  })
  assert.equal(unsigned.outcome, 'inconclusive')
  assert.match(unsigned.reason, /does not decode/)
  // Another peer's genuine metadata does not back this peer's offer.
  const other = signedOfferFixture({ privateKeyHex: '22'.repeat(32), service: 'Example-Model', pricing: { inputUsdPerMillion: 2, outputUsdPerMillion: 20 } })
  assert.match(signedOfferProblem({ ...offer({ inputUsdPerMillion: 2, outputUsdPerMillion: 20 }), signedMetadata: other.signedMetadata }) ?? '', /another peer's/)
})

test('cached input is held to the input reference', () => {
  const record = judgeExcessivePrice({ epoch: 5n, model: 'example-model', agentId: 7n, offer: offer({ inputUsdPerMillion: 2, outputUsdPerMillion: 8, cachedInputUsdPerMillion: 3.5 }), cap, ratio: 1.5, usage: usage(true) })
  assert.equal(record.outcome, 'flag')
})

test('a model at or below 20% of the seller\'s volume is not judged', () => {
  const record = judgeExcessivePrice({ epoch: 5n, model: 'example-model', agentId: 7n, offer: offer({ inputUsdPerMillion: 99, outputUsdPerMillion: 99 }), cap, ratio: 1.5, usage: usage(false, 500n * USDC, 2_500n * USDC) })
  assert.equal(record.outcome, 'not-applicable')
  assert.match(record.reason, /not more than 20%/)
})

test('a model below the $500 USDC minimum settled volume is not flagged even at 100% of the seller\'s volume', () => {
  assert.equal(DEFAULT_EXCESSIVE_PRICE_MIN_MODEL_VOLUME_USDC, 500_000_000n)
  const overpriced = offer({ inputUsdPerMillion: 99, outputUsdPerMillion: 99 })

  const below = judgeExcessivePrice({
    epoch: 5n, model: 'example-model', agentId: 7n, offer: overpriced, cap, ratio: 1.2,
    usage: usage(true, 499_999_999n, 499_999_999n),
  })
  assert.equal(below.outcome, 'not-applicable')
  assert.equal(below.minModelVolume, '500000000')
  assert.match(below.reason, /settled \$499\.999999 .* below the \$500 minimum/)

  const tiny = judgeExcessivePrice({
    epoch: 5n, model: 'example-model', agentId: 7n, offer: overpriced, cap, ratio: 1.2,
    usage: usage(true, 1_500_000n, 3_000_000n),
  })
  assert.equal(tiny.outcome, 'not-applicable')
  assert.match(tiny.reason, /settled \$1\.50 .* below the \$500 minimum/)

  const exact = judgeExcessivePrice({
    epoch: 5n, model: 'example-model', agentId: 7n, offer: overpriced, cap, ratio: 1.2,
    usage: usage(true, 500n * USDC, 2_000n * USDC),
  })
  assert.equal(exact.outcome, 'flag')
  assert.equal(exact.minModelVolume, '500000000')
  assert.match(exact.reason, /\$500 settled/)

  const disabledFloor = judgeExcessivePrice({
    epoch: 5n, model: 'example-model', agentId: 7n, offer: overpriced, cap, ratio: 1.2,
    minModelVolumeUsdc: 0n,
    usage: usage(true, 100_000n, 100_000n),
  })
  assert.equal(disabledFloor.outcome, 'flag')
  assert.equal(disabledFloor.minModelVolume, '0')

  assert.throws(() => judgeExcessivePrice({
    epoch: 5n, model: 'example-model', agentId: 7n, offer: overpriced, cap, ratio: 1.2,
    minModelVolumeUsdc: -1n,
    usage: usage(true),
  }))
})

test("each agent's latest offer counts once; sellers without an agent are left out", () => {
  const records = judgeCapturedOffers({
    epoch: 5n,
    ratio: 1.5,
    usage: new Map([['example-model', usage(true)]]),
    offers: [
      { model: 'example-model', agentId: '7', offer: offer({ inputUsdPerMillion: 2, outputUsdPerMillion: 20 }, 1), cap },
      { model: 'example-model', agentId: '7', offer: offer({ inputUsdPerMillion: 2, outputUsdPerMillion: 8 }, 2), cap },
      { model: 'example-model', agentId: null, offer: offer({ inputUsdPerMillion: 2, outputUsdPerMillion: 99 }, 3), cap },
    ],
  })
  assert.equal(records.length, 1)
  assert.equal(records[0]!.outcome, 'pass')
})

test('per-seller judging flags only sellers whose own volume on the model exceeds 20% and meets the $500 minimum (including proxy seller contracts)', () => {
  const sellerA = new Wallet(`0x${SELLER_KEY}`).address
  const sellerB = new Wallet(`0x${SELLER_B_KEY}`).address
  const smallSeller = getAddress('0x' + 'bb'.repeat(20))
  const proxyContract = getAddress('0x' + 'cc'.repeat(20))
  const modelId = getServiceMetadataId('Example-Model').toLowerCase()
  const otherId = getServiceMetadataId('other-model').toLowerCase()
  const volume = settledVolume(new Map([
    // Seller A: $600 / $2,000 = 30% (> 20%, >= $500) -> flag.
    [sellerA, new Map([[modelId, 600n * USDC], [otherId, 1_400n * USDC]])],
    // Seller B: $500 / $2,500 = 20% (<= 20%, >= $500) -> not-applicable even though overpriced.
    [sellerB, new Map([[modelId, 500n * USDC], [otherId, 2_000n * USDC]])],
    // Proxy seller contract: $500 / $500 = 100% (> 20%, >= $500) -> flag via sellerByAgent mapping.
    [proxyContract, new Map([[modelId, 500n * USDC]])],
    // Small seller: $100 / $100 = 100% (> 20%, < $500) -> not-applicable due to minimum floor.
    [smallSeller, new Map([[modelId, 100n * USDC]])],
  ]))
  const models = new Map([['example-model', ['example-model', 'Example-Model']]])
  const sellerByAgent = new Map([['7', sellerA], ['8', sellerB], ['9', proxyContract], ['10', smallSeller]])
  const records = judgeCapturedOffers({
    epoch: 5n,
    ratio: 1.2,
    usage: sellerUsageShare({ epoch: 4n, volume }, models, sellerByAgent),
    offers: [
      { model: 'example-model', agentId: '7', offer: offer({ inputUsdPerMillion: 5, outputUsdPerMillion: 20 }, 1, undefined, SELLER_KEY), cap },
      { model: 'example-model', agentId: '8', offer: offer({ inputUsdPerMillion: 5, outputUsdPerMillion: 20 }, 1, undefined, SELLER_B_KEY), cap },
      { model: 'example-model', agentId: '9', offer: offer({ inputUsdPerMillion: 5, outputUsdPerMillion: 20 }, 1, undefined, SELLER_KEY), cap },
      { model: 'example-model', agentId: '10', offer: offer({ inputUsdPerMillion: 5, outputUsdPerMillion: 20 }, 1, undefined, SELLER_KEY), cap },
      // Unknown agent (not in sellerByAgent) is skipped.
      { model: 'example-model', agentId: '999', offer: offer({ inputUsdPerMillion: 5, outputUsdPerMillion: 20 }, 1, undefined, SELLER_KEY), cap },
    ],
  })
  assert.deepEqual(
    records.map((r) => [r.agentId, r.outcome, r.usage.seller]),
    [
      ['7', 'flag', sellerA],
      ['8', 'not-applicable', sellerB],
      ['9', 'flag', proxyContract],
      ['10', 'not-applicable', smallSeller],
    ],
  )
})

test('captureCatalogOffers captures non-audited OpenRouter models from signed peer metadata and flags >20% overpriced sellers', () => {
  const identity = identityFromPrivateKeyHex(SELLER_KEY)
  const unsignedMetadata: PeerMetadata = {
    peerId: identity.peerId,
    version: METADATA_VERSION,
    providers: [{
      provider: 'openai',
      services: ['gpt-5.4-pro', 'unknown-video-model'],
      defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
      servicePricing: {
        'gpt-5.4-pro': { inputUsdPerMillion: 45, outputUsdPerMillion: 250 },
        'unknown-video-model': { inputUsdPerMillion: 99, outputUsdPerMillion: 99 },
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
    providers: ['openai'],
    metadata: signedMetadata,
    reputationScore: 100,
    lastSeen: 1_700_000_000_000,
  } as PeerInfo

  const catalog: VerifierModelCatalog = new Map([
    ['openai/gpt-5.4-pro', { upstreamModel: 'openai/gpt-5.4-pro', pricing: { inputUsdPerMillion: 30, outputUsdPerMillion: 180 }, capabilityRank: 90 }],
  ])
  const resolve = createCatalogReferenceIndex({ catalog })
  const capture = new OfferCapture()
  const capturedCount = captureCatalogOffers(capture, [peer], resolve, 1_700_000_000_000)
  assert.equal(capturedCount, 1, 'only OpenRouter-catalog models are captured; unknown media models are ignored')

  // Round-trip through OfferCapture internals via judging against per-seller settled volume >20% and >= $500.
  const proId = getServiceMetadataId('gpt-5.4-pro').toLowerCase()
  const otherId = getServiceMetadataId('other-service').toLowerCase()
  const volume = settledVolume(new Map([
    [identity.wallet.address, new Map([[proId, 600n * USDC], [otherId, 900n * USDC]])],
  ]))
  const capturedOffers = [...(capture as unknown as { offers: Map<string, Parameters<typeof judgeCapturedOffers>[0]['offers'][number]> }).offers.values()]
  assert.equal(capturedOffers.length, 1)
  assert.equal(capturedOffers[0]!.model, 'gpt-5.4-pro')
  assert.equal(capturedOffers[0]!.cap.upstreamModel, 'openai/gpt-5.4-pro')
  assert.equal(signedOfferProblem(capturedOffers[0]!.offer), null)

  const models = new Map([['gpt-5.4-pro', ['gpt-5.4-pro', 'openai/gpt-5.4-pro']]])
  const sellerByAgent = new Map([['42', identity.wallet.address]])
  const records = judgeCapturedOffers({
    epoch: 5n,
    ratio: DEFAULT_EXCESSIVE_PRICE_RATIO,
    usage: sellerUsageShare({ epoch: 4n, volume }, models, sellerByAgent),
    offers: capturedOffers,
  })
  assert.equal(records.length, 1)
  assert.equal(records[0]!.outcome, 'flag')
  assert.equal(records[0]!.model, 'gpt-5.4-pro')
  assert.match(records[0]!.reason, /input \$45 > \$30 × 1.2/)
})

test('a corrupt captured-offers file is skipped with a warning, and the other runs still count', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'captured-offers-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const captured: CapturedOfferV1 = { model: 'example-model', agentId: '7', offer: offer({ inputUsdPerMillion: 2, outputUsdPerMillion: 8 }), cap }
  const valid = JSON.stringify({ version: 1, kind: 'antseed-verifier-captured-offers', runId: 'valid', epoch: '5', offers: [captured] })
  await mkdir(dirname(capturedOffersPath(dir, 'valid')), { recursive: true })
  await writeFile(capturedOffersPath(dir, 'truncated'), valid.slice(0, valid.length / 2))
  await writeFile(capturedOffersPath(dir, 'null'), 'null')
  await writeFile(capturedOffersPath(dir, 'valid'), valid)

  const warnings: string[] = []
  assert.deepEqual(await readCapturedOffers(dir, ['truncated', 'null', 'missing', 'valid'], (message) => warnings.push(message)), [captured])
  assert.equal(warnings.length, 2, 'a run without a file is not worth a warning')
  assert.match(warnings[0]!, /run truncated/)
  assert.match(warnings[1]!, /run null/)
})

test('VerifierConfigSchema validates excessivePriceMinVolumeUsd', () => {
  assert.equal(VerifierConfigSchema.parse({}).excessivePriceMinVolumeUsd, undefined)
  assert.equal(VerifierConfigSchema.parse({ excessivePriceMinVolumeUsd: 0 }).excessivePriceMinVolumeUsd, 0)
  assert.equal(VerifierConfigSchema.parse({ excessivePriceMinVolumeUsd: 500 }).excessivePriceMinVolumeUsd, 500)
  assert.throws(() => VerifierConfigSchema.parse({ excessivePriceMinVolumeUsd: -1 }))
  assert.throws(() => VerifierConfigSchema.parse({ excessivePriceMinVolumeUsd: Number.POSITIVE_INFINITY }))
})
