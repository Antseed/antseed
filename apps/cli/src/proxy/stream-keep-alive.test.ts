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

  keepAlive.touch()
  await sleep(100)
  assert.ok(writes.length > duringSilence, 'a seller byte starts the keep-alives again')
  keepAlive.stop()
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

test('a seller frame that gives the client nothing still counts against the ceiling, and keeps the keep-alives going', async () => {
  const writes: number[] = []
  const keepAlive = startStreamKeepAlive(() => new Uint8Array([1]), () => {
    writes.push(Date.now())
    return true
  }, 20, 120)
  // The seller writes every 50 ms (a ping, or a frame translation holds back) but nothing reaches the client.
  const seller = setInterval(() => keepAlive.heard(), 50)
  await sleep(400)
  clearInterval(seller)
  keepAlive.stop()
  const lastWrite = writes.at(-1)!
  assert.ok(writes.length >= 12, `${writes.length} keep-alives in 400 ms of a live seller`)
  assert.ok(Date.now() - lastWrite < 100, 'keep-alives went on to the end of the seller\'s frames')
})

test('a seller frame after the ceiling starts the keep-alives again', async () => {
  const writes: number[] = []
  const keepAlive = startStreamKeepAlive(() => new Uint8Array([1]), () => {
    writes.push(Date.now())
    return true
  }, 20, 60)
  await sleep(200)
  const stopped = writes.length
  keepAlive.heard()
  await sleep(100)
  keepAlive.stop()
  assert.ok(writes.length > stopped, 'a seller frame starts the keep-alives again')
})
