import assert from 'node:assert/strict'
import test from 'node:test'
import { ChainReadCache } from './chain-read-cache.js'

test('a value is reused for its TTL and concurrent loads share one call', async () => {
  let now = 0
  let loads = 0
  const cache = new ChainReadCache({ now: () => now })
  const load = async () => { loads++; return loads }
  const [a, b] = await Promise.all([cache.read('k', { ttlMs: 1_000 }, load), cache.read('k', { ttlMs: 1_000 }, load)])
  assert.equal(a.value, 1)
  assert.equal(b.value, 1)
  now = 999
  assert.equal((await cache.read('k', { ttlMs: 1_000 }, load)).value, 1)
  now = 1_000
  assert.equal((await cache.read('k', { ttlMs: 1_000 }, load)).value, 2)
  assert.equal(loads, 2)
})

test('stale-while-revalidate answers at once and refreshes in the background, within its window only', async () => {
  let now = 0
  let loads = 0
  const cache = new ChainReadCache({ now: () => now })
  const load = async () => ++loads
  await cache.read('k', { ttlMs: 100, staleWhileRevalidateMs: 1_000 }, load)
  now = 500
  const served = await cache.read('k', { ttlMs: 100, staleWhileRevalidateMs: 1_000 }, load)
  assert.deepEqual([served.value, served.stale, served.revalidating], [1, false, true])
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(loads, 2)
  assert.equal(cache.peek('k')?.value, 2)
  now = 5_000 // past TTL + window: wait for the read
  assert.equal((await cache.read('k', { ttlMs: 100, staleWhileRevalidateMs: 1_000 }, load)).value, 3)
})

test('a failed refresh serves the last value as stale and does not retry until errorRetryMs passes', async () => {
  let now = 0
  let loads = 0
  let fail = false
  const cache = new ChainReadCache({ now: () => now, errorRetryMs: 10_000 })
  const load = async () => {
    loads++
    if (fail) throw new Error('429')
    return 'v'
  }
  await cache.read('k', { ttlMs: 100 }, load)
  fail = true
  now = 200
  assert.deepEqual(await cache.read('k', { ttlMs: 100 }, load), { value: 'v', stale: true, fetchedAt: 0 })
  assert.equal(loads, 2)
  now = 5_000
  assert.equal((await cache.read('k', { ttlMs: 100 }, load)).stale, true)
  assert.equal(loads, 2, 'no retry inside the error window')
  now = 10_201
  fail = false
  assert.deepEqual(await cache.read('k', { ttlMs: 100 }, load), { value: 'v', stale: false, fetchedAt: 10_201 })
  assert.equal(loads, 3)
})

test('a failure without a cached value is rethrown (and not retried at once)', async () => {
  let loads = 0
  const cache = new ChainReadCache({ now: () => 0, errorRetryMs: 10_000 })
  const load = async () => { loads++; throw new Error('down') }
  await assert.rejects(cache.read('k', { ttlMs: 100 }, load), /down/)
  await assert.rejects(cache.read('k', { ttlMs: 100 }, load), /down/)
  assert.equal(loads, 1)
})

test('set, force and invalidate', async () => {
  let loads = 0
  const cache = new ChainReadCache({ now: () => 0 })
  cache.set('usdc:0xabc', 5n)
  assert.equal((await cache.read('usdc:0xabc', { ttlMs: 100 }, async () => { loads++; return 6n })).value, 5n)
  assert.equal((await cache.read('usdc:0xabc', { ttlMs: 100, force: true }, async () => { loads++; return 6n })).value, 6n)
  cache.invalidate('usdc')
  assert.equal(cache.peek('usdc:0xabc'), null)
  assert.equal(loads, 1)
})

test("force 'after-in-flight' waits for the load in flight and shares one more load", async () => {
  const cache = new ChainReadCache()
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  let loads = 0
  const load = async () => { loads++; const n = loads; if (n === 1) await held; return n }
  const first = cache.read('k', { ttlMs: 100 }, load)
  const forced = cache.read('k', { ttlMs: 100, force: 'after-in-flight' }, load)
  const shared = cache.read('k', { ttlMs: 100, force: 'after-in-flight' }, load)
  // Plain force still joins the load in flight.
  const joined = cache.read('k', { ttlMs: 100, force: true }, load)
  release()
  assert.equal((await first).value, 1)
  assert.equal((await joined).value, 1)
  assert.equal((await forced).value, 2)
  assert.equal((await shared).value, 2)
  assert.equal(loads, 2)
  assert.equal((await cache.read('k', { ttlMs: 100 }, load)).value, 2)
})

test('a value whose refresh failed is served stale during the backoff and refreshed after it, within its TTL', async () => {
  let now = 0
  const cache = new ChainReadCache({ now: () => now, errorRetryMs: 30 })
  let fail = false
  let loads = 0
  const load = async () => { loads++; if (fail) throw new Error('rpc down'); return loads }
  assert.equal((await cache.read('k', { ttlMs: 1_000 }, load)).value, 1)
  fail = true
  const forced = await cache.read('k', { ttlMs: 1_000, force: true }, load)
  assert.deepEqual([forced.value, forced.stale], [1, true])
  now += 10
  const during = await cache.read('k', { ttlMs: 1_000 }, load)
  assert.deepEqual([during.value, during.stale, loads], [1, true, 2])
  fail = false
  now += 30
  const after = await cache.read('k', { ttlMs: 1_000 }, load)
  assert.deepEqual([after.value, after.stale, loads], [3, false, 3])
})

test("force 'after-in-flight' keeps the backoff when the load in flight fails", async () => {
  const cache = new ChainReadCache({ errorRetryMs: 60_000 })
  assert.equal((await cache.read('k', { ttlMs: 0 }, async () => 1)).value, 1)
  let reject: (error: Error) => void = () => {}
  const held = new Promise<number>((_resolve, rejectHeld) => { reject = rejectHeld })
  let loads = 0
  const plain = cache.read('k', { ttlMs: 0 }, () => { loads++; return held })
  const forced = cache.read('k', { ttlMs: 0, force: 'after-in-flight' }, async () => { loads++; return 2 })
  reject(new Error('rpc down'))
  assert.deepEqual([(await plain).value, (await plain).stale], [1, true])
  const read = await forced
  assert.deepEqual([read.value, read.stale, loads], [1, true, 1])
})
