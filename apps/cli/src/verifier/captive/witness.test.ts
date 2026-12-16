import assert from 'node:assert/strict'
import test from 'node:test'
import { getAddress } from 'ethers'
import { captiveShare, scanCaptiveEpoch, scoreCaptiveBuyer, type CaptiveReader } from './witness.js'

test('a buyer is captive when its good outside share is below the bar, as the contract scores it', () => {
  // 100 points, 95 at the agent, 5 elsewhere at established sellers: 5% outside.
  assert.equal(scoreCaptiveBuyer({ total: 100n, atAgent: 95n, badOutside: 0n, minExternalBps: 1_000n }), true)
  assert.equal(scoreCaptiveBuyer({ total: 100n, atAgent: 90n, badOutside: 0n, minExternalBps: 1_000n }), false)
  // Points at sellers that are not established do not count as outside.
  assert.equal(scoreCaptiveBuyer({ total: 100n, atAgent: 50n, badOutside: 45n, minExternalBps: 1_000n }), true)
})

test('the captive share decides the audit', () => {
  const params = { minCaptiveShareBps: 5_000, maxNonCaptivePoints: 1_000n }
  assert.equal(captiveShare({ agentPoints: 100n, witnessedPoints: 60n, matchedPoints: 60n, params }).decision, 'send')
  assert.equal(captiveShare({ agentPoints: 100n, witnessedPoints: 40n, matchedPoints: 40n, params }).decision, 'below-min-share')
})

test('a scan witnesses only captive buyers, ascending, with their unestablished other agents', async () => {
  const b1 = getAddress('0x' + 'b1'.repeat(20))
  const b2 = getAddress('0x' + 'a2'.repeat(20))
  const b3 = getAddress('0x' + 'c3'.repeat(20))
  const points: Record<string, bigint> = {
    [`${b1}:7`]: 90n, [`${b1}:9`]: 10n, [`${b2}:7`]: 50n, [`${b3}:7`]: 10n, [`${b3}:8`]: 90n,
  }
  const totals: Record<string, bigint> = { [b1]: 100n, [b2]: 50n, [b3]: 100n }
  const reader: CaptiveReader = {
    accruals: async () => [
      { buyer: b1, agentId: 7n }, { buyer: b1, agentId: 9n }, { buyer: b2, agentId: 7n }, { buyer: b3, agentId: 7n }, { buyer: b3, agentId: 8n },
    ],
    agentPoints: async (_epoch, agentId) => (agentId === 7n ? 150n : 100n),
    buyerPoints: async (_epoch, buyer) => totals[buyer] ?? 0n,
    buyerAgentPoints: async (_epoch, buyer, agentId) => points[`${buyer}:${agentId}`] ?? 0n,
    // Agent 9 is not an established seller; 8 is.
    isEstablished: async (_epoch, agentId) => agentId !== 9n,
  }
  const params = { minEpochPoints: 10n, minExternalBps: 1_000, minCaptiveShareBps: 5_000, maxNonCaptivePoints: 10_000n }
  const [agent7] = await scanCaptiveEpoch({ reader, epoch: 3n, params, agents: [7n] })
  assert.ok(agent7)
  // b2 (all its points at 7) and b1 (its 10 outside are at an unestablished seller) are captive; b3 is not.
  assert.deepEqual(agent7.buyers, [b2, b1])
  assert.deepEqual(agent7.badAgents, [[], [9n]])
  assert.equal(agent7.witnessedPoints, 140n)
  assert.equal(agent7.decision, 'send')
})

test('a captive buyer needing more than 32 bad agents is split into ordered continuation entries and counted once', async () => {
  const b1 = getAddress('0x' + '11'.repeat(20))
  const b2 = getAddress('0x' + '22'.repeat(20))
  // b1 spent 100 at agent 7 and 10 at each of 50 unestablished agents (100..149). With minExternalBps = 100 (1%),
  // outside = 500 of 600 total -> needs maxGoodOutside < 6 -> requires all 50 bad agents (32 + 18).
  const others = Array.from({ length: 50 }, (_, idx) => BigInt(100 + idx))
  const accruals = [
    { buyer: b1, agentId: 7n },
    ...others.map((agentId) => ({ buyer: b1, agentId })),
    { buyer: b2, agentId: 7n },
  ]
  const reader: CaptiveReader = {
    accruals: async () => accruals,
    agentPoints: async (_epoch, agentId) => (agentId === 7n ? 200n : 10n),
    buyerPoints: async (_epoch, buyer) => (buyer === b1 ? 600n : 100n),
    buyerAgentPoints: async (_epoch, buyer, agentId) => {
      if (agentId === 7n) return 100n
      return buyer === b1 && agentId >= 100n && agentId < 150n ? 10n : 0n
    },
    isEstablished: async () => false,
  }
  const params = { minEpochPoints: 10n, minExternalBps: 100, minCaptiveShareBps: 9_000, maxNonCaptivePoints: 0n }
  const [agent7] = await scanCaptiveEpoch({ reader, epoch: 4n, params, agents: [7n] })
  assert.ok(agent7)
  assert.equal(agent7.decision, 'send')
  assert.deepEqual(agent7.buyers, [b1, b1, b2])
  assert.equal(agent7.badAgents.length, 3)
  assert.deepEqual(agent7.badAgents[0], others.slice(0, 32))
  assert.deepEqual(agent7.badAgents[1], others.slice(32, 50))
  assert.deepEqual(agent7.badAgents[2], [])
  assert.ok(agent7.badAgents[0]!.at(-1)! < agent7.badAgents[1]![0]!)
  // b1's 100 points are counted once across its two continuation entries (100 + 100 = 200).
  assert.equal(agent7.witnessedPoints, 200n)
  assert.equal(agent7.captivePoints, 200n)
  assert.equal(agent7.shareBps, 10_000n)
})

test('when a captive buyer has >32 unestablished agents, keeps only the largest needed in ascending agent order', async () => {
  const b1 = getAddress('0x' + 'aa'.repeat(20))
  // 40 unestablished agents: ids 10..49. Agent 45 has 400 pts, agent 12 has 400 pts, the other 38 have 1 pt each.
  // total = 200 (at agent 7) + 838 (outside) = 1038. Top 2 alone leave 38/1038 = 366 bps < 1000 bps.
  const others = Array.from({ length: 40 }, (_, idx) => BigInt(10 + idx))
  const pointsOf = (agentId: bigint) => (agentId === 12n || agentId === 45n ? 400n : 1n)
  const reader: CaptiveReader = {
    accruals: async () => [{ buyer: b1, agentId: 7n }, ...others.map((agentId) => ({ buyer: b1, agentId }))],
    agentPoints: async () => 200n,
    buyerPoints: async () => 1_038n,
    buyerAgentPoints: async (_epoch, _buyer, agentId) => (agentId === 7n ? 200n : pointsOf(agentId)),
    isEstablished: async () => false,
  }
  const params = { minEpochPoints: 10n, minExternalBps: 1_000, minCaptiveShareBps: 9_000, maxNonCaptivePoints: 0n }
  const [agent7] = await scanCaptiveEpoch({ reader, epoch: 5n, params, agents: [7n] })
  assert.ok(agent7)
  assert.equal(agent7.decision, 'send')
  assert.deepEqual(agent7.buyers, [b1])
  assert.deepEqual(agent7.badAgents, [[12n, 45n]])
})
