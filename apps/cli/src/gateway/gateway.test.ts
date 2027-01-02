import assert from 'node:assert/strict'
import * as http from 'node:http'
import { connect } from 'node:net'
import { test } from 'node:test'
import { SPEND_ATTRIBUTION_HEADER, SpendAttributionFeed } from '../proxy/spend-attribution.js'
import { GatewayAccounting, videoJobKey } from './accounting.js'
import { generateApiKey } from './keys.js'
import { keysUsage } from './key-savings.js'
import { findLimitBreach, periodResetsAt, periodStart } from './limits.js'
import { formatUsdc, parseUsdToUsdc, usdcToDecimalString } from './money.js'
import { retailTokenCostUsd } from '@antseed/node/retail-prices'
import { canonicalModelKey } from '@antseed/node'
import { GatewayServer, workspaceOutOfCreditsBody, type GatewayServerOptions, type GatewayTopupOptions } from './server.js'
import { SpendFeedPoller } from './spend-feed.js'
import { DEFAULT_BUYER_IDENTITY, MAX_TRANSFER_SIGNATURE_BYTES } from '@antseed/node'
import { BUYER_IDENTITY_HEADER } from '../proxy/request-utils.js'
import { GatewayStore } from './store.js'
import { liveBuyerIdentityAddress } from './runtime.js'
import { Wallet, keccak256, recoverAddress } from 'ethers'
import { randomBytes } from 'node:crypto'
import { tempDataDir } from './console-api/test-support.js'
import {
  X402Facilitator,
  decodeHeaderJson,
  encodeHeaderJson,
  type ContractSignatureCheck,
  type PaymentPayload,
  type PaymentRequired,
  type SettlementResponse,
  type X402Asset,
} from './x402.js'
import { facilitatorSettler, NetworkTopupSettlement, type TopupSettler } from './topup-settlement.js'
import type { TopupChain, TopupChainOutcome, TopupPaymentOnChain } from './topup-chain.js'

const NO_LIMITS = { daily: null, monthly: null, total: null }

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as { port: number }).port
}

/** Sends the request as written, for Host lines no HTTP client sends; resolves to the answer's status line. */
async function rawStatusLine(port: number, lines: string[]): Promise<string> {
  const answer = await new Promise<string>((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.end(`${lines.join('\r\n')}\r\n\r\n`))
    let received = ''
    socket.on('data', (chunk) => { received += String(chunk) }).on('end', () => resolve(received)).on('error', reject)
  })
  return answer.split('\r\n')[0]!
}

/** Resolves once `check` holds; fails after `timeoutMs`. */
async function waitFor(check: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function request(port: number, path: string, options: { method?: string; key?: string; body?: string; headers?: http.OutgoingHttpHeaders } = {}) {
  return new Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path,
      method: options.method ?? 'GET',
      headers: {
        ...(options.key ? { authorization: `Bearer ${options.key}`, 'content-type': 'application/json' } : {}),
        ...options.headers,
      },
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end(options.body)
  })
}

const BUYER_OUT_OF_CREDITS = 'You are out of Antseed credits for this request. Add funds in Antseed Desktop or your gateway console, or run "antseed buyer deposit" in the CLI to show your funding address, then retry. Free sellers need no funds: pin one as <peerId>@<model>.'
const OPENAI_OUT_OF_CREDITS = { error: { type: 'api_error', code: 'antseed_buyer_fault', message: BUYER_OUT_OF_CREDITS, param: 'insufficient_deposits' } }
const ANTHROPIC_OUT_OF_CREDITS = { type: 'error', error: { type: 'antseed_buyer_fault', message: `${BUYER_OUT_OF_CREDITS} (insufficient_deposits)` } }

/**
 * Stand-in for `antseed buyer start`: answers API routes, records the tag the
 * gateway attaches, and serves the attributed-spend feed for tagged requests.
 */
async function fakeBuyer(options: { costUsdc?: number; spendFeed?: boolean; reportIdentity?: string; outOfCredits?: boolean; answer?: { status: number; headers: Record<string, string>; body: string } } = {}) {
  const feed = new SpendAttributionFeed()
  const captured: Array<{ url: string; auth?: string; source?: string; tag?: string; identity?: string; headers: http.IncomingHttpHeaders }> = []
  let requestCounter = 0
  const server = http.createServer((req, res) => {
    if (req.url?.startsWith('/_antseed/attributed-spend')) {
      if (options.spendFeed === false) {
        res.writeHead(404).end()
        return
      }
      const after = Number(new URL(req.url, 'http://localhost').searchParams.get('after') ?? '0')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, ...feed.page(after) }))
      return
    }
    req.resume()
    req.on('end', () => {
      const tag = req.headers[SPEND_ATTRIBUTION_HEADER] as string | undefined
      const identity = req.headers[BUYER_IDENTITY_HEADER] as string | undefined
      captured.push({
        identity,
        url: req.url ?? '',
        auth: req.headers.authorization,
        source: req.headers['x-antseed-system-proxy-source'] as string | undefined,
        tag,
        headers: req.headers,
      })
      const requestId = `req-${++requestCounter}`
      if (tag && options.costUsdc) {
        feed.track(requestId, tag)
        feed.record({
          requestId,
          buyerIdentity: options.reportIdentity ?? identity ?? DEFAULT_BUYER_IDENTITY,
          sellerPeerId: 'seller',
          amountUsdc: String(options.costUsdc),
          inputTokens: '100',
          cachedInputTokens: '0',
          outputTokens: '20',
          outputImages: '0',
        })
      }
      if (req.url?.endsWith('/video/retrieve')) {
        // A finished video: the MP4 streams back, with no usage in it.
        res.writeHead(200, { 'content-type': 'video/mp4', 'x-antseed-request-id': requestId, 'x-antseed-peer-id': 'seller' })
        res.end(Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), randomBytes(4096)]))
        return
      }
      if (options.answer) {
        res.writeHead(options.answer.status, { ...options.answer.headers, 'x-antseed-request-id': requestId })
        res.end(options.answer.body)
        return
      }
      if (req.url === '/v1/audio/speech') {
        // Speech: the audio file comes back as it is, with no usage in it.
        res.writeHead(200, { 'content-type': 'audio/mpeg', 'x-antseed-request-id': requestId, 'x-antseed-peer-id': 'seller' })
        res.end(Buffer.from('ID3-speech-audio'))
        return
      }
      if (options.outOfCredits) {
        // What the buyer answers when the wallet has no credits for a paid seller.
        res.writeHead(402, { 'content-type': 'application/json', 'x-antseed-request-id': requestId })
        res.end(JSON.stringify(req.url === '/v1/messages' ? ANTHROPIC_OUT_OF_CREDITS : OPENAI_OUT_OF_CREDITS))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json', 'x-antseed-request-id': requestId })
      res.end(JSON.stringify(req.url?.endsWith('/video/queue') ? { queue_id: 'job-1' } : { ok: true }))
    })
  })
  const port = await listen(server)
  return { port, captured, close: () => new Promise<void>((resolve) => server.close(() => { feed.close(); resolve() })) }
}

const TEST_IDENTITY_ADDRESS = async (name: string): Promise<string | null> => (name === 'team-a' ? '0x00000000000000000000000000000000000000aa' : null)

async function startGateway(
  store: GatewayStore,
  buyerPort: number,
  holdUsdc = 300_000,
  topup: GatewayTopupOptions | null = null,
  settleGraceMs = 50,
  identityAddress: (name: string) => Promise<string | null> = TEST_IDENTITY_ADDRESS,
  extra: Partial<GatewayServerOptions> = {},
) {
  const accounting = new GatewayAccounting(store, { holdUsdc, settleGraceMs })
  const feed = new SpendFeedPoller({
    buyerPort,
    onPage: (page) => { accounting.ingest(page.bootId, page.events) },
    intervalMs: 60_000,
  })
  const logs: string[] = []
  const server = new GatewayServer({
    store,
    accounting,
    buyerPort,
    topup,
    identityAddress,
    spendFeedState: () => feed.state,
    refreshSpendFeed: () => feed.pollOnce(),
    buyerHasCapability: (name) => feed.hasCapability(name),
    onLog: (message) => logs.push(message),
    ...extra,
  })
  const port = await server.start()
  return {
    port,
    logs,
    feed,
    accounting,
    stop: async () => {
      await server.stop()
      accounting.dispose()
    },
  }
}

test('money parses and formats USD amounts as USDC base units', () => {
  assert.equal(parseUsdToUsdc('5'), 5_000_000)
  assert.equal(parseUsdToUsdc('$0.25'), 250_000)
  assert.equal(parseUsdToUsdc('12.000001'), 12_000_001)
  assert.throws(() => parseUsdToUsdc('-1'))
  assert.throws(() => parseUsdToUsdc('1.0000001'))
  assert.equal(usdcToDecimalString(1_500_000), '1.500000')
  assert.equal(formatUsdc(1_500_000), '$1.50')
  assert.equal(formatUsdc(1_234), '$0.0012')
})

test('limits use UTC calendar periods and count in-flight holds', () => {
  const now = Date.UTC(2026, 9, 6, 15, 30)
  assert.equal(periodStart('daily', now), Date.UTC(2026, 9, 6))
  assert.equal(periodStart('monthly', now), Date.UTC(2026, 9, 1))
  assert.equal(periodResetsAt('monthly', now), Date.UTC(2026, 10, 1))
  assert.equal(periodResetsAt('total', now), null)

  const limits = { daily: 1_000_000, monthly: null, total: 5_000_000 }
  assert.equal(findLimitBreach(limits, { daily: 600_000, monthly: 600_000, total: 600_000 }, 300_000, now), null)
  const breach = findLimitBreach(limits, { daily: 600_000, monthly: 600_000, total: 600_000 }, 400_000, now)
  assert.equal(breach?.period, 'daily')
  assert.equal(breach?.resetsAt, Date.UTC(2026, 9, 7))
})

test('store keeps keys hashed, syncs the tunnel env key, and records ledger entries idempotently', () => {
  const { store, cleanup } = tempDataDir()
  try {
    const { key, secret } = store.createKey({ label: 'Alice', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
    assert.equal(store.findKeyBySecret(secret)?.id, key.id)
    assert.equal(store.findKeyBySecret(`${secret}x`), null)
    assert.ok(!JSON.stringify(store.listKeys()).includes(secret))

    const envKey = store.syncEnvironmentKey('antseed_legacy_tunnel_key_1')
    assert.equal(envKey.source, 'tunnel-env')
    assert.equal(store.syncEnvironmentKey('antseed_rotated_tunnel_key_2').id, envKey.id)
    assert.equal(store.findKeyBySecret('antseed_legacy_tunnel_key_1'), null)
    assert.equal(store.findKeyBySecret('antseed_rotated_tunnel_key_2')?.id, envKey.id)
    assert.equal(store.retireEnvironmentKey()?.status, 'revoked')
    assert.equal(store.retireEnvironmentKey(), null)
    assert.equal(store.getKey(key.id)?.status, 'active')
    assert.equal(store.syncEnvironmentKey('antseed_rotated_tunnel_key_2').status, 'active')

    const entry = {
      kind: 'spend' as const,
      keyId: key.id,
      buyerIdentity: DEFAULT_BUYER_IDENTITY,
      amountUsdc: 250_000,
      externalRef: 'spend:default:boot:1',
      createdAt: Date.now(),
    }
    assert.equal(store.recordLedgerEntry(entry), true)
    assert.equal(store.recordLedgerEntry(entry), false)
    assert.equal(store.recordLedgerEntry({ ...entry, kind: 'credit', amountUsdc: 1_000_000, externalRef: 'credit:test' }), true)
    assert.deepEqual(store.periodSpend(key.id), { daily: 250_000, monthly: 250_000, total: 250_000 })
    const stats = store.usageStats(key.id)
    assert.equal(stats.spentUsdc, 250_000)
    assert.equal(stats.creditedUsdc, 1_000_000)

    store.revokeKey(key.id)
    assert.equal(store.getKey(key.id)?.status, 'revoked')
    assert.equal(store.countActiveKeys(), 1)
  } finally {
    cleanup()
  }
})

test('gateway answers /healthz without a key and without logging a rejected sign-in', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer({ costUsdc: 0 })
  const gateway = await startGateway(store, buyer.port)
  try {
    const health = await request(gateway.port, '/healthz')
    assert.equal(health.status, 200)
    assert.deepEqual(JSON.parse(health.body), { status: 'ok' })
    assert.equal(gateway.logs.some((line) => line.includes('rejected')), false)
    assert.equal((await request(gateway.port, '/v1/models')).status, 401)
    assert.equal(gateway.logs.some((line) => line.includes('rejected authentication')), true)
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('a loopback gateway refuses another hostname before the console, the key check and the buyer', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer({ costUsdc: 0 })
  const { secret } = store.createKey({ label: 'Owner', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
  const consoleHosts: Array<string | undefined> = []
  const gateway = await startGateway(store, buyer.port, 300_000, null, 50, TEST_IDENTITY_ADDRESS, {
    console: { handle: async (req, res) => { consoleHosts.push(req.headers.host); res.end('console'); return true } },
  })
  const paid = (headers: http.OutgoingHttpHeaders) => request(gateway.port, '/v1/responses', { method: 'POST', key: secret, body: '{}', headers })
  try {
    for (const host of ['evil.example', `evil.example:${gateway.port}`, `localhost.evil.example:${gateway.port}`, '127.0.0.1.evil.example', 'evil.example/.localhost',
      'evil.example@.localhost', 'evil.example?.localhost', 'evil.example#.localhost', '[localhost]', '[127.0.0.1]', '127.0.0.999', 'a..localhost',
      'localhost:abc', 'localhost:0', 'localhost:00', 'localhost:70000']) {
      const refused = await paid({ host })
      assert.equal(refused.status, 403, host)
      assert.equal(JSON.parse(refused.body).error.code, 'invalid_host')
      assert.equal((await request(gateway.port, '/v1/models', { headers: { host } })).status, 403, host)
      assert.equal((await request(gateway.port, '/console/', { headers: { host } })).status, 403, host)
    }
    assert.match(await rawStatusLine(gateway.port, ['GET /console/ HTTP/1.1', 'Host: localhost', 'Host: evil.example', 'Connection: close']), / 403 /)
    assert.match(await rawStatusLine(gateway.port, ['GET /console/ HTTP/1.0']), / 403 /)
    assert.match(await rawStatusLine(gateway.port, ['GET /console/ HTTP/1.1', 'Host:', 'Connection: close']), / 403 /)
    // Probes may use any name: the answer is a constant.
    assert.equal((await request(gateway.port, '/healthz', { headers: { host: 'evil.example' } })).status, 200)
    assert.deepEqual(consoleHosts, [])
    assert.equal(buyer.captured.length, 0)

    const accepted = [`127.0.0.1:${gateway.port}`, `localhost:${gateway.port}`, 'localhost:08377', 'App.localhost', `[::1]:${gateway.port}`, '192.168.1.20:8379']
    for (const host of accepted) {
      assert.equal((await paid({ host })).status, 200, host)
      assert.equal((await request(gateway.port, '/console/', { headers: { host } })).status, 200, host)
    }
    assert.equal(buyer.captured.length, accepted.length)
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('a loopback gateway answers the hostnames it is served under and still no other', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer({ costUsdc: 0 })
  const { secret } = store.createKey({ label: 'Owner', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
  let published: string[] = []
  const gateway = await startGateway(store, buyer.port, 300_000, null, 50, TEST_IDENTITY_ADDRESS, { allowedHosts: ['gateway.example.com'] })
  const tunnel = await startGateway(store, buyer.port, 300_000, null, 50, TEST_IDENTITY_ADDRESS, { allowedHosts: () => published })
  const status = async (port: number, host: string) =>
    (await request(port, '/v1/responses', { method: 'POST', key: secret, body: '{}', headers: { host } })).status
  try {
    for (const host of ['gateway.example.com', 'Gateway.Example.com:443', 'gateway.example.com:08379', 'localhost', `127.0.0.1:${gateway.port}`]) assert.equal(await status(gateway.port, host), 200, host)
    for (const host of ['evil.example', 'a.gateway.example.com', 'gateway.example.com.evil.example', 'gateway.example.com@evil.example', 'gateway.example.com:0']) {
      assert.equal(await status(gateway.port, host), 403, host)
    }
    for (const second of ['gateway.example.com', 'evil.example']) {
      assert.match(await rawStatusLine(gateway.port, ['GET /v1/models HTTP/1.1', 'Host: gateway.example.com', `Host: ${second}`, 'Connection: close']), / 403 /)
    }
    assert.match(await rawStatusLine(gateway.port, ['GET /v1/models HTTP/1.0']), / 403 /)

    // A tunnel whose hostname is known only once it is up.
    assert.equal(await status(tunnel.port, 'random.example.dev'), 403)
    published = ['random.example.dev']
    assert.equal(await status(tunnel.port, 'random.example.dev'), 200)
    assert.equal(await status(tunnel.port, 'evil.example'), 403)
  } finally {
    await gateway.stop()
    await tunnel.stop()
    await buyer.close()
    cleanup()
  }
})

test('the Host check follows the bound address, however the listen host spells it', async (t) => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer({ costUsdc: 0 })
  store.createKey({ label: 'Owner', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
  const status = (hostname: string, port: number) => new Promise<number | undefined>((resolve, reject) => {
    http.get({ hostname, port, path: '/v1/models', headers: { host: 'gateway.example.com' } }, (res) => {
      res.resume()
      resolve(res.statusCode)
    }).on('error', reject)
  })
  try {
    // 403: refused by its Host. 401: reached the key check.
    for (const [listenHost, connectTo, expected] of [
      ['0:0:0:0:0:0:0:1', '::1', 403],
      ['::ffff:7f00:1', '127.0.0.1', 403],
      ['localhost', 'localhost', 403],
      ['0.0.0.0', '127.0.0.1', 401],
    ] as const) {
      let gateway: Awaited<ReturnType<typeof startGateway>>
      try {
        gateway = await startGateway(store, buyer.port, 300_000, null, 50, TEST_IDENTITY_ADDRESS, { listenHost })
      } catch (error) {
        if (!['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
        t.diagnostic(`${listenHost}: no IPv6 on this machine`)
        continue
      }
      try {
        assert.equal(await status(connectTo, gateway.port), expected, listenHost)
      } finally {
        await gateway.stop()
      }
    }
  } finally {
    await buyer.close()
    cleanup()
  }
})

test('gateway pays with the key\'s buyer identity and ignores the client\'s choice', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer({ costUsdc: 100_000 })
  const team = store.createKey({ label: 'Team', buyerIdentity: 'team-a', limits: { daily: 5_000_000, monthly: null, total: null }, expiresAt: null })
  const owner = store.createKey({ label: 'Owner', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
  const gateway = await startGateway(store, buyer.port)
  try {
    const spoof = { [BUYER_IDENTITY_HEADER]: 'someone-else' }
    assert.equal((await request(gateway.port, '/v1/responses', { method: 'POST', key: team.secret, body: '{}', headers: spoof })).status, 200)
    assert.equal((await request(gateway.port, '/v1/responses', { method: 'POST', key: owner.secret, body: '{}', headers: spoof })).status, 200)
    assert.deepEqual(buyer.captured.map((entry) => entry.identity), ['team-a', undefined])

    await gateway.feed.pollOnce()
    assert.equal(store.periodSpend(team.key.id).total, 100_000)
    assert.equal(store.periodSpend(owner.key.id).total, 100_000)

    const info = JSON.parse((await request(gateway.port, '/v1/key', { key: team.secret })).body).data
    assert.equal(info.buyer_address, '0x00000000000000000000000000000000000000aa')
    // No balance reader wired: the field is there, and says it doesn't know.
    assert.equal(info.balance, null)
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('GET /v1/key reports the balance of the wallet that pays for the key', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer()
  const team = store.createKey({ label: 'Team', buyerIdentity: 'team-a', limits: NO_LIMITS, expiresAt: null })
  const asked: string[] = []
  const gateway = await startGateway(store, buyer.port, 300_000, null, 50, TEST_IDENTITY_ADDRESS, {
    identityBalance: async (name) => {
      asked.push(name)
      return { available: '12.500000', reserved: '0.250000', pending: '0.100000', wallet: '2.000000', creditLimit: '100.000000', operator: null, stale: false }
    },
  })
  try {
    const info = JSON.parse((await request(gateway.port, '/v1/key', { key: team.secret })).body).data
    assert.deepEqual(info.balance, {
      available_usd: '12.500000', reserved_usd: '0.250000', pending_usd: '0.100000',
      wallet_usd: '2.000000', credit_limit_usd: '100.000000', operator: null, stale: false,
    })
    assert.deepEqual(asked, ['team-a'])
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('GET /v1/key/rewards reports the paying wallet\'s rewards, and null when they can\'t be read', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer()
  const team = store.createKey({ label: 'Team', buyerIdentity: 'team-a', limits: NO_LIMITS, expiresAt: null })
  const other = store.createKey({ label: 'Other', buyerIdentity: 'team-b', limits: NO_LIMITS, expiresAt: null })
  const asked: string[] = []
  const gateway = await startGateway(store, buyer.port, 300_000, null, 50, TEST_IDENTITY_ADDRESS, {
    walletRewards: async (address) => {
      asked.push(address)
      return { available: true, pendingAnts: '3.5', currentEpoch: 12, transfersEnabled: false }
    },
  })
  try {
    const info = JSON.parse((await request(gateway.port, '/v1/key/rewards', { key: team.secret })).body).data
    assert.deepEqual(info, { available: true, address: '0x00000000000000000000000000000000000000aa', pending_ants: '3.5', current_epoch: 12, transfers_enabled: false })
    assert.deepEqual(asked, ['0x00000000000000000000000000000000000000aa'])
    // A wallet with no known address has no rewards to read.
    assert.equal(JSON.parse((await request(gateway.port, '/v1/key/rewards', { key: other.secret })).body).data, null)
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('GET /v1/key/savings compares the key\'s own requests with retail prices', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer({ costUsdc: 100_000 })
  const team = store.createKey({ label: 'Team', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
  const other = store.createKey({ label: 'Other', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
  const price = { input: 10, output: 30, cachedInput: null }
  let prices: Map<string, typeof price> | null = new Map([[canonicalModelKey('example-model'), price]])
  const gateway = await startGateway(store, buyer.port, 300_000, null, 50, TEST_IDENTITY_ADDRESS, { retailPrices: async () => prices })
  try {
    const body = JSON.stringify({ model: 'example-model', messages: [] })
    for (let i = 0; i < 2; i++) assert.equal((await request(gateway.port, '/v1/chat/completions', { method: 'POST', key: team.secret, body })).status, 200)
    assert.equal((await request(gateway.port, '/v1/chat/completions', { method: 'POST', key: other.secret, body })).status, 200)
    await gateway.feed.pollOnce()

    const savings = JSON.parse((await request(gateway.port, '/v1/key/savings', { key: team.secret })).body).data
    const retail = 2 * retailTokenCostUsd(100, 0, 20, price)
    assert.equal(savings.matched_requests, 2)
    assert.equal(savings.paid_usd, 0.2)
    assert.equal(savings.retail_usd, Math.round(retail * 10_000) / 10_000)
    assert.equal(savings.saved_usd, Math.round(Math.max(0, retail - 0.2) * 10_000) / 10_000)

    prices = null
    assert.equal(JSON.parse((await request(gateway.port, '/v1/key/savings', { key: team.secret })).body).data, null)

    // The owner's view keeps a retired key's history: revoked, its own secret can't read it.
    const current = new Map([[canonicalModelKey('example-model'), price]])
    store.revokeKey(team.key.id)
    assert.equal((await request(gateway.port, '/v1/key', { key: team.secret })).status, 401)
    const both = keysUsage(store, [team.key.id, other.key.id, 'key_unknown'], current)
    assert.equal(both.requests, 3)
    assert.equal(both.spent_usd, '0.300000')
    assert.equal(both.savings?.matched_requests, 3)
    assert.equal(both.savings?.paid_usd, 0.3)
    assert.equal(keysUsage(store, [team.key.id], null).savings, null)
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('gateway never forwards the verifier\'s request-id or preimage-capture headers', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer()
  const { secret } = store.createKey({ label: 'Team', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
  const gateway = await startGateway(store, buyer.port)
  try {
    const headers = {
      'x-antseed-request-id': '6b0c5a52-5b8f-4b44-9a43-1e4f4f6f2a11',
      'x-antseed-capture-response-auth-preimages': '1',
    }
    assert.equal((await request(gateway.port, '/v1/responses', { method: 'POST', key: secret, body: '{}', headers })).status, 200)
    assert.equal(buyer.captured.length, 1)
    assert.equal(buyer.captured[0]!.headers['x-antseed-request-id'], undefined)
    assert.equal(buyer.captured[0]!.headers['x-antseed-capture-response-auth-preimages'], undefined)
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('spend signed by a different identity than the key\'s is not booked to the key', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer({ costUsdc: 100_000, reportIdentity: 'other' })
  const team = store.createKey({ label: 'Team', buyerIdentity: 'team-a', limits: NO_LIMITS, expiresAt: null })
  const gateway = await startGateway(store, buyer.port)
  try {
    assert.equal((await request(gateway.port, '/v1/responses', { method: 'POST', key: team.secret, body: '{}' })).status, 200)
    await gateway.feed.pollOnce()
    assert.equal(store.periodSpend(team.key.id).total, 0)
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('spend attribution feed reports only tagged requests and pages by cursor', (context) => {
  const feed = new SpendAttributionFeed(() => 1000)
  context.after(() => feed.close())
  feed.track('req-1', 'gw_a')
  const spend = { sellerPeerId: 's', amountUsdc: '10', inputTokens: '1', cachedInputTokens: '0', outputTokens: '1', outputImages: '0' }
  feed.record({ ...spend, requestId: 'req-1' })
  feed.record({ ...spend, requestId: 'req-untagged' })
  feed.record({ ...spend, requestId: 'req-1', amountUsdc: '5' })
  const first = feed.page(0)
  assert.deepEqual(first.events.map((event) => [event.seq, event.tag, event.amountUsdc]), [[1, 'gw_a', '10'], [2, 'gw_a', '5']])
  assert.equal(first.cursor, 2)
  assert.deepEqual(feed.page(first.cursor).events, [])
  assert.equal(feed.page(first.cursor).cursor, 2)
})

test('spend signed without a request id goes to the latest tag on that seller', (context) => {
  const feed = new SpendAttributionFeed()
  context.after(() => feed.close())
  feed.track('req-1', 'gw_a')
  const spend = { sellerPeerId: 's', amountUsdc: '10', inputTokens: '0', cachedInputTokens: '0', outputTokens: '0', outputImages: '0' }
  feed.record({ ...spend, requestId: null })
  feed.record({ ...spend, requestId: 'req-1' })
  feed.record({ ...spend, requestId: null, amountUsdc: '7' })
  feed.record({ ...spend, requestId: null, sellerPeerId: 'other' })
  assert.deepEqual(feed.page(0).events.map((event) => [event.tag, event.amountUsdc]), [['gw_a', '10'], ['gw_a', '7']])
})

test('spend without a request id is shared among the tags that used the seller lately, by their spend', (context) => {
  let now = 0
  const feed = new SpendAttributionFeed(() => now)
  context.after(() => feed.close())
  feed.track('req-a', 'gw_a')
  feed.track('req-b', 'gw_b')
  const spend = { sellerPeerId: 's', amountUsdc: '10', inputTokens: '0', cachedInputTokens: '0', outputTokens: '0', outputImages: '0' }
  feed.record({ ...spend, requestId: 'req-a', amountUsdc: '300' })
  now = 1
  feed.record({ ...spend, requestId: 'req-b', amountUsdc: '100' })
  // A seller's catch-up prompt while both requests run: nothing may be lost, and each pays its part.
  feed.record({ ...spend, requestId: null, amountUsdc: '101', outputTokens: '9' })
  const shared = feed.page(0).events.slice(2)
  assert.deepEqual(shared.map((event) => [event.tag, event.amountUsdc, event.outputTokens]), [['gw_b', '26', '9'], ['gw_a', '75', '0']])
  // After the window it goes to the last tag that had spend on the seller.
  now = 6 * 60 * 1000
  feed.record({ ...spend, requestId: null, amountUsdc: '3' })
  feed.record({ ...spend, requestId: null, amountUsdc: '4', sellerPeerId: 'never-used' })
  assert.deepEqual(feed.page(0).events.slice(4).map((event) => [event.tag, event.amountUsdc]), [['gw_b', '3']])
})

test('untagged spend is shared evenly when the recent tags had no spend of their own, and per buyer identity', (context) => {
  const feed = new SpendAttributionFeed()
  context.after(() => feed.close())
  feed.track('req-a', 'gw_a')
  feed.track('req-b', 'gw_b')
  feed.track('req-c', 'gw_c')
  const spend = { sellerPeerId: 's', amountUsdc: '0', inputTokens: '0', cachedInputTokens: '0', outputTokens: '0', outputImages: '0' }
  feed.record({ ...spend, requestId: 'req-a' })
  feed.record({ ...spend, requestId: 'req-b' })
  feed.record({ ...spend, requestId: 'req-c', buyerIdentity: 'other-workspace' })
  feed.record({ ...spend, requestId: null, amountUsdc: '5' })
  const shares = feed.page(0).events.filter((event) => event.requestId === null)
  assert.deepEqual(shares.map((event) => event.tag).sort(), ['gw_a', 'gw_b'])
  assert.equal(shares.reduce((sum, event) => sum + Number(event.amountUsdc), 0), 5)
})

test('late spend keeps its tag after more than 2048 newer requests', (context) => {
  const feed = new SpendAttributionFeed()
  context.after(() => feed.close())
  feed.track('long-running', 'gw_original')
  for (let index = 0; index < 4096; index++) feed.track(`request-${index}`, `gw_${index}`)
  const spend = { requestId: 'long-running', sellerPeerId: 'seller', amountUsdc: '10', inputTokens: '1', cachedInputTokens: '0', outputTokens: '1', outputImages: '0' }
  feed.record(spend)
  feed.record(spend)
  assert.deepEqual(feed.page(0).events.map((event) => event.tag), ['gw_original', 'gw_original'])
})

test('request tags are dropped an hour after they were tracked', (context) => {
  let now = 0
  const feed = new SpendAttributionFeed(() => now)
  context.after(() => feed.close())
  feed.track('old', 'gw_old')
  now = 59 * 60 * 1000
  feed.track('recent', 'gw_recent')
  now = 61 * 60 * 1000
  feed.track('new', 'gw_new')
  const spend = { sellerPeerId: 's', amountUsdc: '1', inputTokens: '0', cachedInputTokens: '0', outputTokens: '0', outputImages: '0' }
  feed.record({ ...spend, requestId: 'old', sellerPeerId: 'a' })
  feed.record({ ...spend, requestId: 'recent' })
  assert.deepEqual(feed.page(0).events.map((event) => event.tag), ['gw_recent'])
})

test('gateway wallet lookup follows the live buyer until it reloads an identity', async () => {
  let address = 'original-wallet'
  let status = 200
  const server = http.createServer((req, res) => {
    assert.equal(req.url, '/_antseed/buyer-identities')
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ identities: [{ name: 'customer', address }] }))
  })
  const port = await listen(server)
  try {
    assert.equal(await liveBuyerIdentityAddress(port, 'customer'), 'original-wallet')
    assert.equal(await liveBuyerIdentityAddress(port, 'missing'), null)
    address = 'recreated-wallet'
    assert.equal(await liveBuyerIdentityAddress(port, 'customer'), 'recreated-wallet')
    status = 503
    assert.equal(await liveBuyerIdentityAddress(port, 'customer'), null)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  await assert.rejects(liveBuyerIdentityAddress(port, 'customer'))
})

test('gateway exposes only authenticated supported API routes', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer()
  const { secret } = store.createKey({ label: 'Cursor', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
  const gateway = await startGateway(store, buyer.port)
  try {
    assert.equal((await request(gateway.port, '/_antseed/status', { key: secret })).status, 404)
    assert.equal((await request(gateway.port, '/v1/models')).status, 401)
    assert.equal((await request(gateway.port, '/v1/models', { key: 'wrong' })).status, 401)
    assert.equal((await request(gateway.port, '/v1/models', { key: secret })).status, 200)
    assert.equal((await request(gateway.port, '/messages/count_tokens', { method: 'POST', key: secret, body: '{}' })).status, 200)
    assert.equal((await request(gateway.port, '/v1/responses', {
      method: 'POST', key: secret, body: '{"model":"m"}', headers: { originator: 'Cursor Agent' },
    })).status, 200)
    assert.equal((await request(gateway.port, '/responses', {
      method: 'POST', key: secret, body: '{}', headers: { 'x-cursor-client-version': '1.0.0' },
    })).status, 200)
    assert.equal((await request(gateway.port, '/v1/v1/responses?cursor=1', {
      method: 'POST', key: secret, body: '{}', headers: { 'user-agent': 'Cursor/1.0.0', [SPEND_ATTRIBUTION_HEADER]: 'spoofed' },
    })).status, 200)
    assert.equal((await request(gateway.port, '/responses/other', { method: 'POST', key: secret, body: '{}' })).status, 404)

    assert.deepEqual(buyer.captured.map(({ url, auth, source }) => ({ url, auth, source })), [
      { url: '/v1/models', auth: undefined, source: 'public-tunnel' },
      { url: '/v1/messages/count_tokens', auth: undefined, source: 'public-tunnel' },
      { url: '/v1/responses', auth: undefined, source: 'cursor' },
      { url: '/v1/responses', auth: undefined, source: 'cursor' },
      { url: '/v1/responses?cursor=1', auth: undefined, source: 'cursor' },
    ])
    // Every forwarded request carries a gateway tag, never the client's.
    assert.ok(buyer.captured.every((entry) => entry.tag?.startsWith('gw_')))
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('gateway returns its journal tag and still forwards the buyer request id', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer()
  const { secret } = store.createKey({ label: 'Cursor', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
  const gateway = await startGateway(store, buyer.port)
  try {
    const response = await request(gateway.port, '/v1/chat/completions', { method: 'POST', key: secret, body: '{"model":"m"}' })
    assert.equal(response.status, 200)
    assert.equal(response.headers['x-antseed-request-id'], 'req-1')
    assert.equal(response.headers['x-antseed-gateway-tag'], buyer.captured[0]?.tag)
    assert.match(String(response.headers['x-antseed-gateway-tag']), /^gw_/)
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('gateway passes the buyer\'s retryable 503 while it is still discovering sellers, Retry-After included', async () => {
  const { store, cleanup } = tempDataDir()
  const body = JSON.stringify({ error: { type: 'api_error', code: 'discovery_in_progress', message: 'The buyer started 3 s ago and is still discovering sellers (no usable seller of "m" found yet). Retry in a few seconds.', param: 'model' } })
  const buyer = await fakeBuyer({ answer: { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '5' }, body } })
  const { secret } = store.createKey({ label: 'Cursor', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
  const gateway = await startGateway(store, buyer.port)
  try {
    const response = await request(gateway.port, '/v1/chat/completions', { method: 'POST', key: secret, body: '{"model":"m"}' })
    assert.equal(response.status, 503)
    assert.equal(response.headers['retry-after'], '5')
    assert.equal(JSON.parse(response.body).error.code, 'discovery_in_progress')
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('gateway passes speech requests to the buyer, returns the audio as it is and books the spend', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer({ costUsdc: 62_500 })
  const { key, secret } = store.createKey({ label: 'Speech', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
  const gateway = await startGateway(store, buyer.port)
  try {
    const speech = await request(gateway.port, '/v1/audio/speech', { method: 'POST', key: secret, body: '{"model":"tts-kokoro","input":"Hello","voice":"af_sky"}' })
    assert.equal(speech.status, 200)
    assert.equal(speech.headers['content-type'], 'audio/mpeg')
    assert.equal(speech.body, 'ID3-speech-audio')
    assert.deepEqual(buyer.captured.map(({ url }) => url), ['/v1/audio/speech'])
    await gateway.feed.pollOnce()
    assert.equal(store.periodSpend(key.id).total, 62_500)
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('gateway passes native video jobs to the buyer and books their spend to the key', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer({ costUsdc: 250_000 })
  const { key, secret } = store.createKey({ label: 'Video', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
  const gateway = await startGateway(store, buyer.port)
  try {
    for (const base of ['/api/v1/video', '/fal/v1/video']) {
      const queued = await request(gateway.port, `${base}/queue`, { method: 'POST', key: secret, body: '{"model":"seedance","prompt":"An ant"}' })
      assert.equal(queued.status, 200)
      assert.equal(JSON.parse(queued.body).queue_id, 'job-1')
      const video = await request(gateway.port, `${base}/retrieve`, { method: 'POST', key: secret, body: base.startsWith('/fal') ? '{"model":"seedance","request_id":"job-1"}' : '{"model":"seedance","queue_id":"job-1"}' })
      assert.equal(video.status, 200)
      assert.ok(video.body.includes('ftypisom'), 'the MP4 streams through')
    }
    assert.equal((await request(gateway.port, '/v1/videos', { method: 'POST', key: secret, body: '{}' })).status, 404)
    assert.deepEqual(buyer.captured.map(({ url }) => url), ['/api/v1/video/queue', '/api/v1/video/retrieve', '/fal/v1/video/queue', '/fal/v1/video/retrieve'])
    await gateway.feed.pollOnce()
    assert.equal(store.periodSpend(key.id).total, 1_000_000)
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

/**
 * Buyer for one video job, as a seller bills it: the create and a status poll
 * cost nothing (and carry zero token prices: video is priced per second), the
 * retrieve that streams the file is charged.
 */
async function videoJobBuyer(costUsdc: number) {
  const feed = new SpendAttributionFeed()
  let polls = 0
  let requestCounter = 0
  const server = http.createServer((req, res) => {
    if (req.url?.startsWith('/_antseed/attributed-spend')) {
      const after = Number(new URL(req.url, 'http://localhost').searchParams.get('after') ?? '0')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, ...feed.page(after) }))
      return
    }
    req.resume()
    req.on('end', () => {
      const requestId = `req-${++requestCounter}`
      const tag = req.headers[SPEND_ATTRIBUTION_HEADER] as string
      feed.track(requestId, tag)
      const headers = {
        'x-antseed-request-id': requestId, 'x-antseed-peer-id': 'seller',
        'x-antseed-input-usd-per-million': '0', 'x-antseed-output-usd-per-million': '0',
      }
      if (req.url?.endsWith('/queue')) {
        res.writeHead(200, { ...headers, 'content-type': 'application/json' })
        res.end(JSON.stringify({ model: 'seedance', queue_id: 'job-7', status: 'IN_QUEUE' }))
      } else if (++polls === 1) {
        res.writeHead(200, { ...headers, 'content-type': 'application/json' })
        res.end(JSON.stringify({ status: 'PROCESSING' }))
      } else {
        if (costUsdc > 0) feed.record({ requestId, buyerIdentity: DEFAULT_BUYER_IDENTITY, sellerPeerId: 'seller', amountUsdc: String(costUsdc), inputTokens: '0', cachedInputTokens: '0', outputTokens: '0', outputImages: '0' })
        res.writeHead(200, { ...headers, 'content-type': 'video/mp4' })
        res.end(Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), randomBytes(1024)]))
      }
    })
  })
  const port = await listen(server)
  return { port, close: () => new Promise<void>((resolve) => server.close(() => { feed.close(); resolve() })) }
}

test('a video job is charged on its delivery: the create shows that charge and neither it nor a status poll is pending or free', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await videoJobBuyer(330_000)
  const { key, secret } = store.createKey({ label: 'Video', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
  const gateway = await startGateway(store, buyer.port)
  try {
    const retrieve = '{"model":"seedance","queue_id":"job-7"}'
    assert.equal((await request(gateway.port, '/api/v1/video/queue', { method: 'POST', key: secret, body: '{"model":"seedance","prompt":"An ant"}' })).status, 200)
    const byAction = () => Object.fromEntries(store.listRequests({ keyIds: null, keyId: key.id }).map((row) => [row.video!.action, row]))
    assert.deepEqual(byAction()['create']!.video, { action: 'create', jobId: 'job-7', chargedUsdc: null })
    assert.equal((await request(gateway.port, '/api/v1/video/retrieve', { method: 'POST', key: secret, body: retrieve })).status, 200)
    assert.equal((await request(gateway.port, '/api/v1/video/retrieve', { method: 'POST', key: secret, body: retrieve })).status, 200)
    await gateway.feed.pollOnce()

    const rows = byAction()
    assert.deepEqual(Object.keys(rows).sort(), ['create', 'delivery', 'poll'])
    assert.deepEqual(
      [rows['create']!.spentUsdc, rows['create']!.video!.chargedUsdc, rows['create']!.servedFree, rows['create']!.costPending],
      [null, 330_000, false, false],
    )
    assert.deepEqual([rows['poll']!.spentUsdc, rows['poll']!.servedFree, rows['poll']!.costPending], [null, false, false])
    assert.deepEqual([rows['delivery']!.spentUsdc, rows['delivery']!.video!.jobId, rows['delivery']!.costPending], [330_000, 'job-7', false])
    assert.equal(store.periodSpend(key.id).total, 330_000, 'the job is counted once')
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('a video create tells the buyer what is left of the key caps; other requests and uncapped keys do not', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer()
  const capped = store.createKey({ label: 'Capped', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: 2_000_000, monthly: 1_500_000, total: null }, expiresAt: null })
  const open = store.createKey({ label: 'Open', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
  const gateway = await startGateway(store, buyer.port)
  try {
    const create = '{"model":"seedance","prompt":"An ant","duration":"5s"}'
    assert.equal((await request(gateway.port, '/v1/chat/completions', { method: 'POST', key: capped.secret, body: '{"model":"m"}' })).status, 200)
    await waitFor(() => gateway.accounting.heldUsdc(capped.key.id) === 0, 2_000)
    assert.equal((await request(gateway.port, '/api/v1/video/queue', { method: 'POST', key: capped.secret, body: create })).status, 200)
    assert.equal((await request(gateway.port, '/api/v1/video/queue', { method: 'POST', key: open.secret, body: create })).status, 200)
    // A client cannot raise its own cap.
    assert.equal((await request(gateway.port, '/api/v1/video/queue', { method: 'POST', key: open.secret, body: create, headers: { 'x-antseed-max-video-usdc': '99000000' } })).status, 200)
    assert.deepEqual(buyer.captured.map(({ headers }) => headers['x-antseed-max-video-usdc'] ?? null), [null, '1500000', null, null])
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('video creates, polls and deliveries hold no request hold once answered; a job the buyer does not price holds its whole allowance', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await videoJobBuyer(0)
  const { key, secret } = store.createKey({ label: 'Video', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: 1_000_000, monthly: null, total: null }, expiresAt: null })
  const gateway = await startGateway(store, buyer.port, 300_000, null, 60_000)
  const job = videoJobKey('venice-video', 'job-7')
  try {
    assert.equal((await request(gateway.port, '/api/v1/video/queue', { method: 'POST', key: secret, body: '{"model":"seedance","prompt":"An ant"}' })).status, 200)
    // No price from the buyer: the $1 the create was allowed stays held for the job.
    await waitFor(() => gateway.accounting.heldUsdc(key.id) === 1_000_000)
    // The job's own poll and delivery are admitted although its price fills the cap, and leave no request hold.
    assert.equal((await request(gateway.port, '/api/v1/video/retrieve', { method: 'POST', key: secret, body: '{"model":"seedance","queue_id":"job-7"}' })).status, 200)
    await waitFor(() => gateway.accounting.heldUsdc(key.id, job) === 0)
    assert.equal((await request(gateway.port, '/api/v1/video/retrieve', { method: 'POST', key: secret, body: '{"model":"seedance","queue_id":"job-7"}' })).status, 200)
    await waitFor(() => store.listRequests({ keyIds: null, keyId: key.id }).some((row) => row.video?.action === 'delivery'))
    // Until the delivery's charge arrives (none does here) the job itself still holds its price.
    await waitFor(() => gateway.accounting.heldUsdc(key.id, job) === 0)
    assert.equal(gateway.accounting.heldUsdc(key.id), 1_000_000)
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

/**
 * Buyer that prices every video at `priceUsdc` and refuses one above the cap
 * the gateway sends, as the real buyer does. A create names its job with the
 * body's `job` and answers after `createDelayMs`; a retrieve for a job ending
 * in `-fail` reports a failed job, one ending in `-done` delivers the file, one
 * ending in `-cut` breaks off mid-file, one ending in `-gone` is unknown to the
 * buyer, one ending in `-bad` is refused as a malformed request, any other is
 * still processing.
 */
async function pricedVideoBuyer(priceUsdc: number, createDelayMs = 0, priceHeader: string | string[] = String(priceUsdc), legacy = false) {
  const caps: Array<string | null> = []
  const feed = new SpendAttributionFeed()
  const retired = { 'x-antseed-video-job-retired': '1' }
  const server = http.createServer((req, res) => {
    if (req.url?.startsWith('/_antseed/attributed-spend')) {
      const after = Number(new URL(req.url, 'http://localhost').searchParams.get('after') ?? '0')
      res.writeHead(200, { 'content-type': 'application/json' })
      const page = feed.page(after)
      // An older buyer reports spend but not that it checks video prices against the room it is told about.
      if (legacy) delete page.capabilities
      res.end(JSON.stringify({ ok: true, ...page }))
      return
    }
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { job?: string; queue_id?: string }
      const headers = { 'x-antseed-request-id': `req-${randomBytes(4).toString('hex')}`, 'x-antseed-peer-id': 'seller' }
      if (req.url?.endsWith('/queue')) {
        const cap = (req.headers['x-antseed-max-video-usdc'] as string | undefined) ?? null
        caps.push(cap)
        // A seller holding the buyer back lists the buyer's jobs that hold it, whichever key started them.
        if (body.job?.startsWith('hold:')) {
          const jobs = body.job.slice('hold:'.length).split(',').map((id) => ({ id, protocol: 'venice-video' }))
          res.writeHead(409, { ...headers, 'content-type': 'application/json', 'retry-after': '60' })
          res.end(JSON.stringify({ error: { code: 'video_jobs_uncollected', message: 'A video you started on this seller over an hour ago has not been downloaded. Its job ID is in error.jobs.', jobs } }))
          return
        }
        if (cap !== null && priceUsdc > Number(cap)) {
          res.writeHead(422, { ...headers, 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { code: 'buyer-budget-too-low', message: 'Video costs more than the spend limit has left' } }))
          return
        }
        setTimeout(() => {
          res.writeHead(200, { ...headers, 'content-type': 'application/json', 'x-antseed-video-price-usdc': priceHeader })
          res.end(JSON.stringify({ queue_id: body.job }))
        }, createDelayMs)
        return
      }
      if (body.queue_id?.endsWith('-gone') || body.queue_id?.endsWith('-bad')) {
        const gone = body.queue_id.endsWith('-gone')
        res.writeHead(gone ? 404 : 400, { ...headers, 'content-type': 'application/json', ...(gone ? retired : {}) })
        res.end(JSON.stringify({ error: gone ? { code: 'video_route_not_found', message: 'Unknown video job' } : { code: 'invalid_required_parameters', message: 'Malformed' } }))
        return
      }
      if (body.queue_id?.endsWith('-too-large-seller') || body.queue_id?.endsWith('-too-large-buyer')) {
        const sellerExceeded = body.queue_id.endsWith('-too-large-seller')
        res.writeHead(413, { ...headers, 'content-type': 'application/json', ...(sellerExceeded ? retired : {}) })
        res.end(JSON.stringify({
          error: {
            code: 'video_too_large',
            message: sellerExceeded ? 'Exceeds seller limit' : 'Exceeds buyer limit',
            bytes: sellerExceeded ? 700_000_000 : 100_000_000,
            max_bytes: sellerExceeded ? 536_870_912 : 67_108_864,
            seller_max_bytes: 536_870_912,
          },
          retryable: false,
        }))
        return
      }
      if (body.queue_id?.endsWith('-cut')) {
        res.writeHead(200, { ...headers, 'content-type': 'video/mp4' })
        res.write(Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom')]))
        setTimeout(() => res.destroy(), 20)
        return
      }
      if (body.queue_id?.endsWith('-done')) {
        // The buyer charges the delivery; its spend reaches the gateway through the feed.
        feed.track(headers['x-antseed-request-id'], req.headers[SPEND_ATTRIBUTION_HEADER] as string)
        feed.record({ requestId: headers['x-antseed-request-id'], buyerIdentity: DEFAULT_BUYER_IDENTITY, sellerPeerId: 'seller', amountUsdc: String(priceUsdc), inputTokens: '0', cachedInputTokens: '0', outputTokens: '0', outputImages: '0' })
        res.writeHead(200, { ...headers, 'content-type': 'video/mp4' })
        res.end(Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), randomBytes(64)]))
        return
      }
      const failed = body.queue_id?.endsWith('-fail') === true
      res.writeHead(200, { ...headers, 'content-type': 'application/json', ...(failed ? retired : {}) })
      res.end(JSON.stringify({ status: failed ? 'failed' : 'processing' }))
    })
  })
  const port = await listen(server)
  return { port, caps, close: () => new Promise<void>((resolve) => server.close(() => { feed.close(); resolve() })) }
}

async function videoGateway(priceUsdc: number, dailyCap: number, createDelayMs = 0, priceHeader?: string | string[]) {
  const { store, cleanup } = tempDataDir()
  const buyer = await pricedVideoBuyer(priceUsdc, createDelayMs, priceHeader)
  const { key, secret } = store.createKey({ label: 'Video', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: dailyCap, monthly: null, total: null }, expiresAt: null })
  const other = store.createKey({ label: 'Other', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
  const gateway = await startGateway(store, buyer.port, 100_000, null, 60_000)
  return {
    store, key, buyer, gateway,
    create: (job: string, as: string = secret) => request(gateway.port, '/api/v1/video/queue', { method: 'POST', key: as, body: JSON.stringify({ model: 'seedance', prompt: 'An ant', duration: '8s', job }) }),
    poll: (job: string, as: string = secret) => request(gateway.port, '/api/v1/video/retrieve', { method: 'POST', key: as, body: JSON.stringify({ model: 'seedance', queue_id: job }) }),
    secret,
    otherSecret: other.secret,
    close: async () => {
      await gateway.stop()
      await buyer.close()
      cleanup()
    },
  }
}

test('an accepted video stays counted against the caps, so two videos cannot share the same room', async () => {
  const video = await videoGateway(600_000, 1_000_000)
  const held = () => video.gateway.accounting.heldUsdc(video.key.id)
  try {
    assert.equal((await video.create('job-1')).status, 200)
    await waitFor(() => held() === 600_000)
    // Only $0.40 is left once the first job is counted: the buyer refuses a second $0.60 video before it starts.
    assert.equal((await video.create('job-2')).status, 422)
    assert.deepEqual(video.buyer.caps, ['1000000', '400000'])
    await waitFor(() => held() === 600_000)
    // The job's own polls are admitted without counting its price twice, and hold nothing.
    const own = video.gateway.accounting.admit(video.key, undefined, { videoJob: videoJobKey('venice-video', 'job-1') })
    assert.ok(own.ok)
    assert.equal(video.gateway.accounting.heldUsdc(video.key.id), 600_000)
    video.gateway.accounting.release(own.tag)
    assert.equal((await video.poll('job-1')).status, 200)
    await waitFor(() => held() === 600_000)
  } finally {
    await video.close()
  }
})

test('video creates in flight at once cannot both be told the same room', async () => {
  const video = await videoGateway(600_000, 1_000_000, 100)
  try {
    // The first create holds the whole $1 it may spend until its price is known, so the second is refused at once.
    const [first, second] = await Promise.all([video.create('job-1'), new Promise((resolve) => setTimeout(resolve, 20)).then(() => video.create('job-2'))])
    // Retryable: it fits once the first is priced.
    assert.deepEqual([first.status, second.status], [200, 429])
    assert.equal(JSON.parse(second.body).error.code, 'video_pricing_in_progress')
    assert.deepEqual(video.buyer.caps, ['1000000'])
    // Once priced, only the job's $0.60 stays committed.
    await waitFor(() => video.gateway.accounting.heldUsdc(video.key.id) === 600_000)
  } finally {
    await video.close()
  }
})

test('a malformed poll keeps the job committed; a job the buyer does not know stops counting', async () => {
  const video = await videoGateway(600_000, 1_000_000)
  const held = () => video.gateway.accounting.heldUsdc(video.key.id)
  try {
    assert.equal((await video.create('job-bad')).status, 200)
    await waitFor(() => held() === 600_000)
    assert.equal((await video.poll('job-bad')).status, 400)
    await waitFor(() => held() === 600_000)
    // The job is still worth $0.60: a second $0.60 video is refused.
    assert.equal((await video.create('job-2')).status, 422)
    assert.equal((await video.create('job-gone')).status, 422)
    video.gateway.accounting.dropVideo(videoJobKey('venice-video', 'job-bad'))
    assert.equal((await video.create('job-gone')).status, 200)
    await waitFor(() => held() === 600_000)
    assert.equal((await video.poll('job-gone')).status, 404)
    await waitFor(() => held() === 0)
  } finally {
    await video.close()
  }
})

test('a video download that breaks off keeps the job committed', async () => {
  const video = await videoGateway(400_000, 1_000_000)
  const job = videoJobKey('venice-video', 'job-cut')
  try {
    assert.equal((await video.create('job-cut')).status, 200)
    await waitFor(() => video.gateway.accounting.heldUsdc(video.key.id) === 400_000)
    await video.poll('job-cut').catch(() => null)
    // No request holds remain, and the job's price is still a commitment (leaving the job out drops it).
    await waitFor(() => video.gateway.accounting.heldUsdc(video.key.id, job) === 0)
    assert.equal(video.gateway.accounting.heldUsdc(video.key.id), 400_000)
  } finally {
    await video.close()
  }
})

test('a job the buyer retires stops counting, and a delivered one counts until its charge arrives', async () => {
  const video = await videoGateway(400_000, 1_000_000)
  const held = () => video.gateway.accounting.heldUsdc(video.key.id)
  try {
    assert.equal((await video.create('job-fail')).status, 200)
    assert.equal((await video.create('job-done')).status, 200)
    await waitFor(() => held() === 800_000)
    assert.equal((await video.poll('job-fail')).status, 200)
    await waitFor(() => held() === 400_000)
    // Delivered: the job still holds its price (no request hold) until the buyer's charge arrives, then the ledger has it.
    assert.equal((await video.poll('job-done')).status, 200)
    await waitFor(() => video.store.listRequests({ keyIds: null, keyId: video.key.id }).some((row) => row.video?.action === 'delivery'))
    assert.equal(held(), 400_000)
    await video.gateway.feed.pollOnce()
    assert.equal(held(), 0)
    assert.equal(video.store.periodSpend(video.key.id).total, 400_000, 'counted once, as spend')
    // Its owner may download it again (the buyer does not charge twice).
    assert.equal((await video.poll('job-done')).status, 200)
  } finally {
    await video.close()
  }
})

test('413 video_too_large releases the budget hold when retired by the buyer, and keeps it when only the buyer limit was lower', async () => {
  const video = await videoGateway(400_000, 1_000_000)
  const held = () => video.gateway.accounting.heldUsdc(video.key.id)
  try {
    assert.equal((await video.create('job-too-large-seller')).status, 200)
    assert.equal((await video.create('job-too-large-buyer')).status, 200)
    await waitFor(() => held() === 800_000)

    // Buyer-cap-only 413 has no retirement header: hold stays so the buyer can raise its limit and retry.
    const buyerLimited = await video.poll('job-too-large-buyer')
    assert.equal(buyerLimited.status, 413)
    assert.equal(buyerLimited.headers['x-antseed-video-job-retired'], undefined)
    assert.equal(JSON.parse(buyerLimited.body).error.code, 'video_too_large')
    await waitFor(() => held() === 800_000)

    // Permanent seller-cap 413 carries x-antseed-video-job-retired: 1: hold is released immediately.
    const sellerLimited = await video.poll('job-too-large-seller')
    assert.equal(sellerLimited.status, 413)
    assert.equal(sellerLimited.headers['x-antseed-video-job-retired'], '1')
    assert.equal(JSON.parse(sellerLimited.body).error.code, 'video_too_large')
    await waitFor(() => held() === 400_000)
  } finally {
    await video.close()
  }
})

test('only the key that created a video job may retrieve it', async () => {
  const video = await videoGateway(400_000, 1_000_000)
  try {
    assert.equal((await video.create('job-done')).status, 200)
    const stolen = await video.poll('job-done', video.otherSecret)
    assert.equal(stolen.status, 404)
    assert.equal(JSON.parse(stolen.body).error.code, 'video_route_not_found')
    assert.equal((await video.poll('job-unknown')).status, 404, 'a job this gateway never created is refused too')
    assert.equal((await video.poll('job-done')).status, 200)
  } finally {
    await video.close()
  }
})

test("a seller's video job hold shows each key only the jobs it created", async () => {
  const video = await videoGateway(400_000, 1_000_000)
  try {
    assert.equal((await video.create('job-mine')).status, 200)
    assert.equal((await video.create('job-theirs', video.otherSecret)).status, 200)

    const mine = await video.create('hold:job-mine,job-theirs')
    assert.equal(mine.status, 409)
    assert.equal(mine.headers['retry-after'], '60')
    assert.deepEqual(JSON.parse(mine.body).error, {
      code: 'video_jobs_uncollected',
      message: 'A video you started on this seller over an hour ago has not been downloaded. Its job ID is in error.jobs.',
      jobs: [{ id: 'job-mine', protocol: 'venice-video' }],
    })

    // Held back only by another key's job: told so, with no job of anyone's.
    const theirs = await video.create('hold:job-mine,job-unknown', video.otherSecret)
    assert.equal(theirs.status, 409)
    const error = JSON.parse(theirs.body).error
    assert.equal(error.code, 'video_jobs_held')
    assert.deepEqual(error.jobs, [])
    assert.ok(!theirs.body.includes('job-mine') && !theirs.body.includes('job-unknown'))
  } finally {
    await video.close()
  }
})

test('without a single readable price from the buyer, an accepted job holds its whole allowance', async () => {
  // A seller copy of the price header next to the buyer's arrives joined ("1, 400000"): not a price.
  for (const header of [['1', '400000'], 'lots']) {
    const video = await videoGateway(400_000, 1_000_000, 0, header)
    try {
      assert.equal((await video.create('job-1')).status, 200)
      await waitFor(() => video.gateway.accounting.heldUsdc(video.key.id) === 1_000_000)
    } finally {
      await video.close()
    }
  }
  // A price above the allowance is held at the allowance.
  const video = await videoGateway(400_000, 1_000_000, 0, '9000000')
  try {
    assert.equal((await video.create('job-1')).status, 200)
    await waitFor(() => video.gateway.accounting.heldUsdc(video.key.id) === 1_000_000)
  } finally {
    await video.close()
  }
})

test('a revoked key\'s jobs stop counting against its workspace', () => {
  const { store, cleanup } = tempDataDir()
  try {
    const { key } = store.createKey({ label: 'Video', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
    const accounting = new GatewayAccounting(store, { holdUsdc: 100_000 })
    const create = accounting.admit(key)
    assert.ok(create.ok)
    accounting.commitVideo(create.tag, videoJobKey('venice-video', 'job-1'), 600_000)
    accounting.release(create.tag)
    assert.equal(accounting.heldForWorkspace(key.workspaceId), 600_000)
    store.revokeKey(key.id)
    assert.equal(accounting.heldForWorkspace(key.workspaceId), 0)
    accounting.dispose()
  } finally {
    cleanup()
  }
})

test('a video delivery whose spend has not arrived is pending, like any charged request', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await videoJobBuyer(0)
  const { key, secret } = store.createKey({ label: 'Video', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
  const gateway = await startGateway(store, buyer.port)
  try {
    const retrieve = '{"model":"seedance","queue_id":"job-7"}'
    await request(gateway.port, '/api/v1/video/queue', { method: 'POST', key: secret, body: '{"model":"seedance","prompt":"An ant"}' })
    await request(gateway.port, '/api/v1/video/retrieve', { method: 'POST', key: secret, body: retrieve })
    await request(gateway.port, '/api/v1/video/retrieve', { method: 'POST', key: secret, body: retrieve })
    const delivery = store.listRequests({ keyIds: null, keyId: key.id }).find((row) => row.video?.action === 'delivery')
    assert.equal(delivery?.costPending, true)
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('gateway never forwards client credential headers to the buyer (#1104)', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer()
  const { secret } = store.createKey({ label: 'Remote', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
  const gateway = await startGateway(store, buyer.port)
  try {
    const res = await request(gateway.port, '/v1/messages', {
      method: 'POST', key: secret, body: '{"model":"m"}',
      headers: {
        'x-api-key': 'sk-ant-real',
        'x-goog-api-key': 'AIza-real',
        'api-key': 'azure-real',
        'proxy-authorization': 'Basic cHJveHk6c2VjcmV0',
        cookie: 'session=real',
        'anthropic-version': '2023-06-01',
      },
    })
    assert.equal(res.status, 200)
    const forwarded = buyer.captured[0]!.headers
    for (const name of ['authorization', 'proxy-authorization', 'cookie', 'x-api-key', 'x-goog-api-key', 'api-key']) {
      assert.equal(forwarded[name], undefined, `${name} must not reach the buyer`)
    }
    assert.equal(forwarded['anthropic-version'], '2023-06-01')
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('gateway rejects revoked and expired keys', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer()
  const revoked = store.createKey({ label: 'Old', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
  const expired = store.createKey({ label: 'Trial', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: Date.now() - 1 })
  store.revokeKey(revoked.key.id)
  const gateway = await startGateway(store, buyer.port)
  try {
    const revokedResponse = await request(gateway.port, '/v1/models', { key: revoked.secret })
    assert.equal(revokedResponse.status, 401)
    assert.equal(JSON.parse(revokedResponse.body).error.code, 'key_revoked')
    const expiredResponse = await request(gateway.port, '/v1/models', { key: expired.secret })
    assert.equal(expiredResponse.status, 401)
    assert.equal(JSON.parse(expiredResponse.body).error.code, 'key_expired')
    assert.equal(buyer.captured.length, 0)
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('gateway answers 413 to oversized bodies without forwarding them', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer()
  const { secret } = store.createKey({ label: 'Big', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
  const gateway = await startGateway(store, buyer.port)
  try {
    const response = await request(gateway.port, '/v1/chat/completions', { method: 'POST', key: secret, body: 'x'.repeat(64 * 1024 * 1024 + 1) })
    assert.equal(response.status, 413)
    assert.equal(JSON.parse(response.body).error.code, 'request_too_large')
    assert.equal(buyer.captured.length, 0)
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('gateway settles reported spend per key and answers 402 once a cap is reached', async () => {
  const { store, cleanup } = tempDataDir()
  // Each request costs $0.40 against a $1.00 daily cap.
  const buyer = await fakeBuyer({ costUsdc: 400_000 })
  const limited = store.createKey({ label: 'Friend', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: 1_000_000, monthly: null, total: null }, expiresAt: null })
  const unlimited = store.createKey({ label: 'Owner', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
  const gateway = await startGateway(store, buyer.port, 300_000)
  const send = (key: string) => request(gateway.port, '/v1/chat/completions', { method: 'POST', key, body: '{"model":"deepseek-v4-flash"}' })
  try {
    assert.equal((await send(limited.secret)).status, 200)
    await gateway.feed.pollOnce()
    assert.equal((await send(limited.secret)).status, 200)
    await gateway.feed.pollOnce()
    // $0.80 settled; the next request is admitted (0.80 < 1.00) and overshoots by one request.
    assert.equal((await send(limited.secret)).status, 200)
    await gateway.feed.pollOnce()
    const blocked = await send(limited.secret)
    assert.equal(blocked.status, 402)
    const error = JSON.parse(blocked.body).error
    assert.equal(error.code, 'spend_limit_reached')
    assert.equal(error.limit.period, 'daily')
    assert.equal(error.limit.spent_usd, '1.200000')

    // Spend is attributed per key: the other key on the same buyer is unaffected.
    assert.equal((await send(unlimited.secret)).status, 200)
    await gateway.feed.pollOnce()
    assert.equal(store.periodSpend(limited.key.id).total, 1_200_000)
    assert.equal(store.periodSpend(unlimited.key.id).total, 400_000)

    const info = await request(gateway.port, '/v1/key', { key: limited.secret })
    assert.equal(info.status, 200)
    const data = JSON.parse(info.body).data
    assert.equal(data.id, limited.key.id)
    // The rejected request never reached the buyer and is not logged.
    assert.equal(data.usage.requests, 3)
    assert.equal(data.usage.spent_usd, '1.200000')
    assert.equal(data.limits.daily.limit_usd, '1.000000')
    assert.equal(data.limits.daily.remaining_usd, '0.000000')
    assert.equal(data.limits.total.limit_usd, null)
    assert.deepEqual(data.held, { held_usd: '0.000000', requests_usd: '0.000000', video_usd: '0.000000' }, 'nothing in flight, no video')

    const stats = store.usageStats(limited.key.id)
    assert.equal(stats.failedRequests, 0)
    assert.equal(stats.inputTokens, 300)
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('GET /v1/key reports the caps admission enforces: the lower of the admins\' and the owner\'s', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer({ costUsdc: 400_000 })
  const shared = store.createKey({
    label: 'Shared',
    buyerIdentity: DEFAULT_BUYER_IDENTITY,
    limits: { daily: 5_000_000, monthly: 2_000_000, total: null },
    ownerLimits: { daily: 1_000_000, weekly: null, monthly: 3_000_000, total: null },
    expiresAt: null,
  })
  const gateway = await startGateway(store, buyer.port)
  try {
    assert.equal((await request(gateway.port, '/v1/chat/completions', { method: 'POST', key: shared.secret, body: '{"model":"deepseek-v4-flash"}' })).status, 200)
    await gateway.feed.pollOnce()
    const { limits } = JSON.parse((await request(gateway.port, '/v1/key', { key: shared.secret })).body).data
    // The owner's daily cap is the lower one.
    assert.equal(limits.daily.limit_usd, '1.000000')
    assert.equal(limits.daily.remaining_usd, '0.600000')
    // The admins' monthly cap is the lower one.
    assert.equal(limits.monthly.limit_usd, '2.000000')
    assert.equal(limits.monthly.remaining_usd, '1.600000')
    assert.equal(limits.total.limit_usd, null)
    assert.equal(limits.total.remaining_usd, null)
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('gateway holds block concurrent requests from slipping under a cap', () => {
  const { store, cleanup } = tempDataDir()
  const accounting = new GatewayAccounting(store, { holdUsdc: 300_000, settleGraceMs: 10 })
  try {
    const { key } = store.createKey({ label: 'Burst', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: 500_000, monthly: null, total: null }, expiresAt: null })
    assert.equal(accounting.admit(key).ok, true)
    assert.equal(accounting.admit(key).ok, true)
    const third = accounting.admit(key)
    assert.equal(third.ok, false)
    assert.equal(accounting.heldUsdc(key.id), 600_000)
  } finally {
    accounting.dispose()
    cleanup()
  }
})

test('an accepted video stays committed across a gateway restart until it is dropped', () => {
  const { store, cleanup } = tempDataDir()
  const job = videoJobKey('venice-video', 'job-1')
  try {
    const { key } = store.createKey({ label: 'Video', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: 1_000_000, monthly: null, total: null }, expiresAt: null })
    const before = new GatewayAccounting(store, { holdUsdc: 100_000 })
    const create = before.admit(key, undefined, { videoCreate: true })
    assert.ok(create.ok)
    before.commitVideo(create.tag, job, 600_000)
    before.release(create.tag)
    before.dispose()

    const after = new GatewayAccounting(store, { holdUsdc: 100_000 })
    assert.equal(after.heldUsdc(key.id), 600_000)
    const next = after.admit(key, undefined, { videoCreate: true })
    assert.ok(next.ok)
    assert.equal(next.remainingUsdc, 400_000, 'a second create is told only what the first job leaves')
    after.release(next.tag)
    after.dropVideo(job)
    after.dispose()
    assert.equal(new GatewayAccounting(store, { holdUsdc: 100_000 }).heldUsdc(key.id), 0)
  } finally {
    cleanup()
  }
})

test('an undelivered video stays committed for as long as the buyer can still charge it (30 days)', () => {
  const { store, cleanup } = tempDataDir()
  let now = Date.UTC(2026, 0, 1)
  const day = 24 * 60 * 60_000
  try {
    const { key } = store.createKey({ label: 'Video', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: null, monthly: null, total: 1_000_000 }, expiresAt: null })
    const accounting = new GatewayAccounting(store, { holdUsdc: 100_000, now: () => now })
    const create = accounting.admit(key, undefined, { videoCreate: true })
    assert.ok(create.ok)
    accounting.commitVideo(create.tag, videoJobKey('venice-video', 'old-job'), 600_000)
    accounting.release(create.tag)
    now += 29 * day
    const later = accounting.admit(key, undefined, { videoCreate: true })
    assert.ok(later.ok)
    assert.equal(later.remainingUsdc, 400_000, 'a month-old job that can still be downloaded still counts')
    accounting.release(later.tag)
    now += 2 * day
    assert.equal(accounting.heldUsdc(key.id), 0)
    accounting.dispose()
  } finally {
    cleanup()
  }
})

test('a charge on a video job lowers what the job holds by that much, whatever request of the job it names', () => {
  const { store, cleanup } = tempDataDir()
  try {
    const { key } = store.createKey({ label: 'Video', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: 5_000_000, monthly: null, total: null }, expiresAt: null })
    const accounting = new GatewayAccounting(store, { holdUsdc: 100_000 })
    const job = videoJobKey('venice-video', 'job-1')
    const create = accounting.admit(key, undefined, { videoCreate: true })
    assert.ok(create.ok)
    accounting.commitVideo(create.tag, job, 5_000_000)
    accounting.release(create.tag)
    // A status poll of the job that the seller bills $0.30 (for example a headroom request) frees only $0.30.
    store.startRequest({ tag: 'poll-tag', keyId: key.id, buyerIdentity: DEFAULT_BUYER_IDENTITY, method: 'POST', path: '/api/v1/video/retrieve', model: null, startedAt: 0, video: { action: 'poll', jobId: 'job-1' } })
    const event = { seq: 1, tag: 'poll-tag', requestId: 'r', buyerIdentity: DEFAULT_BUYER_IDENTITY, sellerPeerId: 's', amountUsdc: '300000', inputTokens: '0', cachedInputTokens: '0', outputTokens: '0', outputImages: '0', at: Date.now() }
    accounting.ingest('boot', [event])
    assert.equal(accounting.heldUsdc(key.id), 4_700_000)
    assert.equal(store.periodSpend(key.id).daily, 300_000, 'spend plus what the job holds is still $5')
    accounting.dispose()
  } finally {
    cleanup()
  }
})

test('an opening fee charged on a video create is never held twice, whether it arrives before or after the job is accepted', () => {
  for (const feeFirst of [true, false]) {
    const { store, cleanup } = tempDataDir()
    try {
      const { key } = store.createKey({ label: 'Video', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: 5_000_000, monthly: null, total: null }, expiresAt: null })
      const accounting = new GatewayAccounting(store, { holdUsdc: 100_000 })
      const job = videoJobKey('venice-video', 'job-1')
      const create = accounting.admit(key, undefined, { videoCreate: true })
      assert.ok(create.ok)
      store.startRequest({ tag: create.tag, keyId: key.id, buyerIdentity: DEFAULT_BUYER_IDENTITY, method: 'POST', path: '/api/v1/video/queue', model: null, startedAt: 0, video: { action: 'create', jobId: null } })
      // The one-off channel's $0.30 opening fee counts toward the $4.20 video.
      const fee = { seq: 1, tag: create.tag, requestId: 'r', buyerIdentity: DEFAULT_BUYER_IDENTITY, sellerPeerId: 's', amountUsdc: '300000', inputTokens: '0', cachedInputTokens: '0', outputTokens: '0', outputImages: '0', at: Date.now() }
      if (feeFirst) accounting.ingest('boot', [fee])
      store.recordRequestOutcome(create.tag, { sellerPeerId: 's', latencyMs: 1, firstTokenMs: null, tokensPerSecond: null, endUser: null, servedFree: false, videoJobId: 'job-1', videoDelivered: false })
      accounting.commitVideo(create.tag, job, 4_200_000)
      accounting.release(create.tag)
      if (!feeFirst) accounting.ingest('boot', [fee])
      assert.equal(accounting.heldUsdc(key.id), 3_900_000, 'only what is not spent yet is held')
      assert.equal(store.periodSpend(key.id).daily, 300_000)
      // The delivery charges the rest: nothing stays held.
      store.startRequest({ tag: 'delivery', keyId: key.id, buyerIdentity: DEFAULT_BUYER_IDENTITY, method: 'POST', path: '/api/v1/video/retrieve', model: null, startedAt: 0, video: { action: 'poll', jobId: 'job-1' } })
      store.recordRequestOutcome('delivery', { videoDelivered: true })
      accounting.ingest('boot', [{ ...fee, seq: 2, tag: 'delivery', amountUsdc: '3900000' }])
      assert.equal(accounting.heldUsdc(key.id), 0)
      assert.equal(store.periodSpend(key.id).daily, 4_200_000)
      accounting.dispose()
    } finally {
      cleanup()
    }
  }
})

test('a job that holds its price can always be polled and downloaded, even after other spend fills the cap', () => {
  const { store, cleanup } = tempDataDir()
  try {
    const { key } = store.createKey({ label: 'Video', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: null, monthly: null, total: 1_000_000 }, expiresAt: null })
    const accounting = new GatewayAccounting(store, { holdUsdc: 100_000 })
    const job = videoJobKey('venice-video', 'job-1')
    const create = accounting.admit(key, undefined, { videoCreate: true })
    assert.ok(create.ok)
    accounting.commitVideo(create.tag, job, 600_000)
    accounting.release(create.tag)
    // A late charge of earlier work fills what is left.
    store.startRequest({ tag: 'late', keyId: key.id, buyerIdentity: DEFAULT_BUYER_IDENTITY, method: 'POST', path: '/v1/chat/completions', model: null, startedAt: 0 })
    accounting.ingest('boot', [{ seq: 1, tag: 'late', requestId: 'r', buyerIdentity: DEFAULT_BUYER_IDENTITY, sellerPeerId: 's', amountUsdc: '500000', inputTokens: '0', cachedInputTokens: '0', outputTokens: '0', outputImages: '0', at: Date.now() }])
    assert.equal(accounting.admit(key).ok, false, 'other requests are refused')
    const poll = accounting.admit(key, undefined, { videoJob: job })
    assert.ok(poll.ok, 'the job itself is not: its price already covers its charge')
    assert.equal(accounting.heldUsdc(key.id, job), 0, 'and it adds nothing to what is held')
    accounting.release(poll.tag)
    accounting.dispose()
  } finally {
    cleanup()
  }
})

test('capped requests are refused while a video commitment cannot be stored or loaded, and resume once it can', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await pricedVideoBuyer(400_000)
  const { key, secret } = store.createKey({ label: 'Video', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: 1_000_000, monthly: null, total: null }, expiresAt: null })
  const save = store.saveVideoCommitment.bind(store)
  let failWrites = true
  // The create's reservation is stored; its job's commitment is not.
  store.saveVideoCommitment = (record, replaces) => { if (failWrites && !record.job.startsWith('create\n')) throw new Error('database is locked'); save(record, replaces) }
  const gateway = await startGateway(store, buyer.port, 100_000, null, 60_000)
  try {
    assert.equal((await request(gateway.port, '/api/v1/video/queue', { method: 'POST', key: secret, body: '{"model":"seedance","prompt":"An ant","duration":"8s","job":"job-1"}' })).status, 200)
    await waitFor(() => gateway.accounting.heldUsdc(key.id) === 400_000)
    // The job is held in memory but not stored: a restart could forget it, so capped requests wait.
    const refused = await request(gateway.port, '/v1/chat/completions', { method: 'POST', key: secret, body: '{"model":"m"}' })
    assert.equal(refused.status, 503)
    assert.equal(JSON.parse(refused.body).error.code, 'spend_tracking_unavailable')
    failWrites = false
    assert.equal((await request(gateway.port, '/v1/chat/completions', { method: 'POST', key: secret, body: '{"model":"m"}' })).status, 200)
    assert.equal(store.listVideoCommitments(Date.now()).length, 1, 'stored on the retry, replacing its reservation')
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('an accepted video whose commitment could not be stored still counts after a gateway restart', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await pricedVideoBuyer(400_000)
  const { key, secret } = store.createKey({ label: 'Video', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: 1_000_000, monthly: null, total: null }, expiresAt: null })
  const save = store.saveVideoCommitment.bind(store)
  let failWrites = true
  store.saveVideoCommitment = (record, replaces) => { if (failWrites && !record.job.startsWith('create\n')) throw new Error('database is locked'); save(record, replaces) }
  const gateway = await startGateway(store, buyer.port, 100_000, null, 60_000)
  try {
    assert.equal((await request(gateway.port, '/api/v1/video/queue', { method: 'POST', key: secret, body: '{"model":"seedance","prompt":"An ant","duration":"8s","job":"job-1"}' })).status, 200)
    await waitFor(() => gateway.accounting.heldUsdc(key.id) === 400_000)
  } finally {
    await gateway.stop()
    await buyer.close()
  }
  try {
    // The gateway stopped before the job was stored; the database works again for the next one.
    failWrites = false
    const restarted = new GatewayAccounting(store, { holdUsdc: 100_000 })
    const job = videoJobKey('venice-video', 'job-1')
    assert.equal(restarted.videoJobOwner(job), key.id, 'its key can still retrieve it')
    assert.equal(restarted.heldUsdc(key.id), 400_000, 'and it holds the price the buyer reported, not the whole room its create was told about')
    assert.deepEqual(store.listVideoCommitments(Date.now()).map((row) => row.job), [job], 'the reservation became the job')
    const next = restarted.admit(key)
    assert.ok(next.ok, 'so the rest of the key\'s room stays usable')
    restarted.release(next.tag)
    store.startRequest({ tag: 'late', keyId: key.id, buyerIdentity: DEFAULT_BUYER_IDENTITY, method: 'POST', path: '/v1/chat/completions', model: null, startedAt: 0 })
    restarted.ingest('boot', [{ seq: 1, tag: 'late', requestId: 'r', buyerIdentity: DEFAULT_BUYER_IDENTITY, sellerPeerId: 's', amountUsdc: '600000', inputTokens: '0', cachedInputTokens: '0', outputTokens: '0', outputImages: '0', at: Date.now() }])
    assert.equal(restarted.admit(key).ok, false, 'while other spend still cannot take the job\'s price')
    restarted.dispose()
  } finally {
    cleanup()
  }
})

test('a recovered video whose price the buyer did not report still holds the whole room its create was told about', async () => {
  const { store, cleanup } = tempDataDir()
  // A price the gateway cannot read: the job may cost up to the room, so all of it stays held.
  const buyer = await pricedVideoBuyer(400_000, 0, 'lots')
  const { key, secret } = store.createKey({ label: 'Video', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: 1_000_000, monthly: null, total: null }, expiresAt: null })
  const save = store.saveVideoCommitment.bind(store)
  let failWrites = true
  store.saveVideoCommitment = (record, replaces) => { if (failWrites && !record.job.startsWith('create\n')) throw new Error('database is locked'); save(record, replaces) }
  const gateway = await startGateway(store, buyer.port, 100_000, null, 60_000)
  try {
    assert.equal((await request(gateway.port, '/api/v1/video/queue', { method: 'POST', key: secret, body: '{"model":"seedance","prompt":"An ant","duration":"8s","job":"job-1"}' })).status, 200)
    await waitFor(() => gateway.accounting.heldUsdc(key.id) === 1_000_000)
  } finally {
    await gateway.stop()
    await buyer.close()
  }
  try {
    failWrites = false
    const restarted = new GatewayAccounting(store, { holdUsdc: 100_000 })
    assert.equal(restarted.heldUsdc(key.id), 1_000_000)
    assert.equal(restarted.admit(key).ok, false)
    restarted.dispose()
  } finally {
    cleanup()
  }
})

test('requests a stopped gateway left unfinished never hold spend, and a restart marks them ended', () => {
  const { store, cleanup } = tempDataDir()
  try {
    const { key } = store.createKey({ label: 'Chat', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: 5_000_000, monthly: null, total: null }, expiresAt: null })
    const before = new GatewayAccounting(store, { holdUsdc: 300_000 })
    // Nine requests in flight when the gateway is stopped.
    for (let i = 0; i < 9; i += 1) {
      const admission = before.admit(key)
      assert.ok(admission.ok)
      store.startRequest({ tag: admission.tag, keyId: key.id, buyerIdentity: DEFAULT_BUYER_IDENTITY, method: 'POST', path: '/v1/chat/completions', model: 'm', startedAt: Date.now() - 1_000 })
    }
    assert.equal(before.heldUsdc(key.id), 2_700_000)
    before.dispose()

    // Their holds lived in the stopped process: the next one starts with none, before or after the cleanup.
    const after = new GatewayAccounting(store, { holdUsdc: 300_000 })
    assert.equal(after.heldUsdc(key.id), 0)
    const unfinished = () => (store.database.prepare('SELECT COUNT(*) AS n FROM gateway_requests WHERE key_id = ? AND finished_at IS NULL').get(key.id) as { n: number }).n
    assert.equal(unfinished(), 9)
    const restartedAt = Date.now()
    store.startRequest({ tag: 'new', keyId: key.id, buyerIdentity: DEFAULT_BUYER_IDENTITY, method: 'POST', path: '/v1/chat/completions', model: 'm', startedAt: restartedAt })
    assert.equal(store.finishAbandonedRequests(restartedAt), 9, 'only the previous run\'s requests')
    assert.equal(unfinished(), 1, 'this run\'s request is still in flight')
    const ended = store.database.prepare("SELECT DISTINCT status, error_code FROM gateway_requests WHERE tag != 'new'").all()
    assert.deepEqual(ended, [{ status: 499, error_code: 'gateway_restarted' }])
    assert.equal(after.heldUsdc(key.id), 0)
    after.dispose()
  } finally {
    cleanup()
  }
})

test('a 402 says how much of the hold is requests in flight and how much is video jobs', () => {
  const { store, cleanup } = tempDataDir()
  try {
    const { key } = store.createKey({ label: 'Video', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: 900_000, monthly: null, total: null }, expiresAt: null })
    const accounting = new GatewayAccounting(store, { holdUsdc: 300_000 })
    const create = accounting.admit(key, undefined, { videoCreate: true })
    assert.ok(create.ok)
    accounting.commitVideo(create.tag, videoJobKey('venice-video', 'job-1'), 600_000)
    accounting.release(create.tag)
    const running = accounting.admit(key)
    assert.ok(running.ok)
    const refused = accounting.admit(key)
    assert.equal(refused.ok, false)
    assert.ok(!refused.ok && refused.breach)
    assert.equal(refused.breach.heldUsdc, 900_000)
    assert.equal(refused.breach.heldRequestsUsdc, 300_000)
    assert.equal(refused.breach.heldVideoUsdc, 600_000)
    assert.deepEqual(accounting.heldBreakdown(key.id), { requestsUsdc: 300_000, videoUsdc: 600_000 })
    accounting.dispose()
  } finally {
    cleanup()
  }
})

test('an accepted video is committed even when the request log cannot be written', async () => {
  const video = await videoGateway(400_000, 1_000_000)
  const finishRequest = video.store.finishRequest.bind(video.store)
  video.store.finishRequest = (tag, result) => { if (result.status === 200) throw new Error('database is locked'); finishRequest(tag, result) }
  try {
    assert.equal((await video.create('job-1')).status, 200)
    await waitFor(() => video.gateway.accounting.heldUsdc(video.key.id) === 400_000)
    assert.equal(video.gateway.accounting.videoJobOwner(videoJobKey('venice-video', 'job-1')), video.key.id)
  } finally {
    await video.close()
  }
})

test('a capped video create whose reservation cannot be stored is refused before it is sent', async () => {
  const video = await videoGateway(400_000, 1_000_000)
  video.store.saveVideoCommitment = () => { throw new Error('database is locked') }
  try {
    const refused = await video.create('job-1')
    assert.equal(refused.status, 503)
    assert.equal(JSON.parse(refused.body).error.code, 'spend_tracking_unavailable')
    assert.deepEqual(video.buyer.caps, [], 'the buyer never saw it')
    assert.equal(video.gateway.accounting.heldUsdc(video.key.id), 0)
  } finally {
    await video.close()
  }
})

test('video creates of capped keys are refused through a buyer that cannot check their price; uncapped keys still create', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await pricedVideoBuyer(2_000_000, 0, '2000000', true)
  const capped = store.createKey({ label: 'Capped', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: 500_000, monthly: null, total: null }, expiresAt: null })
  const open = store.createKey({ label: 'Open', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
  const gateway = await startGateway(store, buyer.port, 100_000, null, 60_000)
  const create = (secret: string, job: string) => request(gateway.port, '/api/v1/video/queue', { method: 'POST', key: secret, body: JSON.stringify({ model: 'seedance', prompt: 'An ant', duration: '8s', job }) })
  try {
    // That buyer would start the $2 video on a key with $0.50 left.
    const refused = await create(capped.secret, 'job-1')
    assert.equal(refused.status, 503)
    assert.equal(JSON.parse(refused.body).error.code, 'buyer_upgrade_required')
    assert.deepEqual(buyer.caps, [], 'never sent')
    assert.equal(gateway.accounting.heldUsdc(capped.key.id), 0)
    // A key without caps has no price to check: its videos still run.
    assert.equal((await create(open.secret, 'job-2')).status, 200)
    assert.equal((await request(gateway.port, '/api/v1/video/retrieve', { method: 'POST', key: open.secret, body: '{"model":"seedance","queue_id":"job-2"}' })).status, 200)
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('a video create refused by the buyer leaves no reservation behind', async () => {
  const video = await videoGateway(600_000, 500_000)
  try {
    assert.equal((await video.create('job-1')).status, 422)
    assert.deepEqual(video.store.listVideoCommitments(Date.now()), [])
    assert.equal(video.gateway.accounting.heldUsdc(video.key.id), 0)
  } finally {
    await video.close()
  }
})

test('a reservation left by a create whose job was never recorded is dropped at startup', () => {
  const { store, cleanup } = tempDataDir()
  try {
    const { key } = store.createKey({ label: 'Video', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: 1_000_000, monthly: null, total: null }, expiresAt: null })
    const before = new GatewayAccounting(store, { holdUsdc: 100_000 })
    // The gateway stops while the create is in flight: no record names its job, so no key can retrieve it.
    assert.ok(before.admit(key, undefined, { videoCreate: true }).ok)
    assert.equal(store.listVideoCommitments(Date.now()).length, 1)
    before.dispose()
    const after = new GatewayAccounting(store, { holdUsdc: 100_000 })
    assert.equal(after.heldUsdc(key.id), 0)
    assert.deepEqual(store.listVideoCommitments(Date.now()), [])
    after.dispose()
  } finally {
    cleanup()
  }
})

test("a video job ID that another key already owns does not take that key's job", () => {
  const { store, cleanup } = tempDataDir()
  try {
    const first = store.createKey({ label: 'A', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: 1_000_000, monthly: null, total: null }, expiresAt: null }).key
    const second = store.createKey({ label: 'B', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: 1_000_000, monthly: null, total: null }, expiresAt: null }).key
    const accounting = new GatewayAccounting(store, { holdUsdc: 100_000 })
    const job = videoJobKey('venice-video', 'job-1')
    for (const [key, amount] of [[first, 600_000], [second, 300_000]] as const) {
      const create = accounting.admit(key, undefined, { videoCreate: true })
      assert.ok(create.ok)
      accounting.commitVideo(create.tag, job, amount)
      accounting.release(create.tag)
    }
    assert.equal(accounting.videoJobOwner(job), first.id)
    assert.equal(accounting.heldUsdc(first.id), 600_000)
    assert.equal(accounting.heldUsdc(second.id), 0)
    assert.deepEqual(store.listVideoCommitments(Date.now()).map((row) => row.job), [job], 'no reservation is left either')
    accounting.dispose()
  } finally {
    cleanup()
  }
})

test('spend without a request ID does not lower what a video job holds', () => {
  const { store, cleanup } = tempDataDir()
  try {
    const { key } = store.createKey({ label: 'Video', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: 5_000_000, monthly: null, total: null }, expiresAt: null })
    const accounting = new GatewayAccounting(store, { holdUsdc: 100_000 })
    const create = accounting.admit(key, undefined, { videoCreate: true })
    assert.ok(create.ok)
    accounting.commitVideo(create.tag, videoJobKey('venice-video', 'job-1'), 600_000)
    accounting.release(create.tag)
    store.startRequest({ tag: 'poll-tag', keyId: key.id, buyerIdentity: DEFAULT_BUYER_IDENTITY, method: 'POST', path: '/api/v1/video/retrieve', model: null, startedAt: 0, video: { action: 'poll', jobId: 'job-1' } })
    // Attributed to the job's poll only because it was the seller's latest request: it may be anything.
    accounting.ingest('boot', [{ seq: 1, tag: 'poll-tag', requestId: null, buyerIdentity: DEFAULT_BUYER_IDENTITY, sellerPeerId: 's', amountUsdc: '200000', inputTokens: '0', cachedInputTokens: '0', outputTokens: '0', outputImages: '0', at: Date.now() }])
    assert.equal(accounting.heldUsdc(key.id), 600_000)
    assert.equal(store.periodSpend(key.id).daily, 200_000)
    accounting.dispose()
  } finally {
    cleanup()
  }
})

test('stored video commitments that cannot be read at startup are read before any capped request', () => {
  const { store, cleanup } = tempDataDir()
  try {
    const { key } = store.createKey({ label: 'Video', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: 1_000_000, monthly: null, total: null }, expiresAt: null })
    store.saveVideoCommitment({ job: videoJobKey('venice-video', 'job-1'), keyId: key.id, memberId: null, workspaceId: key.workspaceId, amountUsdc: 600_000, expiresAt: Date.now() + 60_000, deliveredAt: null })
    const list = store.listVideoCommitments.bind(store)
    let failReads = true
    store.listVideoCommitments = (now) => { if (failReads) throw new Error('database is locked'); return list(now) }
    const accounting = new GatewayAccounting(store, { holdUsdc: 100_000 })
    assert.equal(accounting.videoCommitmentsReady(), false)
    failReads = false
    assert.equal(accounting.videoCommitmentsReady(), true)
    assert.equal(accounting.heldUsdc(key.id), 600_000)
    accounting.dispose()
  } finally {
    cleanup()
  }
})

test('a free video holds nothing for its job', async () => {
  const video = await videoGateway(0, 1_000_000)
  try {
    assert.equal((await video.create('job-free')).status, 200)
    await waitFor(() => video.gateway.accounting.heldUsdc(video.key.id) === 0)
    assert.equal(video.gateway.accounting.videoJobOwner(videoJobKey('venice-video', 'job-free')), video.key.id)
  } finally {
    await video.close()
  }
})

test('a request refused only because a video create is being priced is told to retry, not that the cap is reached', async () => {
  const video = await videoGateway(600_000, 1_000_000, 200)
  try {
    const created = video.create('job-1')
    await waitFor(() => video.gateway.accounting.heldUsdc(video.key.id) === 1_000_000)
    const chat = await request(video.gateway.port, '/v1/chat/completions', { method: 'POST', key: video.secret, body: '{"model":"m"}' })
    assert.equal(chat.status, 429)
    assert.equal(JSON.parse(chat.body).error.code, 'video_pricing_in_progress')
    assert.equal(chat.headers['retry-after'], '5')
    assert.equal((await created).status, 200)
    await waitFor(() => video.gateway.accounting.heldUsdc(video.key.id) === 600_000)
    assert.notEqual((await request(video.gateway.port, '/v1/chat/completions', { method: 'POST', key: video.secret, body: '{"model":"m"}' })).status, 429)
  } finally {
    await video.close()
  }
})

test('a free video can always be polled by its key, even with the caps filled', async () => {
  const video = await videoGateway(0, 1_000_000)
  try {
    assert.equal((await video.create('job-free')).status, 200)
    await waitFor(() => video.gateway.accounting.videoJobOwner(videoJobKey('venice-video', 'job-free')) === video.key.id)
    video.store.startRequest({ tag: 'other', keyId: video.key.id, buyerIdentity: DEFAULT_BUYER_IDENTITY, method: 'POST', path: '/v1/chat/completions', model: null, startedAt: 0 })
    video.gateway.accounting.ingest('boot', [{ seq: 1, tag: 'other', requestId: 'r', buyerIdentity: DEFAULT_BUYER_IDENTITY, sellerPeerId: 's', amountUsdc: '1000000', inputTokens: '0', cachedInputTokens: '0', outputTokens: '0', outputImages: '0', at: Date.now() }])
    assert.equal((await request(video.gateway.port, '/v1/chat/completions', { method: 'POST', key: video.secret, body: '{"model":"m"}' })).status, 402)
    assert.equal((await video.poll('job-free')).status, 200)
  } finally {
    await video.close()
  }
})

test('a recovered video job does not hold again what its delivery was already charged', () => {
  const { store, cleanup } = tempDataDir()
  try {
    const { key } = store.createKey({ label: 'Video', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: 1_000_000, monthly: null, total: null }, expiresAt: null })
    const before = new GatewayAccounting(store, { holdUsdc: 100_000 })
    const create = before.admit(key, undefined, { videoCreate: true })
    assert.ok(create.ok)
    store.startRequest({ tag: create.tag, keyId: key.id, buyerIdentity: DEFAULT_BUYER_IDENTITY, method: 'POST', path: '/api/v1/video/queue', model: null, startedAt: 0, video: { action: 'create', jobId: null } })
    store.recordRequestOutcome(create.tag, { videoJobId: 'job-1' })
    // The job's own commitment is never stored; it is delivered and charged $0.40, then the gateway stops.
    store.startRequest({ tag: 'delivery', keyId: key.id, buyerIdentity: DEFAULT_BUYER_IDENTITY, method: 'POST', path: '/api/v1/video/retrieve', model: null, startedAt: 1, video: { action: 'poll', jobId: 'job-1' } })
    store.recordRequestOutcome('delivery', { videoDelivered: true })
    store.finishRequest('delivery', { status: 200, buyerRequestId: null })
    before.ingest('boot', [{ seq: 1, tag: 'delivery', requestId: 'r', buyerIdentity: DEFAULT_BUYER_IDENTITY, sellerPeerId: 's', amountUsdc: '400000', inputTokens: '0', cachedInputTokens: '0', outputTokens: '0', outputImages: '0', at: Date.now() }])
    before.dispose()
    const after = new GatewayAccounting(store, { holdUsdc: 100_000 })
    const job = videoJobKey('venice-video', 'job-1')
    assert.equal(after.videoJobOwner(job), key.id)
    assert.equal(after.videoJobHeldUsdc(job), 600_000, 'the room it was told about, less its charge')
    const record = store.listVideoCommitments(Date.now()).find((row) => row.job === job)
    assert.notEqual(record?.deliveredAt, null, 'and, delivered, it stops holding the rest an hour later')
    after.dispose()
  } finally {
    cleanup()
  }
})

test("a revoked key's video keeps counting while a download admitted before the revocation can still charge it", () => {
  const { store, cleanup } = tempDataDir()
  try {
    const { key } = store.createKey({ label: 'Video', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
    const accounting = new GatewayAccounting(store, { holdUsdc: 100_000 })
    const job = videoJobKey('venice-video', 'job-1')
    const create = accounting.admit(key)
    assert.ok(create.ok)
    accounting.commitVideo(create.tag, job, 600_000)
    accounting.release(create.tag)
    const download = accounting.admit(key, undefined, { videoJob: job })
    assert.ok(download.ok)
    store.revokeKey(key.id)
    assert.equal(accounting.heldForWorkspace(key.workspaceId), 600_000, 'the running download may still be charged')
    // Delivered: its charge is still to come.
    accounting.videoDelivered(job)
    accounting.release(download.tag)
    assert.equal(accounting.heldForWorkspace(key.workspaceId), 600_000)
    accounting.dispose()
  } finally {
    cleanup()
  }
})

test("a revoked key's undelivered video stops counting once nothing can retrieve it", () => {
  const { store, cleanup } = tempDataDir()
  try {
    const { key } = store.createKey({ label: 'Video', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
    const accounting = new GatewayAccounting(store, { holdUsdc: 100_000 })
    const job = videoJobKey('venice-video', 'job-1')
    const create = accounting.admit(key)
    assert.ok(create.ok)
    accounting.commitVideo(create.tag, job, 600_000)
    accounting.release(create.tag)
    const poll = accounting.admit(key, undefined, { videoJob: job })
    assert.ok(poll.ok)
    store.revokeKey(key.id)
    assert.equal(accounting.heldForWorkspace(key.workspaceId), 600_000)
    accounting.release(poll.tag)
    assert.equal(accounting.heldForWorkspace(key.workspaceId), 0)
    accounting.dispose()
  } finally {
    cleanup()
  }
})

test('a delivered video that is never charged stops holding its price an hour after delivery', () => {
  const { store, cleanup } = tempDataDir()
  let now = Date.UTC(2026, 0, 1)
  try {
    const { key } = store.createKey({ label: 'Video', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: 1_000_000, monthly: null, total: null }, expiresAt: null })
    const accounting = new GatewayAccounting(store, { holdUsdc: 100_000, now: () => now })
    const job = videoJobKey('venice-video', 'job-1')
    const create = accounting.admit(key, undefined, { videoCreate: true })
    assert.ok(create.ok)
    accounting.commitVideo(create.tag, job, 600_000)
    accounting.release(create.tag)
    accounting.videoDelivered(job)
    now += 59 * 60_000
    assert.equal(accounting.heldUsdc(key.id), 600_000, 'its charge may still be on the way')
    now += 2 * 60_000
    assert.equal(accounting.heldUsdc(key.id), 0)
    assert.equal(accounting.videoJobOwner(job), key.id, 'its owner can still download it again')
    accounting.dispose()
    assert.equal(new GatewayAccounting(store, { holdUsdc: 100_000, now: () => now }).heldUsdc(key.id), 0, 'stored that way')
  } finally {
    cleanup()
  }
})

test('a job created while its key had no caps counts once caps are added', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await pricedVideoBuyer(600_000)
  const { key, secret } = store.createKey({ label: 'Video', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
  const gateway = await startGateway(store, buyer.port, 100_000, null, 60_000)
  try {
    assert.equal((await request(gateway.port, '/api/v1/video/queue', { method: 'POST', key: secret, body: '{"model":"seedance","prompt":"An ant","duration":"8s","job":"job-1"}' })).status, 200)
    await waitFor(() => gateway.accounting.heldUsdc(key.id) === 600_000)
    const capped = store.updateKey(key.id, { limits: { daily: 1_000_000, monthly: null, total: null } })
    const next = gateway.accounting.admit(capped, undefined, { videoCreate: true })
    assert.ok(next.ok)
    assert.equal(next.remainingUsdc, 400_000)
    gateway.accounting.release(next.tag)
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('a video create reserves up to the buyer video limit, configured or default', () => {
  const { store, cleanup } = tempDataDir()
  try {
    const { key } = store.createKey({ label: 'Video', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: 20_000_000, monthly: null, total: null }, expiresAt: null })
    for (const [maxVideoRequestUsdc, reserved] of [[undefined, 5_000_000], [10_000_000, 10_000_000], [50_000_000, 20_000_000]] as const) {
      const accounting = new GatewayAccounting(store, { holdUsdc: 100_000, ...(maxVideoRequestUsdc ? { maxVideoRequestUsdc } : {}) })
      const admission = accounting.admit(key, undefined, { videoCreate: true })
      assert.ok(admission.ok)
      assert.equal(admission.remainingUsdc, reserved)
      assert.equal(accounting.heldUsdc(key.id), reserved)
      accounting.dispose()
    }
  } finally {
    cleanup()
  }
})

test('a finished request keeps its remaining hold after its first spend delta', () => {
  const { store, cleanup } = tempDataDir()
  const accounting = new GatewayAccounting(store, { holdUsdc: 300_000, settleGraceMs: 60_000 })
  try {
    const { key } = store.createKey({ label: 'Stream', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
    const admission = accounting.admit(key)
    assert.ok(admission.ok)
    store.startRequest({ tag: admission.tag, keyId: key.id, buyerIdentity: DEFAULT_BUYER_IDENTITY, method: 'POST', path: '/v1/chat/completions', model: null, startedAt: 0 })
    accounting.finish(admission.tag)
    const event = { seq: 1, tag: admission.tag, requestId: 'r', buyerIdentity: DEFAULT_BUYER_IDENTITY, sellerPeerId: 's', amountUsdc: '100000', inputTokens: '0', cachedInputTokens: '0', outputTokens: '0', outputImages: '0', at: 0 }
    accounting.ingest('boot', [event])
    assert.equal(accounting.heldUsdc(key.id), 200_000, 'later deltas of the same request stay covered')
  } finally {
    accounting.dispose()
    cleanup()
  }
})

test('free routes neither reserve holds nor count against caps', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer()
  const { key, secret } = store.createKey({ label: 'Poller', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: 400_000, monthly: null, total: null }, expiresAt: null })
  const gateway = await startGateway(store, buyer.port, 300_000)
  try {
    for (let index = 0; index < 3; index += 1) {
      assert.equal((await request(gateway.port, '/v1/models', { key: secret })).status, 200)
    }
    assert.equal(gateway.accounting.heldUsdc(key.id), 0)
    assert.equal((await request(gateway.port, '/v1/responses', { method: 'POST', key: secret, body: '{}' })).status, 200)
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('gateway fails closed for capped keys when the buyer does not report spend', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer({ spendFeed: false })
  const capped = store.createKey({ label: 'Capped', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: null, monthly: 5_000_000, total: null }, expiresAt: null })
  const open = store.createKey({ label: 'Open', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
  const gateway = await startGateway(store, buyer.port)
  try {
    const response = await request(gateway.port, '/v1/responses', { method: 'POST', key: capped.secret, body: '{}' })
    assert.equal(response.status, 503)
    assert.equal(JSON.parse(response.body).error.code, 'spend_tracking_unavailable')
    assert.equal((await request(gateway.port, '/v1/responses', { method: 'POST', key: open.secret, body: '{}' })).status, 200)
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('generated keys are long random antseed secrets', () => {
  const first = generateApiKey()
  const second = generateApiKey()
  assert.match(first.secret, /^antseed_[A-Za-z0-9_-]{43}$/)
  assert.notEqual(first.secret, second.secret)
  assert.notEqual(first.hash, first.secret)
  assert.ok(first.hint.startsWith('antseed_') && first.hint.includes('…'))
})

const TEAM_WALLET = '0x00000000000000000000000000000000000000aa'
const USDC: X402Asset = {
  network: 'eip155:8453',
  chainId: 8453,
  address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  name: 'USD Coin',
  version: '2',
}

/** Facilitator stand-in: accepts each EIP-3009 nonce once, like the USDC contract. */
async function fakeFacilitator() {
  const calls: string[] = []
  const used = new Set<string>()
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const { paymentPayload } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { paymentPayload: PaymentPayload }
      const { nonce, from } = paymentPayload.payload.authorization
      calls.push(req.url ?? '')
      res.writeHead(200, { 'content-type': 'application/json' })
      if (req.url === '/verify') {
        res.end(JSON.stringify(used.has(`${from}:${nonce}`) ? { isValid: false, invalidReason: 'invalid_transaction_state', payer: from } : { isValid: true, payer: from }))
        return
      }
      // USDC keeps nonces per payer.
      used.add(`${from}:${nonce}`)
      res.end(JSON.stringify({ success: true, transaction: '0xabc', network: USDC.network, payer: from }))
    })
  })
  const port = await listen(server)
  return {
    calls,
    topup: (store: GatewayStore, log?: (message: string) => void, recall?: TopupSettler['recall']): GatewayTopupOptions => ({
      asset: async () => USDC,
      settle: facilitatorSettler(new X402Facilitator({ url: `http://127.0.0.1:${port}` }), store, log, recall),
      minUsdc: 1_000_000,
      maxUsdc: 100_000_000,
    }),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

async function signPayment(payer: Pick<Wallet, 'address' | 'signTypedData'>, required: PaymentRequired, overrides: Partial<{ value: string; to: string; validForSecs: number; nonce: string }> = {}): Promise<string> {
  const accepted = required.accepts[0]!
  const now = Math.floor(Date.now() / 1000)
  const authorization = {
    from: payer.address,
    to: overrides.to ?? accepted.payTo,
    value: overrides.value ?? accepted.amount,
    validAfter: String(now - 5),
    validBefore: String(now + (overrides.validForSecs ?? 300)),
    nonce: overrides.nonce ?? `0x${randomBytes(32).toString('hex')}`,
  }
  const signature = await payer.signTypedData(
    { name: USDC.name, version: USDC.version, chainId: USDC.chainId, verifyingContract: USDC.address },
    {
      TransferWithAuthorization: [
        { name: 'from', type: 'address' },
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' },
        { name: 'validBefore', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' },
      ],
    },
    authorization,
  )
  const payment: PaymentPayload = { x402Version: 2, resource: required.resource, accepted, payload: { signature, authorization } }
  return encodeHeaderJson(payment)
}

test('x402 top-up: 402 names the key wallet, a signed payment is settled and credited once', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer()
  const facilitator = await fakeFacilitator()
  const team = store.createKey({ label: 'Team', buyerIdentity: 'team-a', limits: NO_LIMITS, expiresAt: null, topupEnabled: true })
  const gateway = await startGateway(store, buyer.port, 300_000, facilitator.topup(store))
  const topup = (headers: http.OutgoingHttpHeaders = {}) =>
    request(gateway.port, '/v1/key/topup', { method: 'POST', key: team.secret, body: '{"amount_usd":"5"}', headers })
  try {
    const challenge = await topup()
    assert.equal(challenge.status, 402)
    const required = decodeHeaderJson<PaymentRequired>(challenge.headers['payment-required'] as string)!
    assert.equal(required.x402Version, 2)
    assert.equal(required.accepts[0]!.payTo.toLowerCase(), TEAM_WALLET)
    assert.equal(required.accepts[0]!.amount, '5000000')
    assert.equal(required.accepts[0]!.network, 'eip155:8453')

    const payer = Wallet.createRandom()
    const signature = await signPayment(payer, required)
    const paid = await topup({ 'payment-signature': signature })
    assert.equal(paid.status, 200)
    assert.equal(JSON.parse(paid.body).data.topped_up_usd, '5.000000')
    const settlement = decodeHeaderJson<SettlementResponse>(paid.headers['payment-response'] as string)!
    assert.equal(settlement.success, true)
    assert.equal(settlement.payer, payer.address)
    assert.deepEqual(facilitator.calls, ['/verify', '/settle'])
    assert.equal(store.usageStats(team.key.id).creditedUsdc, 5_000_000)

    // Replaying the same authorization fails on-chain and is not credited twice.
    const replay = await topup({ 'payment-signature': signature })
    assert.equal(replay.status, 402)
    assert.equal(store.usageStats(team.key.id).creditedUsdc, 5_000_000)

    const info = JSON.parse((await request(gateway.port, '/v1/key', { key: team.secret })).body).data
    assert.equal(info.usage.topped_up_usd, '5.000000')
    assert.equal(buyer.captured.length, 0, 'top-ups never reach the buyer')
  } finally {
    await gateway.stop()
    await buyer.close()
    await facilitator.close()
    cleanup()
  }
})

test('x402 top-up rejects payments that do not match before asking the facilitator', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer()
  const facilitator = await fakeFacilitator()
  const team = store.createKey({ label: 'Team', buyerIdentity: 'team-a', limits: NO_LIMITS, expiresAt: null, topupEnabled: true })
  const gateway = await startGateway(store, buyer.port, 300_000, facilitator.topup(store))
  const topup = (headers: http.OutgoingHttpHeaders = {}, body = '{"amount_usd":"5"}') =>
    request(gateway.port, '/v1/key/topup', { method: 'POST', key: team.secret, body, headers })
  try {
    const required = decodeHeaderJson<PaymentRequired>((await topup()).headers['payment-required'] as string)!
    const payer = Wallet.createRandom()
    const reasonFor = async (signature: string) =>
      decodeHeaderJson<PaymentRequired>((await topup({ 'payment-signature': signature })).headers['payment-required'] as string)!.error

    assert.equal(await reasonFor(await signPayment(payer, required, { value: '1000000' })), 'invalid_exact_evm_payload_authorization_value_mismatch')
    assert.equal(await reasonFor(await signPayment(payer, required, { to: Wallet.createRandom().address })), 'invalid_exact_evm_payload_recipient_mismatch')
    const forged = decodeHeaderJson<PaymentPayload>(await signPayment(payer, required))!
    forged.payload.authorization.from = Wallet.createRandom().address
    assert.equal(await reasonFor(encodeHeaderJson(forged)), 'invalid_exact_evm_payload_signature')
    const malformed = decodeHeaderJson<PaymentPayload>(await signPayment(payer, required))!
    malformed.payload.authorization.validBefore = 'never'
    assert.equal(await reasonFor(encodeHeaderJson(malformed)), 'invalid_payload')
    assert.deepEqual(facilitator.calls, [])

    assert.equal((await topup({}, '{"amount_usd":"0.5"}')).status, 400)
    assert.equal(store.usageStats(team.key.id).creditedUsdc, 0)
  } finally {
    await gateway.stop()
    await buyer.close()
    await facilitator.close()
    cleanup()
  }
})

test('x402 top-up accepts a smart-account payer whose contract approves the signature (ERC-1271)', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer()
  const facilitator = await fakeFacilitator()
  const team = store.createKey({ label: 'Team', buyerIdentity: 'team-a', limits: NO_LIMITS, expiresAt: null, topupEnabled: true })
  // A smart account approves digests its owner key signed, behind a one-byte
  // validator prefix: 66 bytes, as EIP-7702 accounts sign. ECDSA recovery of
  // such a signature never yields the account's address.
  const owner = Wallet.createRandom()
  const account = Wallet.createRandom().address
  const checked: string[] = []
  let chainDown = false
  const checkContractSignature: ContractSignatureCheck = async (address, digest, signature) => {
    checked.push(address)
    if (chainDown) throw new Error('every RPC endpoint is backing off')
    return address.toLowerCase() === account.toLowerCase()
      && signature.startsWith('0x00') && signature.length === 2 + 66 * 2
      && recoverAddress(digest, `0x${signature.slice(4)}`) === owner.address
  }
  const smartAccount = {
    address: account,
    signTypedData: async (...args: Parameters<Wallet['signTypedData']>) => `0x00${(await owner.signTypedData(...args)).slice(2)}`,
  }
  const gateway = await startGateway(store, buyer.port, 300_000, { ...facilitator.topup(store), checkContractSignature })
  const topup = (headers: http.OutgoingHttpHeaders = {}) =>
    request(gateway.port, '/v1/key/topup', { method: 'POST', key: team.secret, body: '{"amount_usd":"5"}', headers })
  const reasonFor = async (signature: string) =>
    decodeHeaderJson<PaymentRequired>((await topup({ 'payment-signature': signature })).headers['payment-required'] as string)!.error
  try {
    const required = decodeHeaderJson<PaymentRequired>((await topup()).headers['payment-required'] as string)!

    const paid = await topup({ 'payment-signature': await signPayment(smartAccount, required) })
    const refusal = paid.headers['payment-required'] && decodeHeaderJson<PaymentRequired>(paid.headers['payment-required'] as string)!.error
    assert.equal(paid.status, 200, `refused: ${refusal}`)
    assert.equal(decodeHeaderJson<SettlementResponse>(paid.headers['payment-response'] as string)!.payer, account)
    assert.deepEqual(checked, [account])
    assert.deepEqual(facilitator.calls, ['/verify', '/settle'])
    assert.equal(store.usageStats(team.key.id).creditedUsdc, 5_000_000)

    // The same signature naming another payer: that address does not approve it.
    const forged = decodeHeaderJson<PaymentPayload>(await signPayment(smartAccount, required))!
    forged.payload.authorization.from = Wallet.createRandom().address
    assert.equal(await reasonFor(encodeHeaderJson(forged)), 'invalid_exact_evm_payload_signature')

    // A signature that is not hex is refused without asking the chain.
    const garbled = decodeHeaderJson<PaymentPayload>(await signPayment(smartAccount, required))!
    garbled.payload.signature = 'not-a-signature'
    checked.length = 0
    assert.equal(await reasonFor(encodeHeaderJson(garbled)), 'invalid_exact_evm_payload_signature')
    assert.deepEqual(checked, [])

    // Hex of odd length is not bytes either, so the ERC-1271 call could not encode it.
    garbled.payload.signature = '0xabc'
    assert.equal(await reasonFor(encodeHeaderJson(garbled)), 'invalid_exact_evm_payload_signature')
    assert.deepEqual(checked, [])

    // The chain cannot be read: refused before the facilitator, not called a bad signature.
    chainDown = true
    assert.equal(await reasonFor(await signPayment(smartAccount, required)), 'unexpected_verify_error')
    assert.ok(gateway.logs.some((line) => line.includes('smart-account signature check failed')))
    assert.deepEqual(facilitator.calls, ['/verify', '/settle'])

    // An ECDSA signature by the payer itself is accepted without asking the chain.
    checked.length = 0
    assert.equal((await topup({ 'payment-signature': await signPayment(Wallet.createRandom(), required) })).status, 200)
    assert.deepEqual(checked, [])
    assert.equal(store.usageStats(team.key.id).creditedUsdc, 10_000_000)
  } finally {
    await gateway.stop()
    await buyer.close()
    await facilitator.close()
    cleanup()
  }
})

/**
 * The chain as network settlement reads it: every payment gets the outcomes in `script`, one per read,
 * the last one repeating. Each read is recorded.
 */
function fakeTopupChain(script: TopupChainOutcome[] = [{ state: 'open' }]) {
  const reads: TopupPaymentOnChain[] = []
  const state = { script }
  const chain: TopupChain = {
    head: async () => 1_000,
    outcome: async (payment) => {
      reads.push(payment)
      const next = state.script.length > 1 ? state.script.shift()! : state.script[0]!
      return next
    },
  }
  return { chain, reads, set: (outcomes: TopupChainOutcome[]) => { state.script = outcomes } }
}

/** A buyer's `POST /_antseed/deposits/transfer`: records each call and answers with `answer`. */
async function fakeTransferBuyer(answer: { status: number; body: unknown }) {
  const calls: Array<{ secret?: string; body: { identity?: string; transfer?: Record<string, unknown> } }> = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      if (req.url !== '/_antseed/deposits/transfer' || req.method !== 'POST') {
        res.writeHead(404).end()
        return
      }
      calls.push({ secret: req.headers['x-antseed-gateway-auth'] as string | undefined, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
      res.writeHead(answer.status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(answer.body))
    })
  })
  const port = await listen(server)
  return { port, calls, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

const HANDED_ON = { status: 200, body: { ok: true, address: TEAM_WALLET, attempted: 1, accepted: true } }
const PAID_TX = `0x${'ab'.repeat(32)}`

function networkTopup(store: GatewayStore, buyerPort: number, chain: TopupChain, extra: Partial<GatewayTopupOptions> = {}) {
  const settlement = new NetworkTopupSettlement({ store, network: USDC.network, chain, buyerPort, secret: 'control-secret', answerWaitMs: 60, pollMs: 10 })
  const topup: GatewayTopupOptions = { asset: async () => USDC, settle: settlement, minUsdc: 1_000_000, maxUsdc: 100_000_000, ...extra }
  return { settlement, topup }
}

/** A gateway with network top-ups, a key on team-a that allows them, and a `topup` call for it. */
async function networkGateway(chainScript: TopupChainOutcome[], buyerAnswer: { status: number; body: unknown } = HANDED_ON, extra: Partial<GatewayTopupOptions> = {}) {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer()
  const transfers = await fakeTransferBuyer(buyerAnswer)
  const chain = fakeTopupChain(chainScript)
  const { settlement, topup: options } = networkTopup(store, transfers.port, chain.chain, extra)
  const team = store.createKey({ label: 'Team', buyerIdentity: 'team-a', limits: NO_LIMITS, expiresAt: null, topupEnabled: true })
  const gateway = await startGateway(store, buyer.port, 300_000, options)
  const topup = (headers: http.OutgoingHttpHeaders = {}, secret = team.secret, amount = '5') =>
    request(gateway.port, '/v1/key/topup', { method: 'POST', key: secret, body: `{"amount_usd":"${amount}"}`, headers })
  const required = decodeHeaderJson<PaymentRequired>((await topup()).headers['payment-required'] as string)!
  return {
    store, team, chain, transfers, settlement, topup, required,
    close: async () => {
      await gateway.stop()
      await buyer.close()
      await transfers.close()
      cleanup()
    },
  }
}

test('x402 top-up settled by the network: the buyer relays the payment, and the gateway answers 200 once the chain shows it paid', async () => {
  const net = await networkGateway([{ state: 'open' }, { state: 'paid', transaction: PAID_TX }])
  try {
    const payer = Wallet.createRandom()
    const signature = await signPayment(payer, net.required)
    const paid = await net.topup({ 'payment-signature': signature })
    assert.equal(paid.status, 200, paid.body)
    const data = JSON.parse(paid.body).data
    assert.equal(data.status, 'paid')
    assert.equal(data.transaction, PAID_TX)
    assert.equal(data.credits_available, 'within about a minute')
    const settlement = decodeHeaderJson<SettlementResponse>(paid.headers['payment-response'] as string)!
    assert.deepEqual(settlement, { success: true, transaction: PAID_TX, network: 'eip155:8453', payer: payer.address })
    assert.equal(net.store.usageStats(net.team.key.id).creditedUsdc, 5_000_000)

    // The buyer got the checked authorization, for the key's identity, with the control secret.
    const sent = decodeHeaderJson<PaymentPayload>(signature)!.payload
    assert.equal(net.transfers.calls.length, 1)
    assert.equal(net.transfers.calls[0]!.secret, 'control-secret')
    assert.equal(net.transfers.calls[0]!.body.identity, 'team-a')
    assert.deepEqual(net.transfers.calls[0]!.body.transfer, {
      from: sent.authorization.from,
      value: '5000000',
      validAfter: Number(sent.authorization.validAfter),
      validBefore: Number(sent.authorization.validBefore),
      nonce: sent.authorization.nonce,
      signature: sent.signature,
    })
    // The chain is asked about exactly that payment, into the key's wallet, from before it was handed on.
    const read = net.chain.reads.at(-1)!
    assert.deepEqual({ ...read, payer: read.payer.toLowerCase(), payTo: read.payTo.toLowerCase() }, {
      payer: sent.authorization.from.toLowerCase(), payTo: TEAM_WALLET, value: 5_000_000n, nonce: sent.authorization.nonce,
      validBefore: Number(sent.authorization.validBefore), fromBlock: 995,
    })

    // The same payment again is answered from its record: the same transaction, credited once, never relayed again.
    const again = await net.topup({ 'payment-signature': signature })
    assert.equal(again.status, 200)
    assert.equal(JSON.parse(again.body).data.transaction, PAID_TX)
    assert.equal(net.transfers.calls.length, 1)
    assert.equal(net.store.usageStats(net.team.key.id).creditedUsdc, 5_000_000)
  } finally {
    await net.close()
  }
})

test('x402 top-up settled by the network: a payment not landed yet is a 202, settled later from the chain alone, for the key it was sent for', async () => {
  const net = await networkGateway([{ state: 'open' }])
  const second = net.store.createKey({ label: 'Second', buyerIdentity: 'team-a', limits: NO_LIMITS, expiresAt: null, topupEnabled: true })
  try {
    const signature = await signPayment(Wallet.createRandom(), net.required)
    const pending = await net.topup({ 'payment-signature': signature })
    assert.equal(pending.status, 202, pending.body)
    assert.equal(JSON.parse(pending.body).data.status, 'pending')
    assert.equal(pending.headers['retry-after'], '15')
    assert.equal(net.store.usageStats(net.team.key.id).creditedUsdc, 0)

    // Nobody asks again: the resolver books it once the chain shows it paid, even from a new process.
    net.chain.set([{ state: 'paid', transaction: PAID_TX }])
    const restarted = networkTopup(net.store, net.transfers.port, net.chain.chain).settlement
    await restarted.resolvePending()
    assert.equal(net.store.usageStats(net.team.key.id).creditedUsdc, 5_000_000)

    // The payer resends it on another key of the same wallet: answered, booked to the first key only.
    const retried = await net.topup({ 'payment-signature': signature }, second.secret)
    assert.equal(retried.status, 200)
    assert.equal(net.store.usageStats(second.key.id).creditedUsdc, 0)
    assert.equal(net.store.usageStats(net.team.key.id).creditedUsdc, 5_000_000)
    assert.equal(net.transfers.calls.length, 1)
  } finally {
    await net.close()
  }
})

test('x402 top-up settled by the network: a payment handed on is recognized after it expired, never asked for again', async () => {
  const net = await networkGateway([{ state: 'paid', transaction: PAID_TX }])
  try {
    // Sent earlier, its answer lost; it expired since. The record keeps it.
    const payment = decodeHeaderJson<PaymentPayload>(await signPayment(Wallet.createRandom(), net.required, { validForSecs: -1 }))!
    const { authorization } = payment.payload
    net.store.insertTopupPayment({
      network: 'eip155:8453', payer: authorization.from, nonce: authorization.nonce, keyId: net.team.key.id, buyerIdentity: 'team-a',
      payTo: TEAM_WALLET, amountUsdc: 5_000_000, validBefore: Number(authorization.validBefore), fromBlock: 900,
      signatureHash: keccak256(payment.payload.signature), createdAt: Date.now() - 60_000,
    })
    const recalled = await net.topup({ 'payment-signature': encodeHeaderJson(payment) })
    assert.equal(recalled.status, 200, recalled.body)
    assert.equal(net.store.usageStats(net.team.key.id).creditedUsdc, 5_000_000)

    // An expired payment it never saw is refused, before the buyer or the chain.
    const unseen = await net.topup({ 'payment-signature': await signPayment(Wallet.createRandom(), net.required, { validForSecs: -1 }) })
    assert.equal(unseen.status, 402)
    assert.equal(JSON.parse(unseen.body).error, 'invalid_exact_evm_payload_authorization_valid_before')
    assert.equal(net.transfers.calls.length, 0)
  } finally {
    await net.close()
  }
})

test('x402 top-up settled by the network: a 402 after handing it on only once the chain proves it can never pay', async () => {
  const cases: Array<[TopupChainOutcome, RegExp]> = [
    [{ state: 'expired' }, /^settlement_failed/],
    [{ state: 'not-paid', reason: 'cancelled' }, /^payment_already_used/],
    [{ state: 'not-paid', reason: 'used-otherwise' }, /^payment_already_used/],
  ]
  for (const [decided, error] of cases) {
    const net = await networkGateway([{ state: 'open' }])
    try {
      const signature = await signPayment(Wallet.createRandom(), net.required)
      // Open and unknown are not an answer: the payer is told to wait.
      assert.equal((await net.topup({ 'payment-signature': signature })).status, 202)
      net.chain.set([{ state: 'unknown' }])
      assert.equal((await net.topup({ 'payment-signature': signature })).status, 202)
      net.chain.set([decided])
      const refused = await net.topup({ 'payment-signature': signature })
      assert.equal(refused.status, 402, decided.state)
      assert.match(JSON.parse(refused.body).error, error)
      assert.equal(net.store.usageStats(net.team.key.id).creditedUsdc, 0)
      const payment = decodeHeaderJson<PaymentPayload>(signature)!.payload.authorization
      assert.equal(net.store.getTopupPayment('eip155:8453', payment.from, payment.nonce)?.status, 'not_paid')
    } finally {
      await net.close()
    }
  }
})

test('x402 top-up settled by the network: refused before anyone saw it is a 402 that says why, and the same payment may be sent again', async () => {
  const cases: Array<[{ status: number; body: unknown }, RegExp]> = [
    [{ status: 409, body: { ok: false, code: 'credit-limit', maxBaseUnits: '3050000' } }, /^credit_limit_exceeded: this key's wallet can take at most \$3\.05 right now$/],
    [{ status: 409, body: { ok: false, code: 'below-minimum' } }, /^amount_below_minimum/],
    [{ status: 409, body: { ok: false, code: 'no-relayer' } }, /^settlement_unavailable/],
    [{ status: 503, body: { ok: false, reason: 'no-watcher' } }, /^settlement_unavailable/],
  ]
  for (const [answer, error] of cases) {
    const net = await networkGateway([{ state: 'open' }], answer)
    try {
      const signature = await signPayment(Wallet.createRandom(), net.required)
      const refused = await net.topup({ 'payment-signature': signature })
      assert.equal(refused.status, 402)
      assert.match(JSON.parse(refused.body).error, error)
      const payment = decodeHeaderJson<PaymentPayload>(signature)!.payload.authorization
      assert.equal(net.store.getTopupPayment('eip155:8453', payment.from, payment.nonce), null)
      // Nothing went anywhere, so the same payment is handed to the buyer again.
      await net.topup({ 'payment-signature': signature })
      assert.equal(net.transfers.calls.length, 2)
    } finally {
      await net.close()
    }
  }
})

test('x402 top-up settled by the network: a buyer that answers badly or not at all leaves the payment to the chain', async () => {
  const net = await networkGateway([{ state: 'open' }], { status: 502, body: { ok: false, error: 'relay failed' } })
  try {
    const signature = await signPayment(Wallet.createRandom(), net.required)
    assert.equal((await net.topup({ 'payment-signature': signature })).status, 202)
    const payment = decodeHeaderJson<PaymentPayload>(signature)!.payload.authorization
    assert.equal(net.store.getTopupPayment('eip155:8453', payment.from, payment.nonce)?.status, 'pending')
  } finally {
    await net.close()
  }

  // A buyer that cannot be reached at all never saw the payment.
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer()
  const closed = await fakeTransferBuyer(HANDED_ON)
  await closed.close()
  const { topup } = networkTopup(store, closed.port, fakeTopupChain().chain)
  const team = store.createKey({ label: 'Team', buyerIdentity: 'team-a', limits: NO_LIMITS, expiresAt: null, topupEnabled: true })
  const gateway = await startGateway(store, buyer.port, 300_000, topup)
  try {
    const call = (headers: http.OutgoingHttpHeaders = {}) => request(gateway.port, '/v1/key/topup', { method: 'POST', key: team.secret, body: '{"amount_usd":"5"}', headers })
    const required = decodeHeaderJson<PaymentRequired>((await call()).headers['payment-required'] as string)!
    const refused = await call({ 'payment-signature': await signPayment(Wallet.createRandom(), required) })
    assert.equal(refused.status, 402)
    assert.match(JSON.parse(refused.body).error, /^settlement_unavailable/)
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('x402 top-up settled by the network: a payment already used, or its nonce reused for another amount, is never handed on', async () => {
  const net = await networkGateway([{ state: 'not-paid', reason: 'used-otherwise' }])
  try {
    const refused = await net.topup({ 'payment-signature': await signPayment(Wallet.createRandom(), net.required) })
    assert.equal(refused.status, 402)
    assert.match(JSON.parse(refused.body).error, /^payment_already_used/)
    assert.equal(net.transfers.calls.length, 0)

    // A nonce already handed on for $5, signed again for $6: another payment, and only one can land.
    net.chain.set([{ state: 'open' }])
    const payer = Wallet.createRandom()
    const first = decodeHeaderJson<PaymentPayload>(await signPayment(payer, net.required))!
    assert.equal((await net.topup({ 'payment-signature': encodeHeaderJson(first) })).status, 202)
    const sixRequired = decodeHeaderJson<PaymentRequired>((await net.topup({}, net.team.secret, '6')).headers['payment-required'] as string)!
    const six = await signPayment(payer, sixRequired, { nonce: first.payload.authorization.nonce })
    const reused = await net.topup({ 'payment-signature': six }, net.team.secret, '6')
    assert.equal(reused.status, 402)
    assert.match(JSON.parse(reused.body).error, /^payment_already_used/)
    assert.equal(net.transfers.calls.length, 1)
  } finally {
    await net.close()
  }
})

test('x402 top-up settled by the network: two payers who chose the same nonce are both credited', async () => {
  const net = await networkGateway([{ state: 'open' }, { state: 'paid', transaction: PAID_TX }])
  try {
    const nonce = '0x' + '5e'.repeat(32)
    for (const payer of [Wallet.createRandom(), Wallet.createRandom()]) {
      net.chain.set([{ state: 'open' }, { state: 'paid', transaction: PAID_TX }])
      const paid = await net.topup({ 'payment-signature': await signPayment(payer, net.required, { nonce }) })
      assert.equal(paid.status, 200, paid.body)
    }
    assert.equal(net.store.usageStats(net.team.key.id).creditedUsdc, 10_000_000)
  } finally {
    await net.close()
  }
})

test('x402 top-up settled by a facilitator: two payers who chose the same nonce are both credited', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer()
  const facilitator = await fakeFacilitator()
  const team = store.createKey({ label: 'Team', buyerIdentity: 'team-a', limits: NO_LIMITS, expiresAt: null, topupEnabled: true })
  const gateway = await startGateway(store, buyer.port, 300_000, facilitator.topup(store))
  const topup = (headers: http.OutgoingHttpHeaders = {}) =>
    request(gateway.port, '/v1/key/topup', { method: 'POST', key: team.secret, body: '{"amount_usd":"5"}', headers })
  try {
    const required = decodeHeaderJson<PaymentRequired>((await topup()).headers['payment-required'] as string)!
    const nonce = '0x' + '5e'.repeat(32)
    for (const payer of [Wallet.createRandom(), Wallet.createRandom()]) {
      const paid = await topup({ 'payment-signature': await signPayment(payer, required, { nonce }) })
      assert.equal(paid.status, 200, paid.body)
    }
    assert.equal(store.usageStats(team.key.id).creditedUsdc, 10_000_000)
  } finally {
    await gateway.stop()
    await buyer.close()
    await facilitator.close()
    cleanup()
  }
})

test('x402 top-up: after a switch to a facilitator, a payment still pending on the network sent again through another key is credited only to its first key', async () => {
  const net = await networkGateway([{ state: 'open' }])
  const facilitator = await fakeFacilitator()
  const buyer = await fakeBuyer()
  // The gateway restarts with a facilitator; the network settlement still answers what it handed on.
  const gateway = await startGateway(net.store, buyer.port, 300_000, facilitator.topup(net.store, undefined, (payment, requirements) => net.settlement.recall(payment, requirements)))
  const other = net.store.createKey({ label: 'Other', buyerIdentity: 'team-a', limits: NO_LIMITS, expiresAt: null, topupEnabled: true })
  try {
    const signature = await signPayment(Wallet.createRandom(), net.required)
    assert.equal((await net.topup({ 'payment-signature': signature })).status, 202)

    net.chain.set([{ state: 'paid', transaction: PAID_TX }])
    const again = await request(gateway.port, '/v1/key/topup', { method: 'POST', key: other.secret, body: '{"amount_usd":"5"}', headers: { 'payment-signature': signature } })
    assert.equal(again.status, 200, again.body)
    assert.deepEqual(facilitator.calls, [])
    assert.equal(net.store.usageStats(net.team.key.id).creditedUsdc, 5_000_000)
    assert.equal(net.store.usageStats(other.key.id).creditedUsdc, 0)
  } finally {
    await gateway.stop()
    await buyer.close()
    await facilitator.close()
    await net.close()
  }
})

test('x402 top-up: a payment sent again with a signature that is not hex is refused as a bad signature, not a server error', async () => {
  const net = await networkGateway([{ state: 'open' }])
  try {
    const payment = decodeHeaderJson<PaymentPayload>(await signPayment(Wallet.createRandom(), net.required))!
    assert.equal((await net.topup({ 'payment-signature': encodeHeaderJson(payment) })).status, 202)
    for (const signature of ['0xzz', '0x' + 'a'.repeat(129), 'not hex']) {
      payment.payload.signature = signature
      const answer = await net.topup({ 'payment-signature': encodeHeaderJson(payment) })
      assert.equal(answer.status, 402, `${signature}: ${answer.body}`)
      assert.equal(decodeHeaderJson<PaymentRequired>(answer.headers['payment-required'] as string)!.error, 'invalid_exact_evm_payload_signature')
    }
  } finally {
    await net.close()
  }
})

test('x402 top-up settled by the network: only the reader\'s own chain resolves its pending payments', async () => {
  const net = await networkGateway([{ state: 'open' }])
  try {
    net.store.insertTopupPayment({
      network: 'eip155:84532', payer: '0x' + '1'.repeat(40), nonce: '0x' + '1'.repeat(64), keyId: net.team.key.id,
      buyerIdentity: 'team-a', payTo: TEAM_WALLET, amountUsdc: 5_000_000, validBefore: 1, fromBlock: 1,
      signatureHash: '0x' + '0'.repeat(64), createdAt: 0,
    })
    net.chain.set([{ state: 'expired' }])
    await net.settlement.resolvePending()
    // A payment made on another chain is never read from this one, nor marked expired by it.
    assert.equal(net.store.pendingTopupPayments('eip155:84532').length, 1)
    assert.equal(net.store.pendingTopupPayments(USDC.network).length, 0)
    assert.equal(net.store.usageStats(net.team.key.id).creditedUsdc, 0)
  } finally {
    await net.close()
  }
})

test('x402 top-up settled by the network: a smart account that changed its signer since still gets its answer', async () => {
  let approved = true
  const short = '0x' + '5a'.repeat(20)
  const checkContractSignature: ContractSignatureCheck = async (_address, _digest, signature) => approved && signature === short
  const net = await networkGateway([{ state: 'open' }], HANDED_ON, { checkContractSignature })
  try {
    const payment = decodeHeaderJson<PaymentPayload>(await signPayment(Wallet.createRandom(), net.required))!
    payment.payload.signature = short
    assert.equal((await net.topup({ 'payment-signature': encodeHeaderJson(payment) })).status, 202)
    // It landed while approved; the account no longer approves that signature.
    approved = false
    net.chain.set([{ state: 'paid', transaction: PAID_TX }])
    const recalled = await net.topup({ 'payment-signature': encodeHeaderJson(payment) })
    assert.equal(recalled.status, 200, recalled.body)
    // Another signature under the same nonce is not the same payment.
    payment.payload.signature = '0x' + '5b'.repeat(20)
    const other = await net.topup({ 'payment-signature': encodeHeaderJson(payment) })
    assert.equal(other.status, 402)
    assert.match(JSON.parse(other.body).error, /^payment_already_used/)
  } finally {
    await net.close()
  }
})

test('x402 top-up settled by the network: a paid payment the ledger cannot book yet is answered paid and booked later, once', async () => {
  const net = await networkGateway([{ state: 'open' }])
  try {
    const signature = await signPayment(Wallet.createRandom(), net.required)
    assert.equal((await net.topup({ 'payment-signature': signature })).status, 202)
    net.chain.set([{ state: 'paid', transaction: PAID_TX }])
    const record = net.store.recordLedgerEntry.bind(net.store)
    net.store.recordLedgerEntry = () => { throw new Error('disk full') }
    const paid = await net.topup({ 'payment-signature': signature })
    assert.equal(paid.status, 200, paid.body)
    const authorization = decodeHeaderJson<PaymentPayload>(signature)!.payload.authorization
    assert.equal(net.store.getTopupPayment('eip155:8453', authorization.from, authorization.nonce)?.status, 'pending', 'paid and booked together, or neither')
    net.store.recordLedgerEntry = record
    await net.settlement.resolvePending()
    await net.settlement.resolvePending()
    assert.equal(net.store.getTopupPayment('eip155:8453', authorization.from, authorization.nonce)?.status, 'paid')
    assert.equal(net.store.usageStats(net.team.key.id).creditedUsdc, 5_000_000)
  } finally {
    await net.close()
  }
})

test('x402 top-up settled by the network: pending payments take turns, so one never decided cannot hold back the rest', async () => {
  const net = await networkGateway([{ state: 'open' }])
  try {
    for (let i = 0; i < 3; i++) {
      net.store.insertTopupPayment({
        network: 'eip155:8453', payer: '0x' + String(i + 1).repeat(40), nonce: '0x' + String(i + 1).repeat(64), keyId: net.team.key.id,
        buyerIdentity: 'team-a', payTo: TEAM_WALLET, amountUsdc: 5_000_000, validBefore: 2_000_000_000, fromBlock: 1,
        signatureHash: '0x' + '0'.repeat(64), createdAt: i,
      })
    }
    const first = net.store.pendingTopupPayments(USDC.network, 1)[0]!
    net.store.markTopupPaymentChecked(first, 10)
    assert.notEqual(net.store.pendingTopupPayments(USDC.network, 1)[0]!.nonce, first.nonce)
  } finally {
    await net.close()
  }
})

test('x402 top-up settled by the network: a payment valid too briefly or too long is refused before the buyer sees it', async () => {
  const net = await networkGateway([{ state: 'open' }, { state: 'paid', transaction: PAID_TX }])
  try {
    // Valid for longer than a facilitator needs, but not long enough for a relayer to take it; and
    // valid for longer than the network takes to decide it.
    for (const validForSecs of [30, 3_600]) {
      const refused = await net.topup({ 'payment-signature': await signPayment(Wallet.createRandom(), net.required, { validForSecs }) })
      assert.equal(refused.status, 402)
      assert.equal(JSON.parse(refused.body).error, 'invalid_exact_evm_payload_authorization_valid_before')
    }
    assert.equal(net.transfers.calls.length, 0)
    const paid = await net.topup({ 'payment-signature': await signPayment(Wallet.createRandom(), net.required, { validForSecs: 300 }) })
    assert.equal(paid.status, 200)
    assert.equal(net.transfers.calls.length, 1)
  } finally {
    await net.close()
  }
})

test('x402 top-up: a payment header that is JSON of the wrong shape is a 400, not a server error', async () => {
  const net = await networkGateway([{ state: 'open' }])
  try {
    for (const value of [{}, { x402Version: 2, accepted: {}, payload: { authorization: 7 } }, []]) {
      const reply = await net.topup({ 'payment-signature': encodeHeaderJson(value) })
      assert.equal(reply.status, 400, JSON.stringify(value))
    }
    assert.equal(net.transfers.calls.length, 0)
  } finally {
    await net.close()
  }
})

test('x402 top-up settled by the network: a smart account\'s short signature reaches the buyer unchanged, an oversized one is refused', async () => {
  // The account's contract approves a 20-byte signature of its own design.
  const short = '0x' + '5a'.repeat(20)
  const checkContractSignature: ContractSignatureCheck = async (_address, _digest, signature) => signature === short
  const net = await networkGateway([{ state: 'open' }, { state: 'paid', transaction: PAID_TX }], HANDED_ON, { checkContractSignature })
  try {
    const payment = decodeHeaderJson<PaymentPayload>(await signPayment(Wallet.createRandom(), net.required))!
    payment.payload.signature = short
    const paid = await net.topup({ 'payment-signature': encodeHeaderJson(payment) })
    assert.equal(paid.status, 200, paid.body)
    assert.equal(net.transfers.calls[0]!.body.transfer!.signature, short)
    // Longer than a relayed transfer carries: refused here, before the buyer.
    payment.payload.signature = '0x' + '5a'.repeat(MAX_TRANSFER_SIGNATURE_BYTES + 1)
    payment.payload.authorization.nonce = '0x' + '77'.repeat(32)
    const refused = await net.topup({ 'payment-signature': encodeHeaderJson(payment) })
    assert.equal(JSON.parse(refused.body).error, 'invalid_exact_evm_payload_signature')
    assert.equal(net.transfers.calls.length, 1)
  } finally {
    await net.close()
  }
})

test('x402 top-up still answers 200 when the settled payment cannot be booked', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer()
  const facilitator = await fakeFacilitator()
  const team = store.createKey({ label: 'Team', buyerIdentity: 'team-a', limits: NO_LIMITS, expiresAt: null, topupEnabled: true })
  const logs: string[] = []
  const gateway = await startGateway(store, buyer.port, 300_000, facilitator.topup(store, (line) => logs.push(line)))
  const topup = (headers: http.OutgoingHttpHeaders = {}) =>
    request(gateway.port, '/v1/key/topup', { method: 'POST', key: team.secret, body: '{"amount_usd":"5"}', headers })
  try {
    const required = decodeHeaderJson<PaymentRequired>((await topup()).headers['payment-required'] as string)!
    store.recordLedgerEntry = () => { throw new Error('disk full') }
    const paid = await topup({ 'payment-signature': await signPayment(Wallet.createRandom(), required) })
    assert.equal(paid.status, 200)
    assert.equal(decodeHeaderJson<SettlementResponse>(paid.headers['payment-response'] as string)!.success, true)
    assert.ok(logs.some((line) => line.includes('NOT recorded in the ledger')))
  } finally {
    await gateway.stop()
    await buyer.close()
    await facilitator.close()
    cleanup()
  }
})

test('x402 top-up is unavailable without a facilitator or when the admin has not allowed it, and works on the operator wallet', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer()
  const facilitator = await fakeFacilitator()
  const owner = store.createKey({ label: 'Owner', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null, topupEnabled: true })
  const team = store.createKey({ label: 'Team', buyerIdentity: 'team-a', limits: NO_LIMITS, expiresAt: null, topupEnabled: true })
  const notAllowed = store.createKey({ label: 'Friend', buyerIdentity: 'team-a', limits: NO_LIMITS, expiresAt: null })
  // The live buyer lists its default wallet too (`/_antseed/buyer-identities`).
  const identityAddress = async (name: string) => (name === DEFAULT_BUYER_IDENTITY ? '0x00000000000000000000000000000000000000dd' : TEST_IDENTITY_ADDRESS(name))
  const withTopup = await startGateway(store, buyer.port, 300_000, facilitator.topup(store), undefined, identityAddress)
  const withoutTopup = await startGateway(store, buyer.port)
  try {
    // The skill's first key pays from the operator's default wallet; an allowed top-up funds that wallet.
    const ownerResponse = await request(withTopup.port, '/v1/key/topup', { method: 'POST', key: owner.secret, body: '{"amount_usd":"5"}' })
    assert.equal(ownerResponse.status, 402)
    const ownerRequired = decodeHeaderJson<PaymentRequired>(ownerResponse.headers['payment-required'] as string)!
    assert.equal(ownerRequired.accepts[0]!.payTo, '0x00000000000000000000000000000000000000dd', 'paid to the default wallet')
    assert.equal(JSON.parse((await request(withTopup.port, '/v1/key', { key: owner.secret })).body).data.topup_enabled, true)
    const disabled = await request(withoutTopup.port, '/v1/key/topup', { method: 'POST', key: team.secret, body: '{"amount_usd":"5"}' })
    assert.equal(disabled.status, 501)
    const blocked = await request(withTopup.port, '/v1/key/topup', { method: 'POST', key: notAllowed.secret, body: '{"amount_usd":"5"}' })
    assert.equal(blocked.status, 403)
    assert.equal(JSON.parse(blocked.body).error.code, 'topup_not_allowed')
    assert.equal(JSON.parse((await request(withTopup.port, '/v1/key', { key: notAllowed.secret })).body).data.topup_enabled, false)
    assert.equal(JSON.parse((await request(withTopup.port, '/v1/key', { key: team.secret })).body).data.topup_enabled, true)

    store.setTopupEnabled(notAllowed.key.id, true)
    const allowed = await request(withTopup.port, '/v1/key/topup', { method: 'POST', key: notAllowed.secret, body: '{"amount_usd":"5"}' })
    assert.equal(allowed.status, 402, 'enabling takes effect without a restart')
  } finally {
    await withTopup.stop()
    await withoutTopup.stop()
    await buyer.close()
    await facilitator.close()
    cleanup()
  }
})

test('the buyer\'s out-of-credits 402 names the workspace and its funding, and keeps its codes', () => {
  const workspace = { name: 'Research', walletAddress: '0x00000000000000000000000000000000000000aa' }
  const openAi = JSON.parse(workspaceOutOfCreditsBody(Buffer.from(JSON.stringify(OPENAI_OUT_OF_CREDITS)), workspace)!.toString())
  assert.equal(openAi.error.type, 'api_error')
  assert.equal(openAi.error.code, 'antseed_buyer_fault')
  assert.equal(openAi.error.param, 'insufficient_deposits')
  assert.equal(
    openAi.error.message,
    "This API key's workspace (Research) is out of Antseed credits for this request. A workspace admin can add funds in the gateway console "
      + 'under Wallet & Funding, or send USDC on Base to the workspace wallet 0x00000000000000000000000000000000000000aa, then retry. '
      + 'Free sellers need no funds: pin one as <peerId>@<model>.',
  )

  const anthropic = JSON.parse(workspaceOutOfCreditsBody(Buffer.from(JSON.stringify(ANTHROPIC_OUT_OF_CREDITS)), { name: 'Default', walletAddress: null })!.toString())
  assert.equal(anthropic.type, 'error')
  assert.equal(anthropic.error.type, 'antseed_buyer_fault')
  assert.match(anthropic.error.message, /^This API key's workspace \(Default\) is out of Antseed credits/)
  assert.match(anthropic.error.message, /under Wallet & Funding, then retry\./)
  assert.match(anthropic.error.message, /\(insufficient_deposits\)$/)
  assert.doesNotMatch(anthropic.error.message, /antseed buyer deposit|Antseed Desktop/)

  // Any other 402 passes through unchanged.
  const other = { error: { type: 'insufficient_quota', code: 'spend_limit_reached', message: 'This API key reached its daily spend limit of $1.00.' } }
  assert.equal(workspaceOutOfCreditsBody(Buffer.from(JSON.stringify(other)), workspace), null)
  const sellerFault = { error: { type: 'api_error', code: 'upstream_error', message: 'x', param: 'insufficient_deposits' } }
  assert.equal(workspaceOutOfCreditsBody(Buffer.from(JSON.stringify(sellerFault)), workspace), null)
  assert.equal(workspaceOutOfCreditsBody(Buffer.from('not json'), workspace), null)
})

test('gateway rewrites the buyer\'s out-of-credits 402 with the live wallet, never the cached one', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer({ outOfCredits: true })
  // The display cache holds an old wallet; the running buyer pays from another.
  const cached = '0x00000000000000000000000000000000000000bb'
  const live = '0x00000000000000000000000000000000000000cc'
  store.setWalletAddress(DEFAULT_BUYER_IDENTITY, cached)
  const { secret } = store.createKey({ label: 'Team', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
  const gateway = await startGateway(store, buyer.port, 300_000, null, 50, async (name) => (name === DEFAULT_BUYER_IDENTITY ? live : null))
  try {
    const chat = await request(gateway.port, '/v1/chat/completions', { method: 'POST', key: secret, body: '{"model":"kimi-k2.6"}' })
    assert.equal(chat.status, 402)
    assert.equal(chat.headers['content-length'], String(Buffer.byteLength(chat.body)))
    const error = JSON.parse(chat.body).error
    assert.equal(error.code, 'antseed_buyer_fault')
    assert.equal(error.param, 'insufficient_deposits')
    assert.match(error.message, /^This API key's workspace \(Default\) is out of Antseed credits/)
    assert.match(error.message, new RegExp(`Wallet & Funding, or send USDC on Base to the workspace wallet ${live}, then retry`))
    assert.doesNotMatch(error.message, new RegExp(cached))

    const messages = await request(gateway.port, '/v1/messages', { method: 'POST', key: secret, body: '{"model":"kimi-k2.6"}' })
    assert.equal(messages.status, 402)
    const anthropic = JSON.parse(messages.body)
    assert.equal(anthropic.error.type, 'antseed_buyer_fault')
    assert.match(anthropic.error.message, new RegExp(`${live}.*\\(insufficient_deposits\\)$`))
    assert.doesNotMatch(anthropic.error.message, new RegExp(cached))
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('gateway passes a seller\'s own 402 through without looking up the wallet', async () => {
  const { store, cleanup } = tempDataDir()
  const body = JSON.stringify({ error: { code: 'payment_required', message: 'Seller wants payment' } })
  const buyer = await fakeBuyer({ answer: { status: 402, headers: { 'content-type': 'application/json' }, body } })
  const { secret } = store.createKey({ label: 'Team', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
  let lookups = 0
  const gateway = await startGateway(store, buyer.port, 300_000, null, 50, async () => { lookups += 1; return null })
  try {
    const chat = await request(gateway.port, '/v1/chat/completions', { method: 'POST', key: secret, body: '{"model":"kimi-k2.6"}' })
    assert.equal(chat.status, 402)
    assert.equal(chat.body, body)
    assert.equal(lookups, 0)
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('gateway passes a large JSON 402 through unchanged instead of holding it all to check for out-of-credits', async () => {
  const { store, cleanup } = tempDataDir()
  // A seller's own 402, far larger than the buyer's out-of-credits answer.
  const body = JSON.stringify({ error: { code: 'payment_required', message: 'x'.repeat(200_000) } })
  const buyer = await fakeBuyer({ answer: { status: 402, headers: { 'content-type': 'application/json' }, body } })
  const { secret } = store.createKey({ label: 'Team', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
  const gateway = await startGateway(store, buyer.port)
  try {
    const chat = await request(gateway.port, '/v1/chat/completions', { method: 'POST', key: secret, body: '{"model":"kimi-k2.6"}' })
    assert.equal(chat.status, 402)
    assert.equal(chat.body, body)
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('gateway leaves the wallet out of an out-of-credits 402 when the buyer cannot say it in time', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer({ outOfCredits: true })
  store.setWalletAddress(DEFAULT_BUYER_IDENTITY, '0x00000000000000000000000000000000000000bb')
  const { secret } = store.createKey({ label: 'Team', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
  // A buyer that never answers the address lookup.
  const gateway = await startGateway(store, buyer.port, 300_000, null, 50, () => new Promise<string | null>(() => {}))
  try {
    const startedAt = Date.now()
    const chat = await request(gateway.port, '/v1/chat/completions', { method: 'POST', key: secret, body: '{"model":"kimi-k2.6"}' })
    assert.ok(Date.now() - startedAt < 2_500, 'the 402 is not held open by the lookup')
    assert.equal(chat.status, 402)
    const error = JSON.parse(chat.body).error
    assert.equal(error.param, 'insufficient_deposits')
    assert.match(error.message, /under Wallet & Funding, then retry\./)
    assert.doesNotMatch(error.message, /send USDC|0x0/)
  } finally {
    await gateway.stop()
    await buyer.close()
    cleanup()
  }
})

test('a cap refusing a request and the buyer running out of credits are both told to the alerts', async () => {
  const { store, cleanup } = tempDataDir()
  const told: string[] = []
  const alerts = {
    limitRefused: (key: { label: string }, breach: { period: string }) => { told.push(`limit:${key.label}:${breach.period}`) },
    outOfCredits: (key: { label: string }) => { told.push(`credits:${key.label}`) },
  }
  const capped = await fakeBuyer({ costUsdc: 600_000 })
  const limited = store.createKey({ label: 'Capped', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: { daily: 500_000, monthly: null, total: null }, expiresAt: null })
  const gateway = await startGateway(store, capped.port, 300_000, null, 50, TEST_IDENTITY_ADDRESS, { alerts })
  const broke = await fakeBuyer({ outOfCredits: true })
  const team = store.createKey({ label: 'Team', buyerIdentity: DEFAULT_BUYER_IDENTITY, limits: NO_LIMITS, expiresAt: null })
  const brokeGateway = await startGateway(store, broke.port, 300_000, null, 50, TEST_IDENTITY_ADDRESS, { alerts })
  try {
    assert.equal((await request(gateway.port, '/v1/chat/completions', { method: 'POST', key: limited.secret, body: '{"model":"m"}' })).status, 200)
    await gateway.feed.pollOnce()
    assert.equal((await request(gateway.port, '/v1/chat/completions', { method: 'POST', key: limited.secret, body: '{"model":"m"}' })).status, 402)
    assert.equal((await request(brokeGateway.port, '/v1/chat/completions', { method: 'POST', key: team.secret, body: '{"model":"m"}' })).status, 402)
    assert.deepEqual(told, ['limit:Capped:daily', 'credits:Team'])
  } finally {
    await gateway.stop()
    await brokeGateway.stop()
    await capped.close()
    await broke.close()
    cleanup()
  }
})
