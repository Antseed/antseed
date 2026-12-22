import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AntsChainConfig } from '@antseed/ants'
import { ChannelStateReader } from './channel-states.js'
import type { ChannelChainState } from './console-api/handlers/wallet-mapping.js'

const CHAIN = async (): Promise<AntsChainConfig> => ({}) as AntsChainConfig
const OPEN = { status: 1, deposit: 1_000_000n, settled: 0n, closeRequestedAt: 0n }
const NOW = 1_700_000_000_000
const body = (...ids: string[]) => ({ channels: ids.map((channelId) => ({ channelId, status: 'ghost' })) })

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
  assert.equal((await before).confirmed, false)
  assert.deepEqual(await after, { states: new Map(), confirmed: false, landing: false })
  const next = reader.read(rows('settled'), CHAIN)
  await new Promise((resolve) => setImmediate(resolve))
  answers[1]!()
  const { states, confirmed } = await next
  assert.deepEqual([states.get('c1')?.status, confirmed, answers.length], [2, true, 2])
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

test('says when the reserve of a channel the buyer gave up on can still land', async () => {
  const chain: Record<string, number> = { c1: 0 }
  const { clock, reader } = setup(chain)
  const read = (status: string, deadline?: number) => reader.read({ channels: [{ channelId: 'c1', status, deadline }] }, CHAIN)
  const deadline = NOW / 1000 + 900
  assert.deepEqual([(await read('ghost', deadline)).landing, (await read('ghost')).landing, (await read('active', deadline)).landing], [true, false, false])
  clock.now += 30_001
  chain['c1'] = 1
  const landed = await read('ghost', deadline)
  assert.deepEqual([landed.states.get('c1')?.status, landed.landing], [1, false])
  chain['c1'] = 0
  chain['c2'] = 0
  clock.now += 900_000
  assert.equal((await reader.read({ channels: [{ channelId: 'c2', status: 'ghost', deadline }] }, CHAIN)).landing, false)
})

test('"no record" from a read begun before the deadline is not final after it', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const clock = { now: NOW }
  const answers: Array<(status: number) => void> = []
  const reader = new ChannelStateReader((_chain, ids) => new Promise((resolve) => {
    answers.push((status) => resolve(new Map(ids.map((id) => [id, { ...OPEN, status }]))))
  }), () => clock.now)
  const read = () => reader.read({ channels: [{ channelId: 'c1', status: 'ghost', deadline: NOW / 1000 + 4 }] }, CHAIN)
  const settled = () => new Promise((resolve) => setImmediate(resolve))
  // Read four seconds before the deadline; the answer comes one second after it, when the reserve has landed.
  const slow = read()
  await settled()
  clock.now += 3_000
  context.mock.timers.tick(3_000)
  assert.equal((await slow).confirmed, false)
  clock.now += 2_000
  answers[0]!(0)
  await settled()
  clock.now += 3_000
  const kept = await read()
  assert.deepEqual([kept.confirmed, kept.landing, answers.length], [true, true, 1])
  // So it is asked for again, by a read begun after the deadline.
  clock.now += 30_000
  const found = read()
  await settled()
  answers[1]!(1)
  assert.deepEqual([(await found).states.get('c1')?.status, (await found).landing], [1, false])
  // Without a reserve, that later read is the last word.
  const other = new ChannelStateReader(async (_chain, ids) => new Map(ids.map((id) => [id, { ...OPEN, status: 0 }])), () => clock.now)
  assert.equal((await other.read({ channels: [{ channelId: 'c1', status: 'ghost', deadline: NOW / 1000 + 4 }] }, CHAIN)).landing, false)
})
