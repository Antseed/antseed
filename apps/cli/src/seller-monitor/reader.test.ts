import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MeteringStorage } from '@antseed/node/metering'
import { writeSellerFixture } from './fixture.js'
import { readSellerEventViews, readSellerStatus, resolveSellerDataDir, runningSellerTeeMode, SELLER_STALE_MS, SellerUsageReader } from './reader.js'

const DAY = 86_400_000
const tempDir = () => mkdtempSync(join(tmpdir(), 'seller-monitor-'))

test('no seller: unavailable, and the gateway does not resolve a data dir', async () => {
  const dir = tempDir()
  assert.deepEqual(await readSellerStatus(dir, '1.0.0'), { available: false })
  assert.deepEqual(await readSellerStatus(null, '1.0.0'), { available: false })
  assert.equal(resolveSellerDataDir(dir, {}), null)
})

test('status reads daemon state: running while fresh, withdrawn models first, gas and alerts', async () => {
  const dir = tempDir()
  const now = 1_800_000_000_000
  writeSellerFixture(dir, {
    state: {
      peerId: '0xabc', provider: 'openai', startedAt: now - 3_600_000, updatedAt: now - 2_000, activeChannels: 3, capacityUsedPercent: 12, notices: [],
      modelHealth: [
        { provider: 'openai', service: 'kimi-k3', advertised: true, consecutiveFailures: 0, lastProbeAt: now, lastStatusCode: null, lastDetail: null },
        { provider: 'openai', service: 'glm-5.3', advertised: false, consecutiveFailures: 4, lastProbeAt: now, lastStatusCode: 402, lastDetail: 'HTTP 402' },
      ],
      gas: { address: '0xabc', depleted: false, balanceEth: 0.03, minBalanceEth: 0.00005, lastCheckedAt: now },
      alerts: { channels: ['telegram'], lastSentAt: null, lastError: null },
    },
  })
  assert.equal(resolveSellerDataDir('/nowhere', { ANTSEED_SELLER_DATA_DIR: dir }), dir)
  const status = await readSellerStatus(dir, '1.0.0', now)
  assert.ok(status.available)
  assert.equal(status.running, true)
  assert.deepEqual(status.models.map((model) => model.service), ['glm-5.3', 'kimi-k3'])
  assert.equal(status.models[0]!.lastStatusCode, 402)
  assert.equal(status.gas?.balanceEth, 0.03)
  assert.deepEqual(status.alerts?.channels, ['telegram'])
  const stale = await readSellerStatus(dir, '1.0.0', now + 60_000)
  assert.ok(stale.available && !stale.running)
})

test('a stopped seller with only its event journal is still available, not running', async () => {
  const dir = tempDir()
  writeSellerFixture(dir, { events: [{ at: 1, kind: 'stopped', severity: 'info', title: 'Seller stopped' }, { at: 2, kind: 'started', severity: 'info', title: 'Seller started' }] })
  const status = await readSellerStatus(dir, '1.0.0')
  assert.ok(status.available && !status.running && status.models.length === 0 && status.gas === null)
  assert.deepEqual((await readSellerEventViews(dir, 10)).map((event) => event.at), [2, 1])
})

test('usage is per UTC day, caches finished days and re-reads today after the TTL', async () => {
  const dir = tempDir()
  const today = 20_000 * DAY
  writeSellerFixture(dir, {
    state: { updatedAt: today },
    requests: [
      { at: today - 2 * DAY + 10, sessionId: 's1', tokens: 100, costCents: 5 },
      { at: today - 2 * DAY + 20, sessionId: 's1', tokens: 50, costCents: 5 },
      { at: today + 1_000, sessionId: 's2', tokens: 10, costCents: 1 },
    ],
  })
  const reader = new SellerUsageReader(60_000)
  const usage = await reader.usage(dir, 3, today + 5_000)
  assert.deepEqual(usage.days.map((day) => [day.day, day.requests, day.tokens, day.sessions, day.revenueUsd]), [
    [today - 2 * DAY, 2, 150, 1, 0.1],
    [today - DAY, 0, 0, 0, 0],
    [today, 1, 10, 1, 0.01],
  ])
  assert.equal(usage.channels.total, 0)

  writeSellerFixture(dir, { requests: [{ at: today + 2_000, sessionId: 's3', tokens: 10, costCents: 1 }, { at: today - 2 * DAY + 30, sessionId: 's1', tokens: 1, costCents: 0 }] })
  assert.equal((await reader.usage(dir, 3, today + 10_000)).days[2]!.requests, 1, 'today is cached inside the TTL')
  const later = await reader.usage(dir, 3, today + 70_000)
  assert.equal(later.days[2]!.requests, 2, 'today is re-read after the TTL')
  assert.equal(later.days[0]!.requests, 2, 'a finished day is never re-read')
})

test('a day last read before midnight is read once more, then kept', async () => {
  const dir = tempDir()
  const today = 20_000 * DAY
  writeSellerFixture(dir, { state: { updatedAt: today }, requests: [{ at: today + 1_000, sessionId: 's1', tokens: 10, costCents: 1 }] })
  const reader = new SellerUsageReader(60_000)
  assert.equal((await reader.usage(dir, 1, today + 5_000)).days[0]!.requests, 1)
  writeSellerFixture(dir, { requests: [{ at: today + 3_600_000, sessionId: 's2', tokens: 10, costCents: 1 }] })
  const next = await reader.usage(dir, 2, today + DAY + 5_000)
  assert.equal(next.days[0]!.requests, 2, 'the completed day gets its final totals')
  writeSellerFixture(dir, { requests: [{ at: today + 7_200_000, sessionId: 's3', tokens: 10, costCents: 1 }] })
  assert.equal((await reader.usage(dir, 2, today + DAY + 120_000)).days[0]!.requests, 2, 'read after it ended, it is final')
})

test('a finished day is read again once retention has pruned it', async () => {
  const dir = tempDir()
  const today = 20_000 * DAY
  writeSellerFixture(dir, { state: { updatedAt: today }, requests: [
    { at: today - 2 * DAY + 10, sessionId: 's1', tokens: 100, costCents: 5 },
    { at: today - DAY + 10, sessionId: 's2', tokens: 10, costCents: 1 },
  ] })
  const reader = new SellerUsageReader(60_000)
  const requests = async (at: number) => (await reader.usage(dir, 3, at)).days.map((day) => day.requests)
  assert.deepEqual(await requests(today + 5_000), [1, 1, 0])
  const seller = new MeteringStorage(join(dir, 'metering.db'))
  await seller.pruneFinishedSessions({ olderThanMs: today - DAY, keepBuyerPeerIds: () => [], liveSessionIds: () => [], channelHistoryStartMs: 0 })
  seller.close()
  assert.deepEqual(await requests(today + 6_000), [0, 1, 0])
})

test('a prune while a day is being read does not mix its records from before and after', async () => {
  const dir = tempDir()
  const today = 20_000 * DAY
  writeSellerFixture(dir, { state: { updatedAt: today }, requests: [{ at: today - 2 * DAY + 10, sessionId: 's1', tokens: 100, costCents: 5 }] })
  const seller = new MeteringStorage(join(dir, 'metering.db'))
  const countSessions = MeteringStorage.prototype.countSessions
  let pruning: Promise<unknown> | undefined
  // The first batch commits here: after the day's requests are read, before its sessions are.
  MeteringStorage.prototype.countSessions = function (this: MeteringStorage, startMs: number, endMs: number): number {
    pruning ??= seller.pruneFinishedSessions({ olderThanMs: today - DAY, keepBuyerPeerIds: () => [], liveSessionIds: () => [], channelHistoryStartMs: 0 })
    return countSessions.call(this, startMs, endMs)
  }
  try {
    const reader = new SellerUsageReader(60_000)
    const day = async (at: number) => (await reader.usage(dir, 3, at)).days[0]!
    const before = await day(today + 5_000)
    assert.deepEqual([before.requests, before.sessions, before.revenueUsd], [1, 1, 0.05])
    await pruning
    const after = await day(today + 6_000)
    assert.deepEqual([after.requests, after.sessions, after.revenueUsd], [0, 0, 0])
  } finally {
    MeteringStorage.prototype.countSessions = countSessions
    await pruning
    seller.close()
  }
})

test('cached days older than the longest series are dropped', async () => {
  const dir = tempDir()
  const today = 20_000 * DAY
  writeSellerFixture(dir, { state: { updatedAt: today } })
  const reader = new SellerUsageReader(60_000)
  await reader.usage(dir, 30, today + 5_000)
  await reader.usage(dir, 30, today + 40 * DAY + 5_000)
  const cached = (reader as unknown as { _days: Map<string, { entry: { day: number } }> })._days
  assert.equal(cached.size, 30)
  assert.ok([...cached.values()].every(({ entry }) => entry.day > today), 'only days still inside a 30-day series stay')
})

test('revenue is the receipts\' unrounded value, not their one-cent floors, and failed requests earn nothing', async () => {
  const dir = tempDir()
  const today = 20_000 * DAY
  // Each request is worth $0.0004 (2,500 tokens at 0.016 cents per 1K), yet each receipt is floored at 1 cent.
  const cheap = { sessionId: 's1', tokens: 2_500, costCents: 1, unitPriceCentsPerThousandTokens: 0.016 }
  writeSellerFixture(dir, {
    state: { updatedAt: today },
    requests: [
      ...Array.from({ length: 10 }, (_, index) => ({ ...cheap, at: today + 1_000 + index })),
      // A request that failed before reaching the model still gets a receipt; no buyer paid for it.
      ...Array.from({ length: 5 }, (_, index) => ({ ...cheap, at: today + 2_000 + index, statusCode: 400 })),
    ],
  })
  const [day] = (await new SellerUsageReader(60_000).usage(dir, 1, today + 5_000)).days
  assert.equal(day!.requests, 15)
  assert.ok(Math.abs(day!.revenueUsd - 0.004) < 1e-12, `revenue ${day!.revenueUsd}: expected $0.004, not the $0.15 the floored receipts add up to`)
})

test('the TEE mode a seller records in daemon.state.json is what other processes read back while it runs', async () => {
  const dir = tempDir()
  assert.equal(await runningSellerTeeMode(dir), null)
  for (const teeSeller of [true, false]) {
    const now = Date.now()
    writeSellerFixture(dir, { state: { updatedAt: now, teeSeller } })
    assert.equal(await runningSellerTeeMode(dir, now), teeSeller)
    // Once the seller has stopped writing it, its recorded mode no longer counts.
    assert.equal(await runningSellerTeeMode(dir, now + SELLER_STALE_MS), null)
  }
  // A seller from before the field records none.
  writeSellerFixture(dir, { state: { updatedAt: Date.now() } })
  assert.equal(await runningSellerTeeMode(dir), null)
})
