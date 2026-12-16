import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { getAddress, type AbstractSigner } from 'ethers'
import { captiveChainReader, CAPTIVE_LOG_WINDOW_BLOCKS, runCaptiveAudits } from './captive.js'
import { CAPTIVE_MAX_BAD_AGENTS, CAPTIVE_MAX_CHUNK_BUYERS, type UsageAccountingClient, type VerificationV2Suite } from '@antseed/node/payments'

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

describe('runCaptiveAudits continuation batching', () => {
  it('stages and batches by witness entry count across chunk boundaries when continuations exceed MAX_CHUNK_BUYERS', async () => {
    const auditor = getAddress('0x' + 'aa'.repeat(20))
    const buyerAddr = (n: number) => getAddress(`0x${n.toString(16).padStart(40, '0')}`)
    // 40 distinct buyers: buyer 1 has 0 bad agents (1 entry), buyers 2..36 each need 50 bad agents (2 entries each),
    // buyers 37..40 have 0 bad agents (1 entry each) -> 75 entries total, and buyer 33 straddles the chunk 1/2 boundary (index 63 & 64).
    const buyers = Array.from({ length: 40 }, (_, i) => buyerAddr(i + 1))
    const others = Array.from({ length: 50 }, (_, i) => BigInt(100 + i))
    const heavy = new Set(buyers.slice(1, 36))
    const accruals = buyers.flatMap((buyer) => [
      { buyer, agentId: 7n },
      ...(heavy.has(buyer) ? others.map((agentId) => ({ buyer, agentId })) : []),
    ])
    const chunks: Array<{ buyers: readonly string[]; badAgents: readonly (readonly bigint[])[] }> = []
    let directAuditCalled = false
    let finalized = false
    const usage = {
      queryUsagePointsAccrued: async () => accruals,
      agentEpochUsage: async () => ({ points: 4_000n, weightedPoints: 4_000n }),
      buyerEpochUsage: async (_epoch: number, buyer: string) => ({ points: heavy.has(buyer) ? 600n : 100n, weightedPoints: 0n }),
      buyerAgentEpochUsage: async (_epoch: bigint, buyer: string, agentId: bigint) => ({
        points: agentId === 7n ? 100n : (heavy.has(buyer) && agentId >= 100n && agentId < 150n ? 10n : 0n),
        weightedPoints: 0n,
      }),
    } as unknown as UsageAccountingClient
    const suite = {
      provider: { getBlockNumber: async () => 500 },
      registry: {
        currentEpoch: async () => 10n,
        claimableAt: async () => true,
        epochStartTime: async (epoch: bigint) => epoch * 1_000n,
        graceSeconds: async () => 300,
      },
      boundaries: {
        epochStartBlock: async (epoch: bigint) => (epoch === 9n ? 100n : 200n),
      },
      auditorRegistry: {
        rosterAt: async () => [auditor],
        canActAt: async () => true,
      },
      captive: {
        params: async () => ({
          windowEpochs: 4, validityEpochs: 8, severeValidityEpochs: 51,
          tier1Hits: 1, tier2Hits: 2, tier3Hits: 3,
          minExternalBps: 100, minCaptiveShareBps: 9_000,
          tier1CapBps: 5_000, tier2CapBps: 2_500, tier3CapBps: 0,
          minEpochPoints: 100n, maxNonCaptivePoints: 0n,
        }),
        paramsVersion: async () => 1,
        isEstablishedSeller: async () => false,
        recordAt: async () => ({ captiveHit: false, tier: 0, sellerCapBps: 0, captiveShareBps: 0, paramsVersion: 0, auditedEpoch: 0n, validUntilEpoch: 0n }),
        clearedVersion: async () => 0,
        simulateAudit: async () => { directAuditCalled = true },
        audit: async () => { directAuditCalled = true; return { hash: '0x0', blockNumber: 1, logs: [] } },
        simulate: async () => [],
        stageAudit: async () => ({ hash: '0xstage', blockNumber: 1, logs: [], subId: '0x' + '11'.repeat(32) }),
        simulateWitnessChunk: async () => {},
        addWitnessChunk: async (_signer: AbstractSigner, _subId: string, b: readonly string[], bad: readonly (readonly bigint[])[]) => {
          chunks.push({ buyers: b, badAgents: bad })
          return { hash: `0xchunk${chunks.length}`, blockNumber: 2, logs: [] }
        },
        simulateFinalize: async () => ({ record: { captiveHit: true, tier: 1 }, recorded: true }),
        finalizeAudit: async () => { finalized = true; return { hash: '0xfin', blockNumber: 3, logs: [] } },
      },
    } as unknown as VerificationV2Suite
    const signer = { getAddress: async () => auditor } as unknown as AbstractSigner

    const outcome = await runCaptiveAudits({ suite, usage, signer, epoch: 9n, now: 10_100, agents: [7n], force: true })
    assert.equal(directAuditCalled, false, 'more than 64 entries must use staged chunks')
    assert.equal(finalized, true)
    assert.equal(outcome.agents.length, 1)
    assert.equal(outcome.agents[0]!.status, 'sent')
    assert.equal(outcome.agents[0]!.transactions.length, 4, 'stage + 2 chunks + finalize')
    assert.deepEqual(chunks.map((c) => c.buyers.length), [CAPTIVE_MAX_CHUNK_BUYERS, 11])
    for (const chunk of chunks) {
      for (const slice of chunk.badAgents) assert.ok(slice.length <= CAPTIVE_MAX_BAD_AGENTS)
    }
    // Buyer 33 straddles chunk 1's last entry (32 bad agents) and chunk 2's first entry (18 strictly higher bad agents).
    assert.equal(chunks[0]!.buyers.at(-1), buyers[32])
    assert.equal(chunks[1]!.buyers[0], buyers[32])
    assert.equal(chunks[0]!.badAgents.at(-1)!.length, 32)
    assert.equal(chunks[1]!.badAgents[0]!.length, 18)
    assert.ok(chunks[0]!.badAgents.at(-1)!.at(-1)! < chunks[1]!.badAgents[0]![0]!)
    assert.match(outcome.agents[0]!.reason, /40 buyers \(75 witness entries\)/)
  })
})
