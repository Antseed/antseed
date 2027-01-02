import assert from 'node:assert/strict'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import test, { type TestContext } from 'node:test'
import { probeBuyerCapabilities } from './buyer-capability-probe.js'

async function buyer(t: TestContext, answer: http.RequestListener): Promise<{ port: number; stop: () => Promise<void> }> {
  const server = http.createServer(answer)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const stop = (): Promise<void> => new Promise((resolve) => {
    server.closeAllConnections()
    server.close(() => resolve())
  })
  t.after(stop)
  return { port: (server.address() as AddressInfo).port, stop }
}

const advertising = (...capabilities: string[]): http.RequestListener => (_req, res) => { res.end(JSON.stringify({ capabilities })) }

test('a buyer without every capability is reported with the ones it lacks', async (t) => {
  const { port } = await buyer(t, advertising('a'))
  assert.deepEqual(await probeBuyerCapabilities({ port, capabilities: ['a', 'b', 'c'] }), { status: 'missing', missing: ['b', 'c'] })
})

test('a buyer that advertises them all is bound to the connection that said so, for one request', async (t) => {
  const { port } = await buyer(t, advertising('a', 'b'))
  const probe = await probeBuyerCapabilities({ port, capabilities: ['a', 'b'] })
  assert.ok(probe.status === 'bound')
  const send = () => new Promise<number | undefined>((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, agent: probe.agent, headers: { connection: 'close' } }, (res) => { res.resume(); resolve(res.statusCode) }).on('error', reject)
  })
  assert.equal(await send(), 200)
  await assert.rejects(send, /closed before forwarding/)
  probe.agent.destroy()
})

test('a buyer that is down, one that answers badly and a probe called off are told apart', async (t) => {
  const { port, stop } = await buyer(t, (_req, res) => { res.end('not json') })
  assert.deepEqual(await probeBuyerCapabilities({ port, capabilities: ['a'] }), { status: 'failed' })
  assert.deepEqual(await probeBuyerCapabilities({ port, capabilities: ['a'], signal: AbortSignal.abort() }), { status: 'failed' })
  await stop()
  assert.deepEqual(await probeBuyerCapabilities({ port, capabilities: ['a'] }), { status: 'refused' })
})
