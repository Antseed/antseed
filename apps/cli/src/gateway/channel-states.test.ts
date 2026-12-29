import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AntsChainConfig } from '@antseed/ants'
import { ChannelStateReader } from './channel-states.js'
import type { ChannelChainState } from './console-api/handlers/wallet-mapping.js'

const CHAIN = async (): Promise<AntsChainConfig> => ({}) as AntsChainConfig
const OPEN = { status: 1, deposit: 1_000_000n, settled: 0n, closeRequestedAt: 0n }
const NOW = 1_700_000_000_000
const body = (...ids: string[]) => ({ channels: ids.map((channelId) => ({ channelId, status: 'ghost' })) })

/** A reader on a chain that answers `chain[id]` (absent: that read fails) and has the `final` ones ended for good, its clock, and what each read asked for. */
function setup(chain: Record<string, number>, final: string[] = []) {
  const reads: string[][] = []
  const clock = { now: NOW }
  const reader = new ChannelStateReader(async (_chain, ids) => {
    reads.push(ids)
    return new Map(ids.filter((id) => id in chain).map((id) => [id, { ...OPEN, status: chain[id]!, ...(final.includes(id) ? { final: true as const } : {}) }]))
  }, () => clock.now)
  return { reads, clock, reader, read: (...ids: string[]) => reader.read(body(...ids), CHAIN) }
}

test('open channels are read at most every 30 s, all of them, and ones closed for good once', async () => {
  const ids = Array.from({ length: 2_000 }, (_, index) => `open-${index}`)
  const { reads, clock, read } = setup({ ...Object.fromEntries(ids.map((id) => [id, 1])), settled: 2, timedout: 3 }, ['settled', 'timedout'])
  // Requests at the same time share one read, made in parts.
  const [first] = await Promise.all([read(...ids, 'settled', 'timedout'), read(...ids, 'settled', 'timedout')])
  assert.deepEqual([reads.flat(), first.states.size, first.confirmed], [[...ids, 'settled', 'timedout'], 2_002, true])
  assert.equal(Math.max(...reads.map((part) => part.length)), 80)
  await read(...ids, 'settled', 'timedout')
  assert.equal(reads.length, 26)
  clock.now += 30_001
  assert.equal((await read(...ids, 'settled', 'timedout')).confirmed, true)
  assert.deepEqual(reads.slice(26).flat(), ids)
})

test('a channel whose close is dropped from the chain comes back, and one closed for good is not read again', async () => {
  for (const ended of [2, 3]) for (const refresh of [true, false]) {
    const chain: Record<string, number> = { recent: ended, old: ended }
    const { reads, clock, reader, read } = setup(chain, ['old'])
    assert.equal((await read('recent', 'old')).states.get('recent')?.status, ended)
    await read('recent', 'old')
    assert.equal(reads.length, 1)
    // The block with the close is dropped: the channel is open again, with its reserve in it.
    chain['recent'] = 1
    if (refresh) reader.expire()
    else clock.now += 30_001
    const { states, confirmed } = await read('recent', 'old')
    assert.deepEqual([states.get('recent')?.status, states.get('old')?.status, confirmed], [1, ended, true])
    assert.deepEqual(reads, [['recent', 'old'], ['recent']])
  }
})

test('a reserve that lands after "no record" was read is found within 30 s, and by a read after a transaction at once', async () => {
  const chain: Record<string, number> = { c1: 0 }
  const { clock, reader, read } = setup(chain)
  assert.deepEqual([(await read('c1')).states.get('c1')?.status, (await read('c1')).confirmed], [0, true])
  chain['c1'] = 1
  reader.expire()
  assert.equal((await read('c1')).states.get('c1')?.status, 1)
  // Long after the reserve deadline too: the interval is the same for every open row.
  chain['c2'] = 0
  clock.now += 3_600_000
  await read('c2')
  chain['c2'] = 1
  clock.now += 30_001
  assert.equal((await read('c2')).states.get('c2')?.status, 1)
})

test('"no record" is forgotten when the next read fails: the reserve can have landed since', async () => {
  const chain: Record<string, number> = { c1: 0 }
  const { clock, read } = setup(chain)
  await read('c1')
  delete chain['c1']
  clock.now += 30_001
  assert.deepEqual(await read('c1'), { states: new Map(), confirmed: false, landing: false })
  chain['c1'] = 1
  clock.now += 30_001
  assert.equal((await read('c1')).states.get('c1')?.status, 1)
})

test('a row the buyer retires is read again at once, not taken for open meanwhile, and what the chain says wins', async () => {
  const chain: Record<string, number> = { closed: 1, ghost: 1 }
  const { reads, reader } = setup(chain)
  const rows = (closed: object, ghost: object) => ({ channels: [{ channelId: 'closed', ...closed }, { channelId: 'ghost', ...ghost }] })
  const active = { status: 'active' }
  await reader.read(rows(active, active), CHAIN)
  // The buyer sees one close and gives up on the other; the chain cannot be read just then.
  const ended = rows({ status: 'settled' }, { status: 'ghost' })
  delete chain['closed']
  delete chain['ghost']
  const { states, confirmed } = await reader.read(ended, CHAIN)
  assert.deepEqual([reads.length, states.has('closed'), states.get('ghost')?.status, confirmed], [2, false, undefined, false])
  // The failed read is not repeated at once; after a transaction both answer, open or not.
  await reader.read(ended, CHAIN)
  assert.equal(reads.length, 2)
  Object.assign(chain, { closed: 1, ghost: 1 })
  reader.expire()
  const after = await reader.read(ended, CHAIN)
  assert.deepEqual([after.states.get('closed')?.status, after.states.get('ghost')?.status, after.confirmed], [1, 1, true])
  // Read open with the row as it is: a later failure does not hide it again.
  delete chain['closed']
  reader.expire()
  assert.equal((await reader.read(ended, CHAIN)).states.get('closed')?.status, 1)
})

test('a read slower than the interval is joined, and counts from when it ends', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const clock = { now: NOW }
  const answers: Array<(states: Map<string, ChannelChainState>) => void> = []
  const reader = new ChannelStateReader(() => new Promise((resolve) => { answers.push(resolve) }), () => clock.now)
  for (let second = 0; second < 40; second += 8) {
    const waiting = reader.read(body('c1'), CHAIN)
    await new Promise((resolve) => setImmediate(resolve))
    context.mock.timers.tick(3_000)
    assert.equal((await waiting).confirmed, false)
    clock.now += 8_000
  }
  assert.equal(answers.length, 1)
  answers[0]!(new Map([['c1', OPEN]]))
  await new Promise((resolve) => setImmediate(resolve))
  clock.now += 5_000
  assert.equal((await reader.read(body('c1'), CHAIN)).confirmed, true)
  assert.equal(answers.length, 1)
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
  assert.deepEqual(await slow, { states: new Map(), confirmed: false, landing: false })
})

test('a part of a long history that is slow or fails does not hide what the others answered', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  let answerSlow = (): void => {}
  const reader = new ChannelStateReader(async (_chain, ids) => {
    if (ids.includes('fails')) throw new Error('rpc timeout')
    if (ids.includes('slow')) await new Promise<void>((resolve) => { answerSlow = resolve })
    return new Map(ids.map((id) => [id, OPEN]))
  })
  const rows = Array.from({ length: 240 }, (_, index) => ({ 0: 'slow', 80: 'fails', 160: 'open' })[index] ?? `row-${index}`)
  const waiting = reader.read(body(...rows), CHAIN)
  await new Promise((resolve) => setImmediate(resolve))
  context.mock.timers.tick(3_000)
  const { states, confirmed } = await waiting
  assert.deepEqual([states.get('open'), states.has('slow'), states.has('fails'), states.size, confirmed], [OPEN, false, false, 80, false])
  answerSlow()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal((await reader.read(body(...rows), CHAIN)).states.size, 160)
})

test('a slow lookup of a seller\'s own contract does not hide what the same part already found', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  let answerLookup = (): void => {}
  const reader = new ChannelStateReader(async (_chain, _ids, _sellers, onRead) => {
    onRead(new Map([['found', OPEN]]))
    await new Promise<void>((resolve) => { answerLookup = resolve })
    return new Map([['found', OPEN], ['looked-up', { ...OPEN, status: 2 }]])
  })
  const waiting = reader.read(body('found', 'looked-up'), CHAIN)
  await new Promise((resolve) => setImmediate(resolve))
  context.mock.timers.tick(3_000)
  assert.deepEqual(await waiting, { states: new Map([['found', OPEN]]), confirmed: false, landing: false })
  answerLookup()
  await new Promise((resolve) => setImmediate(resolve))
  const { states, confirmed } = await reader.read(body('found', 'looked-up'), CHAIN)
  assert.deepEqual([states.get('looked-up')?.status, confirmed], [2, true])
})

test('a read that began before a transaction does not answer for after it, though the provider shares running calls', async () => {
  const chain = { state: OPEN }
  const answers: Array<() => void> = []
  let running: Promise<Map<string, ChannelChainState>> | null = null
  const reader = new ChannelStateReader(() => running ??= new Promise((resolve) => {
    const seen = new Map([['c1', chain.state]])
    answers.push(() => { running = null; resolve(seen) })
  }))
  const rows = (status: string) => ({ channels: [{ channelId: 'c1', status }] })
  const before = reader.read(rows('active'), CHAIN)
  await new Promise((resolve) => setImmediate(resolve))
  // The seller closes the channel and the buyer sees it, while the old read still runs.
  chain.state = { ...OPEN, status: 2 }
  reader.expire()
  const after = reader.read(rows('settled'), CHAIN)
  await new Promise((resolve) => setImmediate(resolve))
  answers[0]!()
  // The old answer does not count, so the chain is asked again at once.
  await new Promise((resolve) => setImmediate(resolve))
  answers[1]!()
  assert.equal((await before).confirmed, false)
  const { states, confirmed } = await after
  assert.deepEqual([states.get('c1')?.status, confirmed, answers.length], [2, true, 2])
})

test('a refresh reads each part again as soon as its older read ends, not when all of them have', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const chain = { status: 1 }
  const reads: Array<{ ids: number; at: number }> = []
  let now = 0
  const settle = async () => { for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setImmediate(resolve)) }
  const tick = async (ms: number) => {
    context.mock.timers.tick(ms)
    now += ms
    await settle()
  }
  // The first eighty wait for a slow seller's contract; the last one, in a part of its own, does not.
  const reader = new ChannelStateReader((_chain, ids) => {
    reads.push({ ids: ids.length, at: now })
    const seen = new Map(ids.map((id) => [id, { ...OPEN, status: chain.status }]))
    return new Promise((resolve) => { setTimeout(() => resolve(seen), ids.length === 1 ? 400 : 5_000) })
  }, () => NOW)
  const rows = body(...Array.from({ length: 81 }, (_, index) => `c${index}`))
  const before = reader.read(rows, CHAIN)
  await settle()
  await tick(80)
  chain.status = 2
  reader.expire()
  const after = reader.read(rows, CHAIN)
  await settle()
  await tick(320)
  await tick(400)
  await tick(2_280)
  const { states, confirmed } = await after
  assert.deepEqual([states.get('c80')?.status, states.get('c0'), confirmed], [2, undefined, false])
  assert.equal((await before).confirmed, false)
  // Each request has its answer by now, so the slow part is not read again before somebody asks.
  await tick(5_000)
  assert.deepEqual(reads, [{ ids: 80, at: 0 }, { ids: 1, at: 0 }, { ids: 1, at: 400 }])
})

test('a channel found closed for good counts, though it was asked for anew before that was known', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  let markFinal = (): void => {}
  let reads = 0
  const reader = new ChannelStateReader(async (_chain, _ids, _sellers, onRead) => {
    reads++
    const ended: ChannelChainState = { ...OPEN, status: 2 }
    onRead(new Map([['c1', ended]]))
    await new Promise<void>((resolve) => { markFinal = () => { ended.final = true; resolve() } })
    return new Map([['c1', ended]])
  })
  const first = reader.read(body('c1'), CHAIN)
  await new Promise((resolve) => setImmediate(resolve))
  reader.expire()
  const second = reader.read(body('c1'), CHAIN)
  context.mock.timers.tick(3_000)
  assert.equal((await second).confirmed, false)
  markFinal()
  await first
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal((await reader.read(body('c1'), CHAIN)).confirmed, true)
  assert.equal(reads, 1)
})

test('a retired row is not looked up on its seller\'s own contract, and an answer from there does not outlive its use', async () => {
  const asked: string[][] = []
  // Only the seller's own contract has the channel, so it is found with a seller to look up and is "no record" without.
  let down = false
  const reader = new ChannelStateReader(async (_chain, ids, sellers) => {
    asked.push([...sellers.keys()])
    if (down) throw new Error('rpc down')
    return new Map(ids.map((id) => [id, sellers.has(id) ? OPEN : { ...OPEN, status: 0, deposit: 0n }]))
  })
  const rows = (status: string) => ({ channels: [{ channelId: 'c1', status, seller: '0xseller' }] })
  assert.equal((await reader.read(rows('active'), CHAIN)).states.get('c1')?.status, 1)
  down = true
  assert.deepEqual(await reader.read(rows('ghost'), CHAIN), { states: new Map(), confirmed: false, landing: false })
  down = false
  reader.expire()
  const { states, confirmed } = await reader.read(rows('ghost'), CHAIN)
  assert.deepEqual([states.get('c1')?.status, confirmed, asked], [0, true, [['c1'], [], []]])
})

test('says that a reserve can still show up until a block past its deadline has no record of it', async () => {
  let now = NOW
  const deadline = NOW / 1000
  let state: ChannelChainState = { ...OPEN, status: 0 }
  const reader = new ChannelStateReader(async (_chain, ids) => new Map(ids.map((id) => [id, state])), () => now)
  const landing = async (row: string, until = deadline) => (await reader.read({ channels: [{ channelId: row, status: row, deadline: until }] }, CHAIN)).landing
  // Hours later by this clock, the RPC still answers from a block at the deadline, or does not say.
  for (const blockTime of [undefined, deadline - 2, deadline]) {
    now += 3_600_000
    state = { ...state, ...(blockTime ? { blockTime } : {}) }
    assert.deepEqual([await landing('ghost'), await landing('active'), await landing('settled', 0)], [true, true, false])
  }
  now += 30_001
  state = { ...state, blockTime: deadline + 1 }
  assert.deepEqual([await landing('ghost'), await landing('active')], [false, false])
  now += 30_001
  state = OPEN
  assert.equal(await landing('ghost'), false)
})

test('a channel seen open on a contract that has been replaced is no longer offered there', async () => {
  let state: ChannelChainState = { ...OPEN, contract: 'old' }
  const reader = new ChannelStateReader(async (_chain, ids) => new Map(ids.map((id) => [id, state])), () => NOW)
  const rows = { channels: [{ channelId: 'c1', status: 'ghost' }] }
  await reader.read(rows, CHAIN)
  const next = async (contract: string) => {
    state = { ...OPEN, status: 0, contract }
    reader.expire()
    const { states, confirmed } = await reader.read(rows, CHAIN)
    return [states.get('c1')?.status, confirmed]
  }
  // On the same contract, "no record" of an open channel is a wrong read.
  assert.deepEqual(await next('old'), [1, false])
  assert.deepEqual(await next('new'), [0, true])
})
