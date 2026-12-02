import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { startStreamKeepAlive } from './stream-keep-alive.js'

// The clock is mocked: each test moves it by exact steps, so the counts below are exact, however busy the
// machine running the tests is.

/** Starts keep-alives every `intervalMs` under a mocked clock, and records when each one is written. */
function keepAlives(t: TestContext, intervalMs: number, maxSilenceMs: number) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 })
  const writes: number[] = []
  const keepAlive = startStreamKeepAlive(() => new Uint8Array([1]), () => {
    writes.push(Date.now())
    return true
  }, intervalMs, maxSilenceMs)
  // One millisecond at a time: a mocked tick runs a timer set inside a timer only on the next tick.
  const tick = (ms: number): void => {
    for (let i = 0; i < ms; i++) t.mock.timers.tick(1)
  }
  return { writes, keepAlive, tick }
}

test('keep-alives stop once the seller has been silent past the ceiling, and start again when it writes', (t) => {
  const { writes, keepAlive, tick } = keepAlives(t, 20, 120)

  tick(400)
  // Keep-alives at 20 ms until the silence reaches 120 ms, then none: a dead seller is left to the client's own idle timeout.
  assert.deepEqual(writes, [20, 40, 60, 80, 100])

  keepAlive.touch()
  tick(100)
  assert.deepEqual(writes.slice(5), [420, 440, 460, 480, 500], 'a seller byte starts the keep-alives again')
  keepAlive.stop()
})

test('keep-alives go on through a silence shorter than the ceiling', (t) => {
  const { writes, keepAlive, tick } = keepAlives(t, 20, 10_000)
  tick(300)
  keepAlive.stop()
  assert.equal(writes.length, 15)
  tick(100)
  assert.equal(writes.length, 15, 'nothing is written once stopped')
})

test('a seller frame that gives the client nothing still counts against the ceiling, and keeps the keep-alives going', (t) => {
  const { writes, keepAlive, tick } = keepAlives(t, 20, 120)
  // The seller writes every 50 ms (a ping, or a frame translation holds back) but nothing reaches the client.
  const seller = setInterval(() => keepAlive.heard(), 50)
  tick(400)
  clearInterval(seller)
  assert.equal(writes.length, 20, 'a keep-alive every 20 ms while the seller is live')
  assert.equal(writes.at(-1), 400, 'keep-alives went on to the end of the seller\'s frames')

  // Once the seller falls silent, they stop at the ceiling: 120 ms after its last frame, at 400 ms.
  tick(400)
  keepAlive.stop()
  assert.equal(writes.at(-1), 500)
})

test('a seller frame after the ceiling starts the keep-alives again', (t) => {
  const { writes, keepAlive, tick } = keepAlives(t, 20, 60)
  tick(200)
  assert.deepEqual(writes, [20, 40])
  keepAlive.heard()
  tick(100)
  keepAlive.stop()
  assert.deepEqual(writes, [20, 40, 220, 240], 'a seller frame starts the keep-alives again')
})
