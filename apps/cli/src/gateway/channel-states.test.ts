import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AntsChainConfig } from '@antseed/ants'
import { ChannelStateReader } from './channel-states.js'
import type { ChannelChainState } from './console-api/handlers/wallet-mapping.js'

const CHAIN = async (): Promise<AntsChainConfig> => ({}) as AntsChainConfig
const OPEN = { status: 1, deposit: 1_000_000n, settled: 0n, closeRequestedAt: 0n }
const NOW = 1_700_000_000_000
const body = (...ids: string[]) => ({ channels: ids.map((channelId) => ({ channelId, status: 'ghost', deadline: NOW / 1000 + 900 })) })

/** A reader on a chain that answers `chain[id]` (absent: that read fails), its clock, and what each read asked for. */
function setup(chain: Record<string, number>) {
  const reads: string[][] = []
  const clock = { now: NOW }
  const reader = new ChannelStateReader(async (_chain, ids) => {
    reads.push(ids)
    return new Map(ids.filter((id) => id in chain).map((id) => [id, { ...OPEN, status: chain[id]! }]))
  }, () => clock.now)
  return { reads, clock, reader, read: (...ids: string[]) => reader.read(body(...ids), CHAIN) }
}

test('open channels are read at most every 30 s, all of them, and closed ones once', async () => {
  const ids = Array.from({ length: 2_000 }, (_, index) => `open-${index}`)
  const { reads, clock, read } = setup({ ...Object.fromEntries(ids.map((id) => [id, 1])), settled: 2, timedout: 3 })
  // Requests at the same time share one read.
  const [first] = await Promise.all([read(...ids, 'settled', 'timedout'), read(...ids, 'settled', 'timedout')])
  assert.deepEqual([reads.length, first.states.size, first.confirmed], [1, 2_002, true])
  await read(...ids, 'settled', 'timedout')
  assert.equal(reads.length, 1)
  clock.now += 30_001
  assert.equal((await read(...ids, 'settled', 'timedout')).confirmed, true)
  assert.deepEqual(reads[1], ids)
})

test('a reserve that lands after "no record" was read is found, by a fresh read at once', async () => {
  const chain: Record<string, number> = { c1: 0 }
  const { reads, clock, reader, read } = setup(chain)
  await read('c1')
  chain['c1'] = 1
  clock.now += 1_000
  reader.expire()
  assert.equal((await read('c1')).states.get('c1')?.status, 1)
  // The ordinary interval applies until the reserve deadline (15 minutes) has passed, ten minutes after it.
  await read('c2')
  chain['c2'] = 0
  for (const [step, asked] of [[30_001, true], [30_001, true], [900_000, true], [60_000, false], [540_001, true]] as const) {
    clock.now += step
    const before = reads.length
    await read('c2')
    assert.equal(reads.length > before, asked, `after ${clock.now - NOW} ms`)
  }
})

test('a failed read keeps the last states, unconfirmed, beside the ones that answered, and is not repeated for 30 s', async () => {
  const chain: Record<string, number> = { c1: 1, c2: 1 }
  const { reads, clock, read } = setup(chain)
  await read('c1', 'c2')
  // Not answered, then answered with "no record", which cannot be true of a channel seen open.
  for (const wrong of [undefined, 0]) {
    if (wrong === undefined) delete chain['c1']
    else chain['c1'] = wrong
    chain['c2'] = 2
    clock.now += 30_001
    const { states, confirmed } = await read('c1', 'c2')
    assert.deepEqual([states.get('c1')?.status, states.get('c2')?.status, confirmed], [1, 2, false])
  }
  const before = reads.length
  assert.equal((await read('c1')).confirmed, false)
  assert.equal(reads.length, before)
  chain['c1'] = 1
  clock.now += 30_001
  assert.equal((await read('c1')).confirmed, true)
})

test('a chain that does not answer holds its own request for 3 s, and nobody else\'s', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const reader = new ChannelStateReader(async (_chain, ids) => (ids.includes('slow') ? new Promise(() => {}) : new Map(ids.map((id) => [id, OPEN]))))
  await reader.read(body('warm'), CHAIN)
  const slow = reader.read(body('slow'), CHAIN)
  assert.equal((await reader.read(body('warm'), CHAIN)).confirmed, true)
  assert.equal((await reader.read(body(), CHAIN)).confirmed, true)
  assert.equal((await reader.read(body('cold'), CHAIN)).confirmed, true)
  context.mock.timers.tick(3_000)
  assert.deepEqual(await slow, { states: new Map(), confirmed: false })
})

test('after a transaction, a read that began before it neither counts nor overwrites the new state', async () => {
  const clock = { now: NOW }
  const answers: Array<(states: Map<string, ChannelChainState>) => void> = []
  const reader = new ChannelStateReader(() => new Promise((resolve) => { answers.push(resolve) }), () => clock.now)
  const before = reader.read(body('c1'), CHAIN)
  clock.now += 1
  reader.expire()
  const after = reader.read(body('c1'), CHAIN)
  await new Promise((resolve) => setImmediate(resolve))
  answers[1]!(new Map([['c1', { ...OPEN, closeRequestedAt: 5n }]]))
  assert.equal((await after).states.get('c1')?.closeRequestedAt, 5n)
  answers[0]!(new Map([['c1', OPEN]]))
  await before
  const last = await reader.read(body('c1'), CHAIN)
  assert.deepEqual([last.states.get('c1')?.closeRequestedAt, last.confirmed, answers.length], [5n, true, 2])
})
