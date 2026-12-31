import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { BuyerProxy } from './buyer-proxy.js'
import { buyerLoadedPins, pinsFingerprint, requireLoadedPins, watchLoadedPins } from './loaded-pins.js'

const PEER = 'ab'.repeat(20)
const KEY = `04${'cd'.repeat(64)}`
const PINS = { [PEER]: { keys: [KEY] } }

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-loaded-pins-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function listen(t: TestContext): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const close = (): Promise<void> => new Promise((resolve) => server.close(() => resolve()))
  t.after(close)
  return { port: (server.address() as { port: number }).port, close }
}

const writeState = (dir: string, state: Record<string, unknown>): Promise<void> =>
  writeFile(join(dir, 'buyer.state.json'), JSON.stringify(state))

test('the fingerprint does not depend on how the pins are written', () => {
  const other = '12'.repeat(20)
  assert.equal(
    pinsFingerprint({ [PEER]: { keys: [KEY] }, [other]: { workers: [] } }),
    pinsFingerprint({ [other]: { workers: [] }, [`0x${PEER.toUpperCase()}`]: { keys: [KEY.toUpperCase()] } }),
  )
  assert.notEqual(pinsFingerprint({ [PEER]: { keys: [] } }), pinsFingerprint({ [PEER]: { workers: [] } }))
  assert.equal(pinsFingerprint(undefined), undefined)
})

test('a buyer confirms pins only while it is alive on that port with the same pins', async (t) => {
  const dir = await tempDir(t)
  assert.equal(await buyerLoadedPins(dir, 8377, PINS), false, 'no state')
  const state = { state: 'connected', port: 8377, pid: process.pid, settings: { colonyPoolPins: pinsFingerprint(PINS) } }
  await writeState(dir, state)
  assert.equal(await buyerLoadedPins(dir, 8377, PINS), true)
  assert.equal(await buyerLoadedPins(dir, 8378, PINS), false, 'another port')
  const exited = spawnSync(process.execPath, ['-e', '']).pid
  for (const stale of [{ pid: exited }, { state: 'stopped' }, { settings: {} }, { settings: { colonyPoolPins: pinsFingerprint({ [PEER]: { keys: [] } }) } }]) {
    await writeState(dir, { ...state, ...stale })
    assert.equal(await buyerLoadedPins(dir, 8377, PINS), false, JSON.stringify(stale))
    await assert.rejects(requireLoadedPins(dir, 8377, PINS), /can't be confirmed/)
  }
  await requireLoadedPins(dir, 8377, undefined)
})

test('a started buyer records the pins it loaded', async (t) => {
  const dir = await tempDir(t)
  const probe = await listen(t)
  await probe.close()
  const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
    port: probe.port,
    dataDir: dir,
    node: { router: null, on: () => undefined, startBackgroundPeerDiscoverySweep: () => undefined } as any,
    backgroundRefreshIntervalMs: 60 * 60_000,
    colonyPoolPins: PINS,
  })
  ;(proxy as any)._refreshPeersNow = async () => []
  await proxy.start()
  t.after(() => proxy.stop())
  assert.equal(await buyerLoadedPins(dir, probe.port, PINS), true)
})

test('the watch reports a port taken by a buyer that does not confirm the pins, not a free one', async (t) => {
  const dir = await tempDir(t)
  const server = await listen(t)
  let reported = 0
  const watch = (): (() => void) => watchLoadedPins({ dataDir: dir, port: server.port, pins: PINS, checkMs: 10, onUnverified: () => { reported += 1 } })
  const wait = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 200))

  await writeState(dir, { state: 'connected', port: server.port, pid: process.pid, settings: { colonyPoolPins: pinsFingerprint(PINS) } })
  let stop = watch()
  await wait()
  stop()
  assert.equal(reported, 0, 'confirmed')

  await writeState(dir, { state: 'connected', port: server.port, pid: process.pid, settings: {} })
  stop = watch()
  await wait()
  stop()
  assert.equal(reported, 1, 'unconfirmed')

  await server.close()
  stop = watch()
  await wait()
  stop()
  assert.equal(reported, 1, 'free port')
})
