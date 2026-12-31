import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { createServer as createSocketServer, type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { DEFAULT_BUYER_IDENTITY } from '@antseed/node'
import { startGatewayBuyer } from '../cli/commands/gateway/shared.js'
import { GATEWAY_CONTROL_HEADER, GATEWAY_CONTROL_SECRET_FILE } from '../routing-policy/policy.js'
import { portInUse } from './bundle.js'
import { probeBuyerCapabilities } from './buyer-capability-probe.js'
import { startGatewayRuntime } from './runtime.js'
import { GatewayStore } from './store.js'

const SECRET = 'e'.repeat(64)

function newDataDir(t: TestContext): string {
  const dataDir = mkdtempSync(join(tmpdir(), 'antseed-buyer-start-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  mkdirSync(join(dataDir, 'gateway'))
  writeFileSync(join(dataDir, GATEWAY_CONTROL_SECRET_FILE), `${SECRET}\n`)
  const store = new GatewayStore(dataDir)
  store.createKey({ label: 'Chat', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: null, monthly: null, total: null }, expiresAt: null })
  store.close()
  return dataDir
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const { port } = server.address() as AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return port
}

/** What a buyer on this port answers when the gateway asks what it supports. */
type Answer = (secret: unknown) => { status: number; capabilities?: string[]; close?: boolean; afterMs?: number }
const OLD_BUYERS: Record<string, Answer> = {
  'one that does not keep keys apart': () => ({ status: 200, capabilities: ['free-only-routing'] }),
  'one that closes the connection after its answer': () => ({ status: 200, capabilities: [], close: true }),
  'one without the endpoint': () => ({ status: 404 }),
  'one with another control secret': () => ({ status: 401 }),
}

async function startBuyer(t: TestContext, answer: Answer): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    const { status, capabilities, close = false, afterMs = 0 } = answer(req.headers[GATEWAY_CONTROL_HEADER])
    setTimeout(() => {
      res.writeHead(status, { 'content-type': 'application/json', ...(close ? { connection: 'close' } : {}) })
      res.end(JSON.stringify({ ok: status === 200, capabilities }))
    }, afterMs).unref()
  })
  server.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  return { server, port: (server.address() as AddressInfo).port }
}

const refusal = (port: number) => (error: Error): boolean => {
  assert.match(error.message, new RegExp(`buyer on port ${port} .*gateway-key-scope.*First upgrade the buyer and restart it with the same --data-dir.*then start the gateway`))
  return true
}

test('a gateway does not start in front of a running buyer that can\'t keep its API keys apart', async (t) => {
  await Promise.all(Object.entries(OLD_BUYERS).map(async ([name, answer]) => {
    const dataDir = newDataDir(t)
    const { server, port } = await startBuyer(t, answer)
    const listenPort = await freePort()
    const options = { dataDir, configPath: join(dataDir, 'config.json'), buyerPort: port }
    await assert.rejects(startGatewayRuntime({ ...options, listenPort }).then((runtime) => runtime.stop()), refusal(port), name)
    assert.equal(await portInUse(listenPort), false, name)
    await assert.rejects(startGatewayBuyer(port, { dataDir, config: options.configPath, verbose: false }, () => {}), refusal(port), name)
    // It may be run by hand or by a service: it is left as it is.
    assert.equal(server.listening, true, name)
  }))
})

test('a gateway starts in front of a buyer that keeps its API keys apart, also one that reads the new control secret a little later', async (t) => {
  for (const refusals of [0, 3]) {
    const dataDir = newDataDir(t)
    let asked = 0
    const { port } = await startBuyer(t, (secret) => (asked++ < refusals || secret !== SECRET ? { status: 401 } : { status: 200, capabilities: ['gateway-key-scope'] }))
    const runtime = await startGatewayRuntime({ dataDir, configPath: join(dataDir, 'config.json'), listenPort: 0, buyerPort: port })
    assert.equal(await portInUse(runtime.port), true)
    await runtime.stop()
  }
})

test('a buyer the gateway starts itself is stopped again when it can\'t keep the API keys apart', async (t) => {
  const dataDir = newDataDir(t)
  const cli = join(dataDir, 'cli.cjs')
  writeFileSync(cli, `
    const { createServer } = require('node:http')
    const port = Number(process.argv[process.argv.indexOf('--port') + 1])
    createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, candidates: [], capabilities: [] })) }).listen(port, '127.0.0.1')
  `)
  const port = await freePort()
  const running = process.argv[1]!
  t.after(() => { process.argv[1] = running })
  process.argv[1] = cli
  const started = startGatewayBuyer(port, { dataDir, config: join(dataDir, 'config.json'), verbose: false }, () => {})
  await assert.rejects(started.then((buyer) => buyer?.stop()), refusal(port))
  assert.equal(await portInUse(port), false)
})

test('a slow buyer that does not keep the API keys apart is refused within the five seconds it has', async (t) => {
  const slow: Record<string, () => Answer> = {
    'slow every time': () => () => ({ status: 200, capabilities: [], afterMs: 2_000 }),
    'silent after its first answer': () => {
      let asked = 0
      return () => ({ status: 200, capabilities: [], afterMs: asked++ ? 60_000 : 0 })
    },
  }
  await Promise.all(Object.entries(slow).map(async ([name, answer]) => {
    const dataDir = newDataDir(t)
    const { port } = await startBuyer(t, answer())
    const since = performance.now()
    await assert.rejects(startGatewayRuntime({ dataDir, configPath: join(dataDir, 'config.json'), listenPort: 0, buyerPort: port }).then((runtime) => runtime.stop()), refusal(port), name)
    const took = performance.now() - since
    assert.ok(took < 6_000, `${name}: ${took.toFixed(0)} ms`)
  }))
})

test('a buyer that gives no whole answer does not keep the gateway from starting, and gets no request on a closed connection', async (t) => {
  const dataDir = newDataDir(t)
  const head = 'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n'
  const cut: Record<string, (socket: Socket) => void> = {
    'cut off': (socket) => { socket.end(`${head}{"capabilities":[`) },
    reset: (socket) => { socket.resetAndDestroy() },
  }
  for (const [name, reply] of Object.entries(cut)) {
    const server = createSocketServer((socket) => { socket.on('error', () => {}); socket.once('data', () => reply(socket)) }).listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    t.after(() => server.close())
    const { port } = server.address() as AddressInfo
    assert.equal(await probeBuyerCapabilities({ port, controlSecret: SECRET }), 'unreachable', name)
    const runtime = await startGatewayRuntime({ dataDir, configPath: join(dataDir, 'config.json'), listenPort: 0, buyerPort: port })
    await runtime.stop()
  }
  for (const capabilities of [[], ['gateway-key-scope']]) {
    const { port } = await startBuyer(t, () => ({ status: 200, capabilities, close: true }))
    assert.equal(await probeBuyerCapabilities({ port, controlSecret: SECRET }), 'unreachable')
  }
})

test('a gateway whose control secret can\'t be read closes its store', async (t) => {
  const dataDir = newDataDir(t)
  writeFileSync(join(dataDir, GATEWAY_CONTROL_SECRET_FILE), '')
  const close = t.mock.method(GatewayStore.prototype, 'close')
  await assert.rejects(startGatewayRuntime({ dataDir, configPath: join(dataDir, 'config.json'), listenPort: 0, buyerPort: 1 }), /exists but is empty/)
  assert.equal(close.mock.callCount(), 1)
})
