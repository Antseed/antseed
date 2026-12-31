import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pinsFingerprint } from '../../../proxy/loaded-pins.js'
import { startGatewayBuyer } from './shared.js'

const PINS = { ['ab'.repeat(20)]: { keys: [`04${'cd'.repeat(64)}`] } }

test('the gateway uses a buyer it did not start only once that buyer confirms the pins', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-gateway-pins-'))
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    server.close()
    await rm(dir, { recursive: true, force: true })
  })
  const port = (server.address() as { port: number }).port
  const config = join(dir, 'config.json')
  await writeFile(config, JSON.stringify({ buyer: { colonyPoolPins: PINS } }))
  const start = (flags: { start: boolean }) => startGatewayBuyer(port, { dataDir: dir, config, verbose: false }, () => {}, { ...flags, pinWaitMs: 0 })
  const state = { state: 'connected', port, pid: process.pid }

  // A buyer started before the pins were configured: attached to by default, and with --no-buyer.
  await writeFile(join(dir, 'buyer.state.json'), JSON.stringify({ ...state, settings: {} }))
  await assert.rejects(start({ start: true }), /can't be confirmed/)
  await assert.rejects(start({ start: false }), /can't be confirmed/)

  await writeFile(join(dir, 'buyer.state.json'), JSON.stringify({ ...state, settings: { colonyPoolPins: pinsFingerprint(PINS) } }))
  assert.equal(await start({ start: false }), null)
})
