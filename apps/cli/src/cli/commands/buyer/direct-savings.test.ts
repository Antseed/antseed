import assert from 'node:assert/strict'
import test from 'node:test'
import { getServiceMetadataId } from '@antseed/node'
import { usageOutsideGateway } from './activity.js'

const oldModel = 'old-model'
const directModel = 'direct-model'
const oldHash = getServiceMetadataId(oldModel).toLowerCase()
const directHash = getServiceMetadataId(directModel).toLowerCase()
const gateway = { model: oldModel, amountUsdc: 1_000_000, inputTokens: 100, cachedInputTokens: 20, outputTokens: 30, requests: 2 }
const shared = { serviceIdHash: oldHash, amountUsdc: '1000000', inputTokens: '100', cachedInputTokens: '20', outputTokens: '30', requestCount: 2 }
const direct = { serviceIdHash: directHash, amountUsdc: '11000000', inputTokens: '120', cachedInputTokens: '10', outputTokens: '40', requestCount: 3 }

test('an old gateway-only model does not displace a different directly used model', () => {
  // Only the direct model is still advertised. The gateway keeps pricing the old one.
  const names = new Map([[directHash, directModel]])
  assert.deepEqual(usageOutsideGateway([direct], [gateway], names), [direct])
  assert.deepEqual(usageOutsideGateway([shared, direct], [gateway], names), [direct])
  assert.equal(names.get(directHash), directModel)
})

test('a model used both directly and through the gateway keeps only the direct remainder', () => {
  const names = new Map<string, string>()
  const buyer = { ...shared, serviceIdHash: oldHash.toUpperCase(), amountUsdc: '1500000', inputTokens: '140', cachedInputTokens: '27', outputTokens: '45', requestCount: 3 }
  assert.deepEqual(usageOutsideGateway([buyer], [gateway], names), [{
    serviceIdHash: buyer.serviceIdHash, amountUsdc: '500000', inputTokens: '40', cachedInputTokens: '7', outputTokens: '15', requestCount: 1,
  }])
  assert.equal(names.get(oldHash), oldModel, 'the stored name resolves the direct remainder without discovery')
  assert.equal(buyer.amountUsdc, '1500000', 'the lifetime totals are unchanged')
})

test('extra free requests retain their tokens even when the gateway counted all spend', () => {
  const buyer = { ...shared, inputTokens: '130', requestCount: 3 }
  assert.deepEqual(usageOutsideGateway([buyer], [gateway], new Map()), [{
    serviceIdHash: oldHash, amountUsdc: '0', inputTokens: '30', cachedInputTokens: '0', outputTokens: '0', requestCount: 1,
  }])
})

test('gateway usage ahead of the buyer never produces a negative remainder', () => {
  const buyer = { ...shared, amountUsdc: '500000', inputTokens: '80', cachedInputTokens: '10', outputTokens: '15', requestCount: 1 }
  assert.deepEqual(usageOutsideGateway([buyer], [gateway], new Map()), [])
})
