import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AntsChainConfig } from '@antseed/ants'
import { ChannelStateReader, MAX_CHANNELS_PER_READ } from './channel-states.js'

const CHAIN = async (): Promise<AntsChainConfig> => ({}) as AntsChainConfig
const OPEN = { status: 1, deposit: 1_000_000n, settled: 0n, closeRequestedAt: 0n }
const body = (...rows: Array<[id: string, status: string]>) => ({ channels: rows.map(([channelId, status]) => ({ channelId, status })) })

/** A chain answering `status` per id, that records what each read asked for. */
function fakeChain(status: (id: string) => number) {
  const reads: string[][] = []
  const clock = { now: 1_000_000 }
  const reader = new ChannelStateReader(async (_chain, ids) => {
    reads.push(ids)
    return new Map(ids.map((id) => [id, { ...OPEN, status: status(id) }]))
  }, () => clock.now)
  return { reads, clock, reader }
}

test('open channels are read at most every 30 s, closed ones once, and ones the chain has no record of every 10 min', async () => {
  const { reads, clock, reader } = fakeChain((id) => ({ open: 1, settled: 2, timedout: 3 })[id] ?? 0)
  const rows = body(['open', 'ghost'], ['settled', 'active'], ['timedout', 'ghost'], ['never', 'ghost'])
  // Requests at the same time share one read.
  await Promise.all([reader.read(rows, CHAIN), reader.read(rows, CHAIN)])
  await reader.read(rows, CHAIN)
  assert.deepEqual(reads.map((ids) => [...ids].sort()), [['never', 'open', 'settled', 'timedout']])
  clock.now += 30_000
  await reader.read(rows, CHAIN)
  assert.deepEqual(reads[1], ['open'])
  await reader.read(rows, CHAIN, true)
  assert.deepEqual(reads[2], ['open'], 'fresh re-reads what can still change')
  clock.now += 10 * 60_000
  await reader.read(rows, CHAIN)
  assert.deepEqual([...reads[3]!].sort(), ['never', 'open'])
})

test('a long history is read a bounded part at a time, channels in use first, and is unconfirmed until all of it is read', async () => {
  const { reads, reader } = fakeChain((id) => (id === 'used' ? 1 : 2))
  const history = Array.from({ length: MAX_CHANNELS_PER_READ + 10 }, (_, index): [string, string] => [`old-${index}`, 'ghost'])
  const rows = body(...history, ['used', 'active'])
  const first = await reader.read(rows, CHAIN)
  assert.deepEqual([reads[0]?.length, reads[0]?.[0], first.confirmed], [MAX_CHANNELS_PER_READ, 'used', false])
  const second = await reader.read(rows, CHAIN)
  assert.deepEqual([reads[1]?.length, second.confirmed, second.states.size], [11, true, history.length + 1])
  await reader.read(rows, CHAIN)
  assert.equal(reads.length, 2)
})

test('a failed read keeps the last states, unconfirmed, and is not repeated for 30 s', async () => {
  let answer: 'open' | 'fail' | 'missing' = 'open'
  let calls = 0
  const clock = { now: 1_000_000 }
  const reader = new ChannelStateReader(async (_chain, ids) => {
    calls++
    if (answer === 'fail') throw new Error('rpc down')
    return new Map(ids.map((id) => [id, answer === 'open' ? OPEN : { ...OPEN, status: 0, deposit: 0n }]))
  }, () => clock.now)
  const rows = body(['c1', 'ghost'])
  assert.equal((await reader.read(rows, CHAIN)).confirmed, true)
  for (const wrong of ['fail', 'missing'] as const) {
    answer = wrong
    clock.now += 30_000
    const read = await reader.read(rows, CHAIN)
    assert.deepEqual([read.states.get('c1'), read.confirmed], [OPEN, false], wrong)
  }
  const before = calls
  await reader.read(rows, CHAIN)
  assert.equal(calls, before)
  answer = 'open'
  clock.now += 30_000
  assert.equal((await reader.read(rows, CHAIN)).confirmed, true)
})

test('a chain that does not answer holds a request for 3 s, not longer', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const reader = new ChannelStateReader(() => new Promise(() => {}))
  const read = reader.read(body(['c1', 'active']), CHAIN)
  context.mock.timers.tick(3_000)
  assert.deepEqual(await read, { states: new Map(), confirmed: false })
})
