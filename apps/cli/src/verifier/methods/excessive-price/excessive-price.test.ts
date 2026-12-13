import assert from 'node:assert/strict'
import test from 'node:test'
import { aboveCap, DEFAULT_EXCESSIVE_PRICE_RATIO, judgeExcessivePrice, ratioBps, signedOfferProblem, type SignedOfferV1 } from './excessive-price.js'
import { judgeCapturedOffers } from './judge-epoch.js'
import { signedOfferFixture } from './signed-offer.test-support.js'

/** A test key, not a real seller's. */
const SELLER_KEY = '11'.repeat(32)
const offer = (pricing: SignedOfferV1['pricing'], receivedAt = 1, tamper?: 'offer-price' | 'signature'): SignedOfferV1 => (
  signedOfferFixture({ privateKeyHex: SELLER_KEY, service: 'Example-Model', pricing, receivedAt, ...(tamper ? { tamper } : {}) })
)
const cap = { model: 'example-model', reference: { inputUsdPerMillion: 2, outputUsdPerMillion: 8 }, source: 'configured' as const }
const usage = (topUsed: boolean) => ({ model: 'example-model', modelVolume: topUsed ? 200n : 50n, totalVolume: 1_000n, shareBps: topUsed ? 2_000n : 500n, topUsed, serviceIds: [], epoch: 4n })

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

test('a model at or below 10% of the volume is not judged', () => {
  const record = judgeExcessivePrice({ epoch: 5n, model: 'example-model', agentId: 7n, offer: offer({ inputUsdPerMillion: 99, outputUsdPerMillion: 99 }), cap, ratio: 1.5, usage: usage(false) })
  assert.equal(record.outcome, 'not-applicable')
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
