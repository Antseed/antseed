import assert from 'node:assert/strict'
import test from 'node:test'
import { startStreamKeepAlive } from './stream-keep-alive.js'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test('keep-alives stop once the seller has been silent past the ceiling, and start again when it writes', async () => {
  const writes: number[] = []
  const keepAlive = startStreamKeepAlive(() => new Uint8Array([1]), () => {
    writes.push(Date.now())
    return true
  }, 20, 120)

  await sleep(400)
  const duringSilence = writes.length
  // About 120 ms of keep-alives at 20 ms, then none: a dead seller is left to the client's own idle timeout.
  assert.ok(duringSilence >= 3 && duringSilence <= 7, `${duringSilence} keep-alives in 400 ms of silence`)
  const lastWrite = writes.at(-1)!
  assert.ok(Date.now() - lastWrite >= 200, 'no keep-alive in the last 200 ms of the silence')

  keepAlive.sellerActivity()
  await sleep(100)
  assert.ok(writes.length > duringSilence, 'a seller byte starts the keep-alives again')
  keepAlive.stop()
})

test('seller activity resets the silence ceiling without delaying client keep-alives', async () => {
  const writes: number[] = []
  const keepAlive = startStreamKeepAlive(() => new Uint8Array([1]), () => {
    writes.push(Date.now())
    return true
  }, 40, 100)

  // Seller sends frames every 20 ms (translating to no client bytes) for 260 ms — well past the 100 ms silence ceiling.
  for (let i = 0; i < 13; i++) {
    await sleep(20)
    keepAlive.sellerActivity()
  }
  keepAlive.stop()
  // Client still received keep-alives throughout, past the 100 ms ceiling.
  assert.ok(writes.length >= 4, `expected at least 4 keep-alives across 260 ms of active seller frames, got ${writes.length}`)
})

test('keep-alives go on through a silence shorter than the ceiling', async () => {
  const writes: number[] = []
  const keepAlive = startStreamKeepAlive(() => new Uint8Array([1]), () => {
    writes.push(Date.now())
    return true
  }, 20, 10_000)
  await sleep(300)
  keepAlive.stop()
  assert.ok(writes.length >= 8, `${writes.length} keep-alives in 300 ms`)
})
