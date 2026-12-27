import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DEFAULT_BUYER_IDENTITY } from '@antseed/node'
import { Interface } from 'ethers'
import { startGatewayRuntime } from './runtime.js'
import { GatewayStore } from './store.js'
import { videoJobKey, videoReservationKey } from './video-jobs.js'

const VIDEO_CREATE_PATH = '/api/v1/video/queue'

function runtimeOptions(dataDir: string, listenPort = 0) {
  // Nothing listens on the buyer port: the spend feed and buyer calls just fail.
  return { dataDir, configPath: join(dataDir, 'config.json'), listenPort, buyerPort: 1 }
}

test('a gateway restarted after a crash recovers an accepted video at its logged price and ends the old run\'s requests', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'antseed-gateway-restart-'))
  try {
    // What a gateway left when it stopped between the buyer accepting a video and storing the job's commitment:
    // the create's reservation (the whole $1 room), the create logged with its job and the buyer's $0.40 price,
    // and a chat request still in flight.
    const crashed = new GatewayStore(dataDir)
    const { key } = crashed.createKey({ label: 'Video', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: 1_000_000, monthly: null, total: null }, expiresAt: null })
    const startedAt = Date.now() - 60_000
    crashed.startRequest({ tag: 'old-chat', keyId: key.id, buyerIdentity: key.buyerIdentity, method: 'POST', path: '/v1/chat/completions', model: 'm', startedAt })
    crashed.startRequest({ tag: 'old-create', keyId: key.id, buyerIdentity: key.buyerIdentity, method: 'POST', path: VIDEO_CREATE_PATH, model: 'seedance', startedAt, video: { action: 'create', jobId: null } })
    crashed.recordRequestOutcome('old-create', { videoJobId: 'job-1', videoPriceUsdc: 400_000 })
    crashed.saveVideoCommitment({
      job: videoReservationKey('old-create'), keyId: key.id, memberId: key.ownerMemberId, workspaceId: key.workspaceId,
      amountUsdc: 1_000_000, expiresAt: Date.now() + 86_400_000, deliveredAt: null,
    })
    crashed.close()

    const runtime = await startGatewayRuntime(runtimeOptions(dataDir))
    try {
      const commitments = runtime.store.listVideoCommitments(Date.now())
      assert.deepEqual(commitments.map(({ job, amountUsdc }) => ({ job, amountUsdc })), [{ job: videoJobKey('venice-video', 'job-1'), amountUsdc: 400_000 }],
        'the reservation became the job, at the price the buyer reported')
      const rows = runtime.store.database.prepare('SELECT tag, status, error_code, finished_at IS NOT NULL AS finished FROM gateway_requests ORDER BY tag').all()
      assert.deepEqual(rows, [
        { tag: 'old-chat', status: 499, error_code: 'gateway_restarted', finished: 1 },
        { tag: 'old-create', status: 499, error_code: 'gateway_restarted', finished: 1 },
      ])
    } finally {
      await runtime.stop()
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('a gateway that cannot take its port leaves the running gateway\'s requests in flight', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'antseed-gateway-restart-'))
  try {
    const seed = new GatewayStore(dataDir)
    const { key } = seed.createKey({ label: 'Chat', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: 1_000_000, monthly: null, total: null }, expiresAt: null })
    seed.close()
    const running = await startGatewayRuntime(runtimeOptions(dataDir))
    try {
      // A request the running gateway has in flight, started before the second one starts.
      running.store.startRequest({ tag: 'live', keyId: key.id, buyerIdentity: key.buyerIdentity, method: 'POST', path: '/v1/chat/completions', model: 'm', startedAt: Date.now() - 1_000 })
      await assert.rejects(startGatewayRuntime(runtimeOptions(dataDir, running.port)), /EADDRINUSE/)
      const row = running.store.database.prepare("SELECT status, finished_at FROM gateway_requests WHERE tag = 'live'").get()
      assert.deepEqual(row, { status: null, finished_at: null }, 'still in flight')
    } finally {
      await running.stop()
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('the startup sweep reads only unfinished requests, not the whole request log', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'antseed-gateway-restart-'))
  const store = new GatewayStore(dataDir)
  try {
    const { key } = store.createKey({ label: 'Chat', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: null, monthly: null, total: null }, expiresAt: null })
    const startedAt = Date.now() - 60_000
    for (let i = 0; i < 1_000; i += 1) {
      store.startRequest({ tag: `done-${i}`, keyId: key.id, buyerIdentity: key.buyerIdentity, method: 'POST', path: '/v1/chat/completions', model: 'm', startedAt: startedAt + i })
      store.finishRequest(`done-${i}`, { status: 200, buyerRequestId: null })
    }
    store.startRequest({ tag: 'open', keyId: key.id, buyerIdentity: key.buyerIdentity, method: 'POST', path: '/v1/chat/completions', model: 'm', startedAt })
    // The statement the sweep runs, and how SQLite reads it: the time index would read all 1,001 rows.
    const db = store.database
    const prepare = db.prepare.bind(db)
    const prepared: string[] = []
    db.prepare = ((sql: string) => { prepared.push(sql); return prepare(sql) }) as typeof db.prepare
    assert.equal(store.finishAbandonedRequests(Date.now()), 1)
    db.prepare = prepare
    const sweep = prepared.find((sql) => sql.includes("'gateway_restarted'"))
    assert.ok(sweep)
    const plan = (prepare(`EXPLAIN QUERY PLAN ${sweep}`).all(Date.now(), Date.now()) as Array<{ detail: string }>).map((step) => step.detail).join(' | ')
    assert.match(plan, /USING INDEX gateway_requests_unfinished/)
  } finally {
    store.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('a restarted gateway reads an owed top-up from the chain it is set to now, not from the balance the buyer remembers', { timeout: 10_000 }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'antseed-gateway-restart-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const serve = async (answer: (path: string, body: any) => unknown) => {
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const body = Buffer.concat(chunks).toString()
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer(new URL(req.url ?? '/', 'http://x').pathname, body ? JSON.parse(body) : null)))
    }).listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => { server.closeAllConnections(); server.close() })
    return (server.address() as AddressInfo).port
  }
  const chain = new Interface([
    'function balanceOf(address) view returns (uint256)',
    'function getBuyerBalance(address) view returns (uint256, uint256, uint256)',
    'function aggregate3((address target, bool allowFailure, bytes callData)[]) payable returns ((bool success, bytes returnData)[])',
  ])
  const deposits = `0x${'2'.repeat(40)}`
  const call = (target: string, data: string): string => {
    const view = chain.getFunction(data.slice(0, 10))!
    if (view.name === 'balanceOf') return chain.encodeFunctionResult(view, [30_000_000n])
    if (view.name === 'getBuyerBalance') return chain.encodeFunctionResult(view, [target.toLowerCase() === deposits ? 0n : 500_000_000n, 0n, 0n])
    return chain.encodeFunctionResult(view, [chain.decodeFunctionData(view, data)[0].map((entry: { target: string; callData: string }) => [true, call(entry.target, entry.callData)])])
  }
  const rpc = await serve((_path, body) => ({ jsonrpc: '2.0', id: body.id, result: body.method === 'eth_call' ? call(body.params[0].to, body.params[0].data) : '0x2105' }))
  const address = `0x${'1'.repeat(40)}`
  const useChainAt = (port: number) => writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ payments: { crypto: { chainId: 'base-mainnet', rpcUrl: `http://127.0.0.1:${port}`, depositsContractAddress: deposits } } }))
  const buyerPort = await serve((path) => {
    // Another endpoint is saved while the gateway runs.
    if (path === '/_antseed/balances') useChainAt(rpc)
    return ({
      '/_antseed/balances': { address, available: '0.000000', reserved: '0.000000', walletUsdc: '0.000000' },
      '/_antseed/channels': { channels: [] },
      '/_antseed/buyer-identities': { identities: [{ name: DEFAULT_BUYER_IDENTITY, address }] },
    })[path] ?? {}
  })
  let received = (_topup: unknown) => {}
  const topup = new Promise((resolve) => { received = resolve })
  const hook = await serve((_path, body) => { received(body.data.suggested_topup_usd); return {} })

  // Out of credits an hour ago with the wallet unread; a repeat is due.
  const seed = new GatewayStore(dataDir, () => Date.now() - 60 * 60_000)
  seed.createKey({ label: 'App', limits: { daily: null, monthly: null, total: null }, expiresAt: null })
  const workspaceId = seed.defaultWorkspace().id
  seed.createAlertDestination({ workspaceId, kind: 'webhook', label: 'Ops', target: `http://127.0.0.1:${hook}`, secret: 'whsec_test', events: ['balance'], enabled: true })
  seed.setAlertSettings(workspaceId, { lowBalanceUsdc: 100_000_000, topupTargetUsdc: null, limitWarnPercent: null, repeatMinutes: 30 })
  for (const incident of ['balance.empty', 'balance.empty:topup_owed']) seed.openAlertIncident(workspaceId, incident)
  seed.touchAlertIncident(workspaceId, 'balance.empty')
  seed.close()
  useChainAt(1)

  const runtime = await startGatewayRuntime({ ...runtimeOptions(dataDir), buyerPort })
  t.after(() => runtime.stop())
  assert.equal(await topup, '70.000000')
})
