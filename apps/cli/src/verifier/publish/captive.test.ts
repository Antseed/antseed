import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { captiveChainReader, CAPTIVE_LOG_WINDOW_BLOCKS } from './captive.js'
import type { UsageAccountingClient, VerificationV2Suite } from '@antseed/node/payments'

describe('captiveChainReader', () => {
  it('delegates the full epoch block span to queryUsagePointsAccrued with chunkBlocks so adaptive narrowing persists across the epoch', async () => {
    const calls: Array<{ from: number; to: number; epoch?: number | bigint; chunkBlocks?: number }> = []
    const usage = {
      async queryUsagePointsAccrued(
        fromBlock: number,
        toBlock: number,
        filter: { epoch?: number | bigint; seller?: string } = {},
        options: { chunkBlocks?: number } = {},
      ) {
        calls.push({ from: fromBlock, to: toBlock, epoch: filter.epoch, chunkBlocks: options.chunkBlocks })
        return [{
          epoch: 34n,
          buyer: '0x0000000000000000000000000000000000000001',
          seller: '0x0000000000000000000000000000000000000002',
          agentId: 7n,
          rawPoints: 100n,
          buyerPoints: 100n,
          sellerPoints: 100n,
          poolPower: 0n,
          poolWeight: 0n,
          weightedBuyerPoints: 0n,
          weightedSellerPoints: 0n,
          blockNumber: 120_500,
          transactionHash: '0x01',
        }]
      },
    } as unknown as UsageAccountingClient
    const suite = {
      provider: { getBlockNumber: async () => 150_000 },
      captive: { isEstablishedSeller: async () => false },
    } as unknown as VerificationV2Suite

    const reader = captiveChainReader({ suite, usage, fromBlock: 100_000, toBlock: 125_000 })
    const first = await reader.accruals(34n)
    const second = await reader.accruals(34n)
    assert.equal(first.length, 1)
    assert.equal(second, first)
    assert.deepEqual(calls, [{ from: 100_000, to: 125_000, epoch: 34n, chunkBlocks: CAPTIVE_LOG_WINDOW_BLOCKS }])
  })

  it('returns empty without calling queryUsagePointsAccrued when fromBlock is after toBlock', async () => {
    let called = false
    const usage = {
      async queryUsagePointsAccrued() {
        called = true
        return []
      },
    } as unknown as UsageAccountingClient
    const suite = {
      provider: { getBlockNumber: async () => 500 },
      captive: { isEstablishedSeller: async () => false },
    } as unknown as VerificationV2Suite

    const reader = captiveChainReader({ suite, usage, fromBlock: 600, toBlock: 500 })
    assert.deepEqual(await reader.accruals(34n), [])
    assert.equal(called, false)
  })
})
