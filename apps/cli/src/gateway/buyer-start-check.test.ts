import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { createServer as createSocketServer, type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { DEFAULT_BUYER_IDENTITY } from '@antseed/node'
import { GATEWAY_CONTROL_HEADER, GATEWAY_CONTROL_SECRET_FILE } from '../routing-policy/policy.js'
import { probeBuyerCapabilities } from './buyer-capability-probe.js'
import { gatewayConsole } from './console.js'
import { startGatewayRuntime, type GatewayRuntime } from './runtime.js'
import { GatewayStore } from './store.js'

const SECRET = 'e'.repeat(64)

function newDataDir(t: TestContext): { dataDir: string; key: string } {
  const dataDir = mkdtempSync(join(tmpdir(), 'antseed-buyer-start-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  mkdirSync(join(dataDir, 'gateway'))
  writeFileSync(join(dataDir, GATEWAY_CONTROL_SECRET_FILE), `${SECRET}\n`)
  const store = new GatewayStore(dataDir)
  const { secret: key } = store.createKey({ label: 'Chat', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: null, monthly: null, total: null }, expiresAt: null })
  store.close()
  return { dataDir, key }
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const { port } = server.address() as AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return port
}

/** What a buyer on this port answers; `asksSupport` when the gateway asks what it supports. */
type Answer = (secret: unknown, asksSupport: boolean) => { status: number; capabilities?: string[]; close?: boolean; afterMs?: number }
const OLD_BUYERS: Record<string, Answer> = {
  'one that does not keep keys apart': () => ({ status: 200, capabilities: ['free-only-routing'] }),
  'one that closes the connection after its answer': () => ({ status: 200, capabilities: [], close: true }),
  'one without the endpoint': () => ({ status: 404 }),
  'one with another control secret': () => ({ status: 401 }),
}

async function startBuyer(t: TestContext, answer: Answer): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    const { status, capabilities, close = false, afterMs = 0 } = answer(req.headers[GATEWAY_CONTROL_HEADER], req.url!.includes('capabilitiesOnly'))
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

/** The warnings of a gateway's log about the buyer on `port`. */
const warnings = (log: readonly string[], port: number): string[] =>
  log.filter((line) => new RegExp(`WARNING: the buyer on port ${port} .*gateway-key-scope.*chat_isolation_unavailable.*upgrade the buyer and restart it with the same --data-dir`).test(line))

async function until(done: () => boolean, ms = 10_000): Promise<void> {
  for (const end = Date.now() + ms; !done() && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 20))
}

function startGateway(t: TestContext, dataDir: string, buyerPort: number, log: string[]): Promise<GatewayRuntime> {
  const configPath = join(dataDir, 'config.json')
  const onLog = (line: string): void => { log.push(line) }
  return startGatewayRuntime({
    dataDir, configPath, listenPort: 0, buyerPort, onLog, createConsole: gatewayConsole({ dataDir, configPath, publicUrl: null, log: onLog, env: {} }),
  }).then((runtime) => {
    let stopping: Promise<void> | null = null
    const stop = (): Promise<void> => (stopping ??= runtime.stop())
    t.after(stop)
    return { ...runtime, stop }
  })
}

/** What a gateway answers a health check, a read of its console and a request of each chat API. */
async function answers(gatewayPort: number, key: string): Promise<{ up: number[]; chats: unknown[] }> {
  const base = `http://127.0.0.1:${gatewayPort}`
  const up = await Promise.all(['/healthz', '/console/api/auth/config'].map(async (path) => (await fetch(base + path)).status))
  const turn = [{ role: 'user', content: 'Hi' }]
  const chats = await Promise.all(Object.entries({ '/v1/chat/completions': { messages: turn }, '/v1/messages': { messages: turn, max_tokens: 8 }, '/v1/responses': { input: turn } }).map(async ([path, body]) => {
    const response = await fetch(base + path, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-5', ...body }) })
    return [response.status, (await response.json() as { error?: { code?: string } }).error?.code]
  }))
  return { up, chats }
}
const CHATS_REFUSED = { up: [200, 200], chats: Array(3).fill([503, 'chat_isolation_unavailable']) }

test('a gateway in front of a running buyer that can\'t keep its API keys apart warns, serves its console and refuses every chat', async (t) => {
  await Promise.all(Object.entries(OLD_BUYERS).map(async ([name, answer]) => {
    const { dataDir, key } = newDataDir(t)
    const { server, port } = await startBuyer(t, answer)
    const log: string[] = []
    const runtime = await startGateway(t, dataDir, port, log)
    // One that closes the connection can't be asked for a chat: `probeBuyerCapabilities` below.
    if (name !== 'one that closes the connection after its answer') assert.deepEqual(await answers(runtime.port, key), CHATS_REFUSED, name)
    await until(() => warnings(log, port).length > 0)
    assert.equal(warnings(log, port).length, 1, `${name}: ${log.join('; ')}`)
    assert.equal(server.listening, true, name)
  }))
})

test('the start command uses an older buyer that is already running, warns and stays up', async (t) => {
  const { dataDir, key } = newDataDir(t)
  const { server, port } = await startBuyer(t, OLD_BUYERS['one that does not keep keys apart']!)
  const listenPort = await freePort()
  const cli = join(import.meta.dirname, '..', 'cli', 'index.js')
  const gateway = spawn(process.execPath, [cli, '--data-dir', dataDir, '--config', join(dataDir, 'config.json'), 'gateway', 'start', '--port', String(listenPort), '--buyer-port', String(port)], {
    env: { ...process.env, HOME: dataDir, DO_NOT_TRACK: '1', ANTSEED_NO_UPDATE_CHECK: '1' }, stdio: ['pipe', 'pipe', 'pipe'],
  })
  const ended = once(gateway, 'exit')
  t.after(() => { gateway.kill('SIGKILL') })
  let output = ''
  for (const stream of [gateway.stdout, gateway.stderr]) stream.on('data', (chunk: Buffer) => { output += chunk.toString() })
  await until(() => warnings(output.split('\n'), port).length > 0 || gateway.exitCode !== null, 30_000)
  assert.equal(gateway.exitCode, null, output)
  assert.equal(warnings(output.split('\n'), port).length, 1, output)
  assert.match(output, new RegExp(`using the buyer already running on port ${port}`))
  assert.deepEqual(await answers(listenPort, key), CHATS_REFUSED)
  gateway.kill('SIGTERM')
  await ended
  // It may be run by hand or by a service: it is left as it is.
  assert.equal(server.listening, true)
})

test('a gateway does not warn of a buyer that keeps its API keys apart, also one that reads the new control secret a little later', async (t) => {
  for (const refusals of [0, 3]) {
    const { dataDir } = newDataDir(t)
    let asked = 0
    let confirmed = 0
    const { port } = await startBuyer(t, (secret) => {
      if (asked++ < refusals || secret !== SECRET) return { status: 401 }
      confirmed += 1
      return { status: 200, capabilities: ['gateway-key-scope'] }
    })
    const log: string[] = []
    await startGateway(t, dataDir, port, log)
    await until(() => confirmed > 0)
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.deepEqual([confirmed > 0, warnings(log, port)], [true, []])
  }
})

test('a slow buyer that does not keep the API keys apart delays no start and is warned of once, and a stopped gateway warns no more', async (t) => {
  const slow: Record<string, () => Answer> = {
    'slow every time': () => (_secret, asksSupport) => ({ status: 200, capabilities: [], afterMs: asksSupport ? 2_000 : 0 }),
    'silent after its first answer': () => {
      let asked = 0
      return (_secret, asksSupport) => ({ status: 200, capabilities: [], afterMs: asksSupport && asked++ ? 60_000 : 0 })
    },
  }
  await Promise.all(Object.entries(slow).map(async ([name, answer]) => {
    const [kept, stopped] = [[], []] as [string[], string[]]
    const since = performance.now()
    for (const log of [kept, stopped]) {
      const { port } = await startBuyer(t, answer())
      const runtime = await startGateway(t, newDataDir(t).dataDir, port, log)
      assert.equal((await fetch(`http://127.0.0.1:${runtime.port}/healthz`)).status, 200, name)
      if (log === stopped) await runtime.stop()
    }
    const isWarning = (line: string): boolean => line.includes('gateway-key-scope')
    await until(() => kept.some(isWarning))
    const took = performance.now() - since
    assert.ok(took < 8_000, `${name}: ${took.toFixed(0)} ms`)
    await new Promise((resolve) => setTimeout(resolve, 6_000 - Math.min(6_000, took)))
    assert.deepEqual([kept.filter(isWarning).length, stopped.filter(isWarning).length], [1, 0], name)
  }))
})

test('a buyer that gives no whole answer does not keep the gateway from starting, and gets no request on a closed connection', async (t) => {
  const { dataDir } = newDataDir(t)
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
  const { dataDir } = newDataDir(t)
  writeFileSync(join(dataDir, GATEWAY_CONTROL_SECRET_FILE), '')
  const close = t.mock.method(GatewayStore.prototype, 'close')
  await assert.rejects(startGatewayRuntime({ dataDir, configPath: join(dataDir, 'config.json'), listenPort: 0, buyerPort: 1 }), /exists but is empty/)
  assert.equal(close.mock.callCount(), 1)
})
