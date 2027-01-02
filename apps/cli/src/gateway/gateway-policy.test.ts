import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import * as http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CAPABILITIES_ONLY_PARAM, SpendAttributionFeed, SPEND_ATTRIBUTION_HEADER, TEE_LEVEL_CAPABILITY, VIDEO_BUDGET_CAPABILITY } from '../proxy/spend-attribution.js'
import { BUYER_IDENTITY_HEADER } from '../proxy/request-utils.js'
import { EXCLUDE_VIDEO_MODELS_HEADER, FREE_ONLY_PRICE_CAPS, GATEWAY_CONTROL_HEADER, ROUTING_POLICY_HEADER, decodePolicyHeader, type RoutingPolicy } from '../routing-policy/policy.js'
import { GatewayAccounting } from './accounting.js'
import { OBSERVABILITY_SETTING } from './observability.js'
import { GATEWAY_ROUTING_SETTING } from './policy-resolver.js'
import { GATEWAY_INTERNAL_KEY_HEADER, GatewayServer } from './server.js'
import { SpendFeedPoller } from './spend-feed.js'
import { GatewayStore } from './store.js'

const NO_LIMITS = { daily: null, weekly: null, monthly: null, total: null }

type Captured = { url: string; headers: http.IncomingHttpHeaders; body: string }

function sendToGateway(
  port: number,
  secret: string,
  path: string,
  body: unknown,
  headers: http.OutgoingHttpHeaders = {},
): Promise<{ status: number; body: any }> {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const payload = typeof body === 'string' ? body : JSON.stringify(body)
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path,
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', ...headers },
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let parsed: unknown = text
        try { parsed = JSON.parse(text) } catch { /* not json */ }
        resolve({ status: res.statusCode ?? 0, body: parsed })
      })
    })
    req.on('error', reject)
    req.end(payload)
  })
}

interface FakeBuyerOptions {
  costUsdc?: number
  capabilities?: string[]
  closeOnSpendFeed?: boolean
  spendFeedHandler?: (req: http.IncomingMessage, res: http.ServerResponse) => void
  models?: Array<{ id: string; aliases: string[]; type?: string }>
}

async function fakeBuyer(options: FakeBuyerOptions = {}) {
  const feed = new SpendAttributionFeed()
  const captured: Captured[] = []
  let counter = 0
  const server = http.createServer((req, res) => {
    if (req.url?.startsWith('/_antseed/attributed-spend')) {
      if (options.spendFeedHandler) {
        options.spendFeedHandler(req, res)
        return
      }
      const after = Number(new URL(req.url, 'http://x').searchParams.get('after') ?? '0')
      const page = feed.page(after)
      const body = options.capabilities ? { ok: true, ...page, capabilities: options.capabilities } : { ok: true, ...page }
      res.writeHead(200, { 'content-type': 'application/json', ...(options.closeOnSpendFeed ? { connection: 'close' } : {}) }).end(JSON.stringify(body))
      return
    }
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      captured.push({ url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') })
      const requestId = `req-${++counter}`
      const models = options.models ?? [{ id: 'good-model', aliases: [] }, { id: 'other', aliases: ['other-model'] }, { id: 'GOOD', aliases: ['good-model-v2'] }, { id: 'vendor/Image-Model', aliases: [] }]
      if (req.url?.split('?')[0] === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json', 'x-antseed-request-id': requestId })
        res.end(JSON.stringify({ object: 'list', data: models }))
        return
      }
      if (req.url?.startsWith('/v1/models/')) {
        const id = decodeURIComponent(new URL(req.url, 'http://x').pathname.slice('/v1/models/'.length))
        const model = models.find((entry) => entry.id === id)
        res.writeHead(model ? 200 : 404, { 'content-type': 'application/json', 'x-antseed-request-id': requestId })
        res.end(JSON.stringify(model ?? { error: { code: 'model_not_found' } }))
        return
      }
      const tag = req.headers[SPEND_ATTRIBUTION_HEADER] as string | undefined
      if (tag && options.costUsdc) {
        feed.track(requestId, tag)
        feed.record({
          requestId, buyerIdentity: (req.headers[BUYER_IDENTITY_HEADER] as string | undefined) ?? 'default', sellerPeerId: 'f00d',
          amountUsdc: String(options.costUsdc), inputTokens: '10', cachedInputTokens: '0', outputTokens: '5', outputImages: '0',
        })
      }
      if (Buffer.concat(chunks).toString('utf8').includes('"stream":true')) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'x-antseed-request-id': requestId, 'x-antseed-peer-id': 'f00d', 'x-antseed-first-token-ms': '150' })
        res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n')
        setTimeout(() => res.end('data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":40,"total_tokens":50}}\n\ndata: [DONE]\n\n'), 200)
        return
      }
      if (req.url === '/api/v1/video/queue') {
        res.writeHead(200, { 'content-type': 'application/json', 'x-antseed-request-id': requestId, 'x-antseed-peer-id': 'f00d', 'x-antseed-video-price-usdc': '500000' })
        res.end('{"queue_id":"job-1"}')
        return
      }
      if (req.url === '/api/v1/video/retrieve') {
        res.writeHead(200, { 'content-type': 'video/mp4', 'x-antseed-request-id': requestId, 'x-antseed-peer-id': 'f00d' })
        res.end('ftypisom')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json', 'x-antseed-request-id': requestId, 'x-antseed-peer-id': 'f00d', 'x-antseed-latency-ms': '321' })
      res.end('{"answer":"ok"}')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as { port: number }).port,
    captured,
    close: () => new Promise<void>((resolve) => server.close(() => { feed.close(); resolve() })),
  }
}

async function setup(options: FakeBuyerOptions & {
  controlSecret?: string | null
  buyerPolicyUnsupported?: () => boolean
  buyerHasCapability?: (name: string) => boolean
  console?: { handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> }
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'antseed-gw-policy-'))
  const store = new GatewayStore(dir)
  const buyer = await fakeBuyer(options)
  const accounting = new GatewayAccounting(store, { holdUsdc: 100_000, settleGraceMs: 20 })
  const feed = new SpendFeedPoller({ buyerPort: buyer.port, onPage: (page) => { accounting.ingest(page.bootId, page.events) }, intervalMs: 60_000 })
  const server = new GatewayServer({
    store,
    accounting,
    buyerPort: buyer.port,
    identityAddress: async () => null,
    spendFeedState: () => feed.state,
    refreshSpendFeed: () => feed.pollOnce(),
    buyerHasCapability: options.buyerHasCapability ?? ((name) => feed.hasCapability(name)),
    controlSecret: options.controlSecret === undefined ? 'control-secret' : options.controlSecret,
    ...(options.buyerPolicyUnsupported ? { buyerPolicyUnsupported: options.buyerPolicyUnsupported } : {}),
    console: options.console ?? null,
  })
  const port = await server.start()
  const send = (secret: string, path: string, body: unknown, headers: http.OutgoingHttpHeaders = {}) =>
    sendToGateway(port, secret, path, body, headers)
  return {
    store, buyer, feed, port, send, accounting, server,
    close: async () => {
      await server.stop()
      accounting.dispose()
      await buyer.close()
      store.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('a streamed answer logs the buyer\'s time to first token and the output speed', async () => {
  const ctx = await setup()
  try {
    const { secret, key } = ctx.store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null })
    assert.equal((await ctx.send(secret, '/v1/chat/completions', { model: 'm', stream: true })).status, 200)
    await ctx.send(secret, '/v1/chat/completions', { model: 'm' })
    const [plain, streamed] = ctx.store.listRequests({ keyId: key.id })
    assert.equal(streamed!.firstTokenMs, 150)
    assert.ok(streamed!.tokensPerSecond! > 100 && streamed!.tokensPerSecond! <= 205, `40 tokens over ~200ms (${streamed!.tokensPerSecond})`)
    assert.equal(plain!.firstTokenMs, null, 'a non-streamed answer has no first token')
    assert.equal(plain!.tokensPerSecond, null)
    const [stat] = ctx.store.peerStats(0)
    assert.equal(stat!.firstTokenMsP50, 150)
    assert.equal(stat!.tokensPerSecondP50, streamed!.tokensPerSecond)
  } finally {
    await ctx.close()
  }
})

test('the effective policy goes to the buyer with the control secret; client copies are dropped', async () => {
  const ctx = await setup()
  try {
    ctx.store.setSetting(GATEWAY_ROUTING_SETTING, { blockedPeerIds: ['dead'] })
    const { secret, key } = ctx.store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null, routingPolicy: { minTrustScore: 40 } })
    const forged = Buffer.from(JSON.stringify({})).toString('base64url')
    const response = await ctx.send(secret, '/v1/chat/completions', { model: 'm', user: 'end-user-7' }, {
      [ROUTING_POLICY_HEADER]: forged, [GATEWAY_CONTROL_HEADER]: 'guess', 'x-antseed-end-user': 'header-user',
    })
    assert.equal(response.status, 200)
    const headers = ctx.buyer.captured[0]!.headers
    assert.equal(headers[GATEWAY_CONTROL_HEADER], 'control-secret')
    assert.deepEqual(decodePolicyHeader(headers[ROUTING_POLICY_HEADER] as string), { blockedPeerIds: ['dead'], minTrustScore: 40 })
    assert.equal(headers['x-antseed-end-user'], undefined)

    const [row] = ctx.store.listRequests({ keyId: key.id })
    assert.equal(row!.sellerPeerId, 'f00d')
    assert.equal(row!.latencyMs, 321)
    assert.equal(row!.endUser, 'end-user-7')
    assert.equal(ctx.store.getRequest(row!.tag)!.requestBody, null, 'content is not logged by default')

    // Without any policy, nothing extra is sent and client copies are still dropped.
    ctx.store.setSetting(GATEWAY_ROUTING_SETTING, null)
    const plain = ctx.store.createKey({ label: 'plain', limits: NO_LIMITS, expiresAt: null })
    await ctx.send(plain.secret, '/v1/chat/completions', { model: 'm' }, { [ROUTING_POLICY_HEADER]: forged, [GATEWAY_CONTROL_HEADER]: 'guess' })
    assert.equal(ctx.buyer.captured[1]!.headers[ROUTING_POLICY_HEADER], undefined)
    assert.equal(ctx.buyer.captured[1]!.headers[GATEWAY_CONTROL_HEADER], undefined)
  } finally {
    await ctx.close()
  }
})

test('a request\'s TEE level reaches the buyer in the policy, only ever tightening the key\'s', async () => {
  const ctx = await setup()
  try {
    const sent = async (routingPolicy: RoutingPolicy, headers: Record<string, string>) => {
      const { secret } = ctx.store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null, routingPolicy })
      const response = await ctx.send(secret, '/v1/chat/completions', { model: 'm' }, headers)
      assert.equal(response.status, 200, JSON.stringify(response.body))
      const captured = ctx.buyer.captured.at(-1)!.headers
      assert.equal(captured['x-antseed-tee-level'], undefined)
      return decodePolicyHeader(captured[ROUTING_POLICY_HEADER] as string)
    }
    assert.deepEqual(await sent({}, { 'x-antseed-tee-level': 'private' }), { requireTee: true, teeLevel: 'private' })
    assert.deepEqual(await sent({ requireTee: true }, { 'x-antseed-require-tee': '1', 'x-antseed-tee-level': 'sealed' }), { requireTee: true, teeLevel: 'sealed' })
    assert.deepEqual(await sent({ teeLevel: 'private' }, { 'x-antseed-require-tee': '0', 'x-antseed-tee-level': 'sealed' }), { requireTee: true, teeLevel: 'private' })

    const before = ctx.buyer.captured.length
    const { secret } = ctx.store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null })
    for (const level of ['full', '', 'none', 'sealed, private']) {
      const refused = await ctx.send(secret, '/v1/chat/completions', { model: 'm' }, { 'x-antseed-tee-level': level })
      assert.equal(refused.status, 400, JSON.stringify(level))
      assert.match(JSON.stringify(refused.body), /invalid_tee_level/)
    }
    assert.equal(ctx.buyer.captured.length, before)
  } finally {
    await ctx.close()
  }
})

test('a TEE requirement is not sent through a buyer that would ignore it, whatever the last poll said', async () => {
  // The poll still remembers a capable buyer; an older one has replaced it since.
  const ctx = await setup({ capabilities: [VIDEO_BUDGET_CAPABILITY, 'free-only-routing'], buyerHasCapability: () => true })
  try {
    for (const routingPolicy of [{ teeLevel: 'private' }, { teeLevel: 'sealed' }, { requireTee: true }] satisfies RoutingPolicy[]) {
      for (const limits of [NO_LIMITS, { ...NO_LIMITS, daily: 1_000_000 }]) {
        const { secret, key } = ctx.store.createKey({ label: 'k', limits, expiresAt: null, routingPolicy })
        const refused = await ctx.send(secret, '/v1/chat/completions', { model: 'm' })
        assert.equal(refused.status, 503, JSON.stringify(refused.body))
        assert.equal(refused.body.error.code, 'buyer_upgrade_required')
        assert.equal(ctx.accounting.heldUsdc(key.id), 0, 'nothing stays held')
        const models = await fetch(`http://127.0.0.1:${ctx.port}/v1/models`, { headers: { authorization: `Bearer ${secret}` } })
        assert.equal(models.status, 503)
      }
    }
    const plain = ctx.store.createKey({ label: 'plain', limits: NO_LIMITS, expiresAt: null })
    assert.equal((await ctx.send(plain.secret, '/v1/chat/completions', { model: 'm' }, { 'x-antseed-require-tee': '1' })).status, 503)
    assert.equal(ctx.buyer.captured.length, 0)
    assert.equal((await ctx.send(plain.secret, '/v1/chat/completions', { model: 'm' })).status, 200)
  } finally {
    await ctx.close()
  }
})

test('a request waiting for a restarting buyer asks the one that comes back whether it enforces TEE levels', async () => {
  for (const [capabilities, status] of [[['tee-level'], 200], [[], 503]] as const) {
    const ctx = await setup()
    const { port } = ctx.buyer
    let replacement: http.Server | null = null
    let served = 0
    try {
      const { secret, key } = ctx.store.createKey({ label: 'k', limits: { ...NO_LIMITS, daily: 1_000_000 }, expiresAt: null, routingPolicy: { teeLevel: 'private' } })
      assert.equal((await ctx.send(secret, '/v1/chat/completions', { model: 'm' })).status, 200)
      await ctx.feed.pollOnce()
      assert.equal(ctx.feed.hasCapability('tee-level'), true, 'the last poll saw a capable buyer')
      await ctx.buyer.close()

      const answered = ctx.send(secret, '/v1/chat/completions', { model: 'm' })
      await new Promise((resolve) => setTimeout(resolve, 700))
      replacement = http.createServer((req, res) => {
        res.setHeader('content-type', 'application/json')
        if (req.url?.startsWith('/_antseed/attributed-spend')) {
          res.end(JSON.stringify({ ok: true, bootId: 'replacement', oldestSeq: 1, cursor: 0, events: [], capabilities }))
          return
        }
        served += 1
        req.resume()
        req.on('end', () => res.end('{"answer":"ok"}'))
      })
      await new Promise<void>((resolve) => replacement!.listen(port, '127.0.0.1', resolve))
      const response = await answered
      assert.equal(response.status, status, JSON.stringify(response.body))
      assert.equal(served, status === 200 ? 1 : 0)
      if (status === 503) {
        assert.equal(response.body.error.code, 'buyer_upgrade_required')
        assert.equal(ctx.accounting.heldUsdc(key.id), 0)
      }
    } finally {
      await ctx.server.stop()
      await new Promise<void>((resolve) => { if (replacement) replacement.close(() => resolve()); else resolve() })
      ctx.accounting.dispose()
      ctx.store.close()
    }
  }
})

test('a TEE level never skips the spend limit; only a free-only request does, on a buyer that enforces both', async () => {
  const ctx = await setup({ costUsdc: 1_000_000 })
  try {
    const paid = ctx.store.createKey({ label: 'paid', limits: { ...NO_LIMITS, daily: 1_000_000 }, expiresAt: null, routingPolicy: { teeLevel: 'private' } })
    assert.equal((await ctx.send(paid.secret, '/v1/chat/completions', { model: 'm' })).status, 200)
    await ctx.feed.pollOnce()
    const refused = await ctx.send(paid.secret, '/v1/chat/completions', { model: 'm' })
    assert.equal(refused.status, 402, JSON.stringify(refused.body))
    assert.equal(refused.body.error.code, 'spend_limit_reached')
    assert.equal(ctx.buyer.captured.length, 1)

    const free = ctx.store.createKey({ label: 'free', limits: { ...NO_LIMITS, daily: 0 }, expiresAt: null, routingPolicy: { ...FREE_ONLY_PRICE_CAPS, teeLevel: 'private' } })
    assert.equal((await ctx.send(free.secret, '/v1/chat/completions', { model: 'm' })).status, 200)
    const sent = decodePolicyHeader(ctx.buyer.captured.at(-1)!.headers[ROUTING_POLICY_HEADER] as string)
    assert.deepEqual(sent, { ...EXPECTED_ZERO_CAPS, requireTee: true, teeLevel: 'private' })
  } finally {
    await ctx.close()
  }
  // The refusal names what the buyer lacks: one with only free-only routing needs the update for TEE levels.
  for (const [capabilities, named] of [[['free-only-routing'], /Sealed \(TEE\)/], [['tee-level'], /Free-only/], [[], /Free-only/]] as const) {
    const half = await setup({ capabilities: [...capabilities], buyerHasCapability: () => true })
    try {
      const free = half.store.createKey({ label: 'free', limits: NO_LIMITS, expiresAt: null, routingPolicy: { ...FREE_ONLY_PRICE_CAPS, teeLevel: 'private' } })
      // Free only through a $0 limit: refused after admission instead, with the same words.
      const zero = half.store.createKey({ label: 'zero', limits: { ...NO_LIMITS, daily: 0 }, expiresAt: null, routingPolicy: { teeLevel: 'private' } })
      const refused = await half.send(free.secret, '/v1/chat/completions', { model: 'm' })
      assert.deepEqual([refused.status, refused.body.error.code], [503, 'buyer_upgrade_required'], `a buyer with only ${capabilities.join() || 'nothing'}`)
      assert.match(refused.body.error.message, named)
      const models = await fetch(`http://127.0.0.1:${half.port}/v1/models`, { headers: { authorization: `Bearer ${zero.secret}` } })
      assert.equal(models.status, 503)
      assert.match(await models.text(), named)
      assert.equal(half.buyer.captured.length, 0)
    } finally {
      await half.close()
    }
  }
})

test('a committed video stays retrievable under a TEE level on a buyer that predates TEE levels', async () => {
  const ctx = await setup({ capabilities: [VIDEO_BUDGET_CAPABILITY] })
  try {
    const { secret, key } = ctx.store.createKey({ label: 'video-owner', limits: NO_LIMITS, expiresAt: null })
    assert.equal((await ctx.send(secret, '/api/v1/video/queue', { model: 'seedance', prompt: 'An ant' })).status, 200)
    ctx.store.updateKey(key.id, { routingPolicy: { teeLevel: 'sealed' } })
    const retrieved = await ctx.send(secret, '/api/v1/video/retrieve', { model: 'seedance', queue_id: 'job-1' })
    assert.equal(retrieved.status, 200, JSON.stringify(retrieved.body))
    // A new one still needs a buyer that knows the level.
    const queued = await ctx.send(secret, '/api/v1/video/queue', { model: 'seedance', prompt: 'An ant' })
    assert.deepEqual([queued.status, queued.body.error.code], [503, 'buyer_upgrade_required'])
  } finally {
    await ctx.close()
  }
})

test('a committed video is retrieved without the TEE level asked for since, and with the rest of the policy', async () => {
  for (const teeLevel of ['sealed', 'private'] as const) {
    const ctx = await setup({ capabilities: [VIDEO_BUDGET_CAPABILITY, TEE_LEVEL_CAPABILITY] })
    try {
      const { secret, key } = ctx.store.createKey({ label: 'video-owner', limits: NO_LIMITS, expiresAt: null })
      const send = async (action: string, body: object, headers: http.OutgoingHttpHeaders = {}) => {
        const { status, body: answer } = await ctx.send(secret, `/api/v1/video/${action}`, { model: 'seedance', ...body }, headers)
        assert.equal(status, 200, JSON.stringify(answer))
        const sent = ctx.buyer.captured.at(-1)!.headers
        assert.equal(sent['x-antseed-tee-level'], undefined)
        const policy = sent[ROUTING_POLICY_HEADER] as string | undefined
        return policy ? decodePolicyHeader(policy) : null
      }
      await send('queue', { prompt: 'An ant' })
      ctx.store.updateKey(key.id, { routingPolicy: { requireTee: true, teeLevel, minTrustScore: 40 } })
      assert.deepEqual(await send('retrieve', { queue_id: 'job-1' }), { minTrustScore: 40 })
      // Nor does one the retrieve names itself count.
      assert.deepEqual(await send('retrieve', { queue_id: 'job-1' }, { 'x-antseed-tee-level': 'private' }), { minTrustScore: 40 })
      // A new video is held to it.
      assert.deepEqual(await send('queue', { prompt: 'An ant' }), { requireTee: true, teeLevel, minTrustScore: 40 })
    } finally {
      await ctx.close()
    }
  }
})

test('a TEE level sent twice is refused rather than half read', async () => {
  const ctx = await setup()
  try {
    const { secret } = ctx.store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null })
    for (const levels of [['sealed', 'private'], ['private', 'full']]) {
      const refused = await ctx.send(secret, '/v1/chat/completions', { model: 'm' }, { 'x-antseed-tee-level': levels })
      assert.deepEqual([refused.status, refused.body.error.code], [400, 'invalid_tee_level'])
    }
    assert.equal(ctx.buyer.captured.length, 0)
  } finally {
    await ctx.close()
  }
})

test('a request can require TEE sellers on top of its key\'s policy, never loosen it', async () => {
  const ctx = await setup()
  try {
    const { secret } = ctx.store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null, routingPolicy: { minTrustScore: 40 } })
    await ctx.send(secret, '/v1/chat/completions', { model: 'm' }, { 'x-antseed-require-tee': '1' })
    const headers = ctx.buyer.captured[0]!.headers
    assert.deepEqual(decodePolicyHeader(headers[ROUTING_POLICY_HEADER] as string), { minTrustScore: 40, requireTee: true })
    assert.equal(headers['x-antseed-require-tee'], undefined)

    // "0" adds nothing, and a key that requires TEE keeps requiring it.
    const tee = ctx.store.createKey({ label: 'tee', limits: NO_LIMITS, expiresAt: null, routingPolicy: { requireTee: true } })
    await ctx.send(tee.secret, '/v1/chat/completions', { model: 'm' }, { 'x-antseed-require-tee': '0' })
    assert.deepEqual(decodePolicyHeader(ctx.buyer.captured[1]!.headers[ROUTING_POLICY_HEADER] as string), { requireTee: true })
  } finally {
    await ctx.close()
  }
})

test('a seller-restricting policy without a control secret is refused, not routed unrestricted', async () => {
  const ctx = await setup({ controlSecret: null })
  try {
    const { secret } = ctx.store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null, routingPolicy: { allowedPeerIds: ['ab'] } })
    const response = await ctx.send(secret, '/v1/responses', { model: 'm' })
    assert.equal(response.status, 503)
    assert.equal(response.body.error.code, 'routing_policy_unavailable')
    assert.equal(ctx.buyer.captured.length, 0)
  } finally {
    await ctx.close()
  }
})

test('allowedModels is enforced by the gateway, including pinned peer@model', async () => {
  const ctx = await setup()
  try {
    const { secret } = ctx.store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null, routingPolicy: { allowedModels: ['good-model'] } })
    assert.equal((await ctx.send(secret, '/v1/chat/completions', { model: 'good-model' })).status, 200)
    assert.equal((await ctx.send(secret, '/v1/chat/completions', { model: 'beef@good-model' })).status, 200)
    const pinned = await ctx.send(secret, '/v1/chat/completions', { model: 'beef@other-model' })
    assert.equal(pinned.status, 403)
    assert.equal(pinned.body.error.code, 'model_not_allowed')
    assert.equal((await ctx.send(secret, '/v1/messages', { model: 'other-model' })).status, 403)
    assert.equal((await ctx.send(secret, '/v1/responses', {})).status, 403, 'no model under an allow list')
    assert.equal(ctx.buyer.captured.length, 2)
  } finally {
    await ctx.close()
  }
})

test('decision models (SystemOne) go through the gateway as paid model requests, under the key\'s policy and accounting', async () => {
  const ctx = await setup({ costUsdc: 1_000 })
  try {
    const { secret, key } = ctx.store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null, routingPolicy: { allowedModels: ['good-model'] } })
    const answered = await ctx.send(secret, '/v1/systemone', { model: 'good-model', state: 'a', questions: {} })
    assert.equal(answered.status, 200)
    assert.equal(ctx.buyer.captured[0]!.url, '/v1/systemone')
    const refused = await ctx.send(secret, '/v1/systemone', { model: 'other-model', state: 'a', questions: {} })
    assert.equal(refused.status, 403)
    assert.equal(refused.body.error.code, 'model_not_allowed')
    assert.equal(ctx.buyer.captured.length, 1)
    const [row] = ctx.store.listRequests({ keyId: key.id })
    assert.equal(row!.model, 'good-model')
  } finally {
    await ctx.close()
  }
})

test('a routing service pinned as the model passes the allow list like any model, with its routing options', async () => {
  const ctx = await setup()
  try {
    const router = `${'d'.repeat(40)}@alpha-route`
    const open = ctx.store.createKey({ label: 'open', limits: NO_LIMITS, expiresAt: null })
    const body = { model: router, messages: [], routing: { cost_quality_tradeoff: 8 } }
    assert.equal((await ctx.send(open.secret, '/v1/chat/completions', body)).status, 200)
    assert.deepEqual(JSON.parse(ctx.buyer.captured.at(-1)!.body).routing, { cost_quality_tradeoff: 8 })
    const limited = ctx.store.createKey({ label: 'limited', limits: NO_LIMITS, expiresAt: null, routingPolicy: { allowedModels: ['good-model'] } })
    const refused = await ctx.send(limited.secret, '/v1/chat/completions', body)
    assert.equal(refused.status, 403)
    assert.equal(refused.body.error.code, 'model_not_allowed')
    const allowed = ctx.store.createKey({ label: 'router', limits: NO_LIMITS, expiresAt: null, routingPolicy: { allowedModels: ['alpha-route'] } })
    assert.equal((await ctx.send(allowed.secret, '/v1/chat/completions', body)).status, 200)
  } finally {
    await ctx.close()
  }
})

test('allowedModels and the request log use the model the buyer routes by (service before model)', async () => {
  const ctx = await setup()
  try {
    const { secret, key } = ctx.store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null, routingPolicy: { allowedModels: ['good-model'] } })
    const smuggled = await ctx.send(secret, '/v1/chat/completions', { model: 'good-model', service: 'other-model' })
    assert.equal(smuggled.status, 403, 'an allowed model cannot carry a disallowed service')
    assert.equal(smuggled.body.error.code, 'model_not_allowed')
    assert.equal((await ctx.send(secret, '/v1/chat/completions', { model: 'good-model', service: '' })).status, 403, 'a blank service routes nowhere the allow list knows')
    assert.equal((await ctx.send(secret, '/v1/chat/completions', { service: ' good-model ' })).status, 200)
    assert.equal((await ctx.send(secret, '/v1/chat/completions', { model: 'other-model', service: 'good-model' })).status, 200)
    assert.equal(ctx.buyer.captured.length, 2)
    assert.deepEqual(ctx.store.listRequests({ keyId: key.id }).map((row) => row.model), ['good-model', 'good-model'])

    // A preset's model is what is bought: a client `service` cannot route around it.
    const open = ctx.store.createKey({ label: 'open', limits: NO_LIMITS, expiresAt: null })
    ctx.store.createPreset({ slug: 'p', name: 'P', workspaceId: null, model: 'good-model', routingPolicy: null, systemPrompt: null, params: {} })
    assert.equal((await ctx.send(open.secret, '/v1/chat/completions', { model: 'x', service: '@preset/p' })).status, 200)
    const forwarded = JSON.parse(ctx.buyer.captured[2]!.body)
    assert.equal(forwarded.model, 'good-model')
    assert.equal(forwarded.service, undefined)
    assert.equal(ctx.store.listRequests({ keyId: open.key.id })[0]!.model, 'good-model')
  } finally {
    await ctx.close()
  }
})

test('/v1/models lists only the models the key may use, even when the buyer is not sent the policy', async () => {
  const ctx = await setup({ controlSecret: null })
  try {
    const listModels = async (secret: string) => {
      const response = await fetch(`http://127.0.0.1:${ctx.port}/v1/models`, { headers: { authorization: `Bearer ${secret}` } })
      assert.equal(response.status, 200)
      return ((await response.json()) as { data: Array<{ id: string }> }).data.map((entry) => entry.id)
    }
    const limited = ctx.store.createKey({ label: 'limited', limits: NO_LIMITS, expiresAt: null, routingPolicy: { allowedModels: ['good-model', 'good-model-v2'] } })
    assert.deepEqual(await listModels(limited.secret), ['good-model', 'GOOD'])
    const open = ctx.store.createKey({ label: 'open', limits: NO_LIMITS, expiresAt: null })
    assert.deepEqual(await listModels(open.secret), ['good-model', 'other', 'GOOD', 'vendor/Image-Model'])
  } finally {
    await ctx.close()
  }
})

test('/v1/models/<id> answers one model, and only one the key may use', async () => {
  const ctx = await setup({ controlSecret: null })
  try {
    const getModel = async (secret: string, path: string) => {
      const response = await fetch(`http://127.0.0.1:${ctx.port}${path}`, { headers: { authorization: `Bearer ${secret}` } })
      return { status: response.status, json: (await response.json()) as { id?: string; error?: { code?: string } } }
    }
    const open = ctx.store.createKey({ label: 'open', limits: NO_LIMITS, expiresAt: null })
    assert.deepEqual(await getModel(open.secret, '/v1/models/other'), { status: 200, json: { id: 'other', aliases: ['other-model'] } })
    // The id reaches the buyer as sent: its case and any slash in it.
    assert.equal((await getModel(open.secret, '/v1/models/vendor/Image-Model?x=1')).json.id, 'vendor/Image-Model')
    assert.equal(ctx.buyer.captured.at(-1)!.url, '/v1/models/vendor/Image-Model?x=1')
    assert.equal((await getModel(open.secret, '/models/other')).status, 200)
    assert.equal((await getModel(open.secret, '/v1/models/missing')).status, 404)

    const limited = ctx.store.createKey({ label: 'limited', limits: NO_LIMITS, expiresAt: null, routingPolicy: { allowedModels: ['good-model', 'good-model-v2'] } })
    assert.equal((await getModel(limited.secret, '/v1/models/good-model')).status, 200)
    // Allowed through its alias, like in the listing.
    assert.equal((await getModel(limited.secret, '/v1/models/GOOD')).status, 200)
    const refused = await getModel(limited.secret, '/v1/models/other')
    assert.equal(refused.status, 404)
    assert.equal(refused.json.error?.code, 'model_not_found')
    const logged = ctx.store.listRequests({ keyId: limited.key.id })
    assert.ok(logged.every((row) => row.path === '/v1/models'))
    assert.ok(logged.some((row) => row.status === 404))
  } finally {
    await ctx.close()
  }
})

test('@preset/<slug> rewrites the request and narrows the policy', async () => {
  const ctx = await setup()
  try {
    const { secret, key } = ctx.store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null })
    ctx.store.createPreset({
      slug: 'fast', name: 'Fast', workspaceId: key.workspaceId, model: 'fast-model',
      routingPolicy: { sort: 'latency', allowedModels: ['fast-model'] }, systemPrompt: 'Answer in one line.', params: { temperature: 0, max_tokens: 50 },
    })
    const response = await ctx.send(secret, '/v1/chat/completions', { model: '@preset/fast', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] })
    assert.equal(response.status, 200)
    const forwarded = JSON.parse(ctx.buyer.captured[0]!.body)
    assert.equal(forwarded.model, 'fast-model')
    assert.equal(forwarded.temperature, 0)
    assert.equal(forwarded.max_tokens, 10)
    assert.equal(forwarded.messages[0].content, 'Answer in one line.')
    assert.equal(ctx.buyer.captured[0]!.headers['content-length'], String(Buffer.byteLength(ctx.buyer.captured[0]!.body)))
    assert.deepEqual(decodePolicyHeader(ctx.buyer.captured[0]!.headers[ROUTING_POLICY_HEADER] as string), { sort: 'latency', allowedModels: ['fast-model'] })
    assert.equal(ctx.store.listRequests({})[0]!.model, 'fast-model')

    const missing = await ctx.send(secret, '/v1/chat/completions', { model: '@preset/nope' })
    assert.equal(missing.status, 400)
    assert.equal(missing.body.error.code, 'preset_not_found')
  } finally {
    await ctx.close()
  }
})

test('a body too large to be sniffed still runs its preset and keeps its caps', async () => {
  const ctx = await setup()
  try {
    // Caps are only worth anything if the preset is applied: an unresolved
    // `@preset/` alias must never reach the buyer as a model name.
    const { secret, key } = ctx.store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null, routingPolicy: { allowedModels: ['fast-model'] } })
    ctx.store.createPreset({
      slug: 'cap', name: 'Cap', workspaceId: key.workspaceId, model: 'fast-model',
      routingPolicy: { maxInputUsdPerMillion: 5_000, maxOutputUsdPerMillion: 10_000 }, systemPrompt: null, params: {},
    })
    const large = { model: '@preset/cap', messages: [{ role: 'user', content: 'x'.repeat(5 * 1024 * 1024) }] }
    const response = await ctx.send(secret, '/v1/chat/completions', large)
    assert.equal(response.status, 200)
    const forwarded = ctx.buyer.captured[0]!
    assert.equal(JSON.parse(forwarded.body).model, 'fast-model')
    assert.ok(!forwarded.body.includes('@preset/'), 'the alias never reaches the buyer')
    const policy = decodePolicyHeader(forwarded.headers[ROUTING_POLICY_HEADER] as string)
    assert.ok(policy, 'the preset cap reaches the buyer')
    assert.equal(policy.maxInputUsdPerMillion, 5_000)
    assert.equal(policy.maxOutputUsdPerMillion, 10_000)
    assert.deepEqual(policy.allowedModels, ['fast-model'])
    assert.equal(ctx.store.listRequests({ keyId: key.id })[0]!.model, 'fast-model', 'the ledger records the model that is bought')

    const unknown = await ctx.send(secret, '/v1/chat/completions', { model: '@preset/nope', messages: [{ role: 'user', content: 'x'.repeat(5 * 1024 * 1024) }] })
    assert.equal(unknown.status, 400)
    assert.equal(unknown.body.error.code, 'preset_not_found')
    assert.equal(ctx.buyer.captured.length, 1, 'nothing is forwarded for an unknown preset')
  } finally {
    await ctx.close()
  }
})

test('a large body never forwards an unresolved @preset/ alias to the buyer', async () => {
  const ctx = await setup()
  try {
    // The production symptom: with nothing else to stop it, an alias the
    // gateway failed to resolve went out as a model name and the buyer
    // answered `model_not_found` — the caps looked broken but were never read.
    const { secret } = ctx.store.createKey({ label: 'open', limits: NO_LIMITS, expiresAt: null })
    ctx.store.createPreset({ slug: 'cap', name: 'Cap', workspaceId: null, model: 'fast-model', routingPolicy: null, systemPrompt: null, params: {} })
    const large = { model: '@preset/cap', messages: [{ role: 'user', content: 'x'.repeat(5 * 1024 * 1024) }] }
    assert.equal((await ctx.send(secret, '/v1/chat/completions', large)).status, 200)
    const forwarded = ctx.buyer.captured[0]!
    assert.equal(JSON.parse(forwarded.body).model, 'fast-model')
    assert.ok(!forwarded.body.includes('@preset/'), 'the alias never reaches the buyer as a model')

    const unroutable = await ctx.send(secret, '/v1/chat/completions', { model: '@preset/nope', messages: [{ role: 'user', content: 'x'.repeat(5 * 1024 * 1024) }] })
    assert.equal(unroutable.status, 400, 'an unresolvable alias is refused, never forwarded')
    assert.equal(ctx.buyer.captured.length, 1)
  } finally {
    await ctx.close()
  }
})

test('a body too large to be sniffed is still allow-listed and accounted by its model', async () => {
  const ctx = await setup()
  try {
    const { secret, key } = ctx.store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null, routingPolicy: { allowedModels: ['good-model'] } })
    const withContent = (body: Record<string, unknown>) => ({ ...body, messages: [{ role: 'user', content: 'x'.repeat(5 * 1024 * 1024) }] })
    assert.equal((await ctx.send(secret, '/v1/chat/completions', withContent({ model: 'good-model' }))).status, 200)
    assert.equal((await ctx.send(secret, '/v1/chat/completions', withContent({ model: 'other-model' }))).status, 403, 'a large body cannot smuggle a disallowed model past the allow list')
    assert.equal((await ctx.send(secret, '/v1/chat/completions', withContent({ model: 'good-model', service: 'other-model' }))).status, 403, 'nor past it through a service')
    assert.equal(ctx.store.listRequests({ keyId: key.id }).map((row) => row.model).filter(Boolean).join(','), 'good-model')
  } finally {
    await ctx.close()
  }
})

test('a request is admitted only while key, member and workspace budgets all have room', async () => {
  const ctx = await setup({ costUsdc: 400_000 })
  try {
    const owner = ctx.store.createOwner({ label: 'O', email: null })
    const ws = ctx.store.createWorkspace({ name: 'W', buyerIdentity: 'ws-w', limits: { ...NO_LIMITS, weekly: 1_000_000 } })
    const a = ctx.store.createKey({ label: 'a', workspaceId: ws.id, limits: NO_LIMITS, expiresAt: null })
    const b = ctx.store.createKey({ label: 'b', workspaceId: ws.id, limits: NO_LIMITS, expiresAt: null })
    const send = (secret: string) => ctx.send(secret, '/v1/responses', { model: 'm' })
    assert.equal((await send(a.secret)).status, 200)
    await ctx.feed.pollOnce()
    assert.equal((await send(b.secret)).status, 200)
    await ctx.feed.pollOnce()
    assert.equal((await send(a.secret)).status, 200)
    await ctx.feed.pollOnce()
    const blocked = await send(b.secret)
    assert.equal(blocked.status, 402)
    assert.equal(blocked.body.error.code, 'spend_limit_reached')
    assert.equal(blocked.body.error.limit.level, 'workspace')
    assert.equal(blocked.body.error.limit.period, 'weekly')

    // Member budget across all of a member's keys.
    ctx.store.updateMember(owner.id, { limits: { daily: 300_000 } })
    const mine = ctx.store.createKey({ label: 'mine', limits: NO_LIMITS, expiresAt: null, ownerMemberId: owner.id })
    assert.equal((await send(mine.secret)).status, 200)
    await ctx.feed.pollOnce()
    const memberBlocked = await send(mine.secret)
    assert.equal(memberBlocked.status, 402)
    assert.equal(memberBlocked.body.error.limit.level, 'member')
    // Revoking the key and creating a new one escapes nothing.
    ctx.store.revokeKey(mine.key.id)
    const again = ctx.store.createKey({ label: 'again', limits: NO_LIMITS, expiresAt: null, ownerMemberId: owner.id })
    assert.equal((await send(again.secret)).body.error.limit.level, 'member')

    // The key's cap is the lower of the admin and the owner layer.
    const layered = ctx.store.createKey({ label: 'layered', limits: { ...NO_LIMITS, daily: 5_000_000 }, ownerLimits: { ...NO_LIMITS, daily: 300_000 }, expiresAt: null })
    assert.equal((await send(layered.secret)).status, 200)
    await ctx.feed.pollOnce()
    const ownerBlocked = await send(layered.secret)
    assert.equal(ownerBlocked.body.error.limit.level, 'key')
    assert.equal(ownerBlocked.body.error.limit.limit_usd, '0.300000')

    // Key-level weekly caps still work on their own.
    const weekly = ctx.store.createKey({ label: 'weekly', limits: { ...NO_LIMITS, weekly: 300_000 }, expiresAt: null })
    assert.equal((await send(weekly.secret)).status, 200)
    await ctx.feed.pollOnce()
    const keyBlocked = await send(weekly.secret)
    assert.equal(keyBlocked.body.error.limit.level, 'key')
    assert.equal(keyBlocked.body.error.limit.period, 'weekly')
  } finally {
    await ctx.close()
  }
})

/** Independent literal checked against what the gateway actually sends on the wire. */
const EXPECTED_ZERO_CAPS = { maxInputUsdPerMillion: 0, maxOutputUsdPerMillion: 0, maxCachedInputUsdPerMillion: 0, maxImageUsdPerImage: 0 }

test('a $0 spend limit on a key, its member or its workspace routes to free sellers only and holds nothing', async () => {
  const ctx = await setup()
  try {
    const sentPolicy = () => decodePolicyHeader(ctx.buyer.captured.at(-1)!.headers[ROUTING_POLICY_HEADER] as string)
    const zero = ctx.store.createKey({ label: 'zero', limits: { ...NO_LIMITS, daily: 0 }, expiresAt: null })
    const answered = await ctx.send(zero.secret, '/v1/chat/completions', { model: 'free-model' })
    assert.equal(answered.status, 200, JSON.stringify(answered.body))
    assert.deepEqual(sentPolicy(), EXPECTED_ZERO_CAPS)
    assert.equal(ctx.buyer.captured.at(-1)!.headers[GATEWAY_CONTROL_HEADER], 'control-secret')
    assert.equal(ctx.accounting.heldUsdc(zero.key.id), 0, 'nothing is held against a cap that can never pay')

    // The owner's $0 layer under an admin cap, with the key's own free-only policy too.
    const owned = ctx.store.createKey({ label: 'owned', limits: { ...NO_LIMITS, total: 5_000_000 }, ownerLimits: { ...NO_LIMITS, total: 0 }, expiresAt: null, routingPolicy: { ...FREE_ONLY_PRICE_CAPS, minTrustScore: 40 } })
    assert.equal((await ctx.send(owned.secret, '/v1/responses', { model: 'free-model' })).status, 200)
    assert.deepEqual(sentPolicy(), { ...EXPECTED_ZERO_CAPS, minTrustScore: 40 })

    const member = ctx.store.createOwner({ label: 'M', email: null })
    ctx.store.updateMember(member.id, { limits: { weekly: 0 } })
    const ofMember = ctx.store.createKey({ label: 'member', limits: NO_LIMITS, expiresAt: null, ownerMemberId: member.id })
    assert.equal((await ctx.send(ofMember.secret, '/v1/messages', { model: 'free-model' })).status, 200)
    assert.deepEqual(sentPolicy(), EXPECTED_ZERO_CAPS)

    const ws = ctx.store.createWorkspace({ name: 'Free', buyerIdentity: 'ws-free', limits: { ...NO_LIMITS, monthly: 0 } })
    const ofWorkspace = ctx.store.createKey({ label: 'ws', workspaceId: ws.id, limits: NO_LIMITS, expiresAt: null })
    assert.equal((await ctx.send(ofWorkspace.secret, '/v1/chat/completions', { model: 'free-model' })).status, 200)
    assert.deepEqual(sentPolicy(), EXPECTED_ZERO_CAPS)

    // Model discovery (/v1/models and /v1/models/<id>) receives the inferred $0 price caps without spend admission.
    const models = await fetch(`http://127.0.0.1:${ctx.port}/v1/models`, { headers: { authorization: `Bearer ${zero.secret}` } })
    assert.equal(models.status, 200)
    assert.deepEqual(sentPolicy(), EXPECTED_ZERO_CAPS)
    const detail = await fetch(`http://127.0.0.1:${ctx.port}/v1/models/good-model`, { headers: { authorization: `Bearer ${zero.secret}` } })
    assert.equal(detail.status, 200)
    assert.deepEqual(sentPolicy(), EXPECTED_ZERO_CAPS)
    assert.equal(ctx.accounting.heldUsdc(zero.key.id), 0)
  } finally {
    await ctx.close()
  }
})

test('a $0 spend limit fails closed when the buyer cannot be held to free sellers', async () => {
  for (const options of [{ controlSecret: null }, { buyerPolicyUnsupported: () => true }]) {
    const ctx = await setup(options)
    try {
      const zero = ctx.store.createKey({ label: 'zero', limits: { ...NO_LIMITS, total: 0 }, expiresAt: null })
      const refused = await ctx.send(zero.secret, '/v1/chat/completions', { model: 'free-model' })
      assert.equal(refused.status, 503, JSON.stringify(refused.body))
      assert.equal(refused.body.error.code, options.controlSecret === null ? 'routing_policy_unavailable' : 'buyer_policy_unsupported')
      assert.equal(ctx.buyer.captured.length, 0, 'never routed unrestricted')
    } finally {
      await ctx.close()
    }
  }
})

test('an older buyer without free-only enforcement refuses $0 and explicit free-only keys regardless of remaining budget', async () => {
  // Simulates an attached buyer that accepts routing policies and reports spend, but predates free-only router/unit-billing guards.
  const ctx = await setup({ costUsdc: 400_000, capabilities: [VIDEO_BUDGET_CAPABILITY] })
  try {
    const zero = ctx.store.createKey({ label: 'zero', limits: { ...NO_LIMITS, daily: 0 }, expiresAt: null })
    const zeroRefused = await ctx.send(zero.secret, '/v1/chat/completions', { model: 'free-model' })
    assert.equal(zeroRefused.status, 402, JSON.stringify(zeroRefused.body))
    assert.equal(zeroRefused.body.error.code, 'spend_limit_reached')
    assert.equal(ctx.buyer.captured.length, 0)

    // Uncapped and positive-budget explicit free-only keys must ALSO be refused before reaching the older buyer.
    const uncappedFree = ctx.store.createKey({ label: 'uncapped-free', limits: NO_LIMITS, expiresAt: null, routingPolicy: FREE_ONLY_PRICE_CAPS })
    const uncappedRefused = await ctx.send(uncappedFree.secret, '/v1/chat/completions', { model: 'free-model' })
    assert.equal(uncappedRefused.status, 503, JSON.stringify(uncappedRefused.body))
    assert.equal(uncappedRefused.body.error.code, 'buyer_upgrade_required')

    const positiveFree = ctx.store.createKey({ label: 'positive-free', limits: { ...NO_LIMITS, daily: 10_000_000 }, expiresAt: null, routingPolicy: FREE_ONLY_PRICE_CAPS })
    const positiveRefused = await ctx.send(positiveFree.secret, '/v1/chat/completions', { model: 'free-model' })
    assert.equal(positiveRefused.status, 503, JSON.stringify(positiveRefused.body))
    assert.equal(positiveRefused.body.error.code, 'buyer_upgrade_required')

    // Explicit free-only video creates and free-only model discovery must also refuse against an older buyer.
    const positiveVideoRefused = await ctx.send(positiveFree.secret, '/api/v1/video/queue', { model: 'video-model', prompt: 'An ant' })
    assert.equal(positiveVideoRefused.status, 503, JSON.stringify(positiveVideoRefused.body))
    assert.equal(positiveVideoRefused.body.error.code, 'buyer_upgrade_required')

    for (const secret of [zero.secret, positiveFree.secret]) {
      const listRefused = await fetch(`http://127.0.0.1:${ctx.port}/v1/models`, { headers: { authorization: `Bearer ${secret}` } })
      assert.equal(listRefused.status, 503)
      assert.equal(((await listRefused.json()) as any).error.code, 'buyer_upgrade_required')
      const detailRefused = await fetch(`http://127.0.0.1:${ctx.port}/v1/models/good-model`, { headers: { authorization: `Bearer ${secret}` } })
      assert.equal(detailRefused.status, 503)
      assert.equal(((await detailRefused.json()) as any).error.code, 'buyer_upgrade_required')
    }
    assert.equal(ctx.buyer.captured.length, 0)

    const ws = ctx.store.createWorkspace({ name: 'OldBuyer', buyerIdentity: 'ws-old', limits: { ...NO_LIMITS, weekly: 300_000 } })
    const paid = ctx.store.createKey({ label: 'paid', workspaceId: ws.id, limits: NO_LIMITS, expiresAt: null })
    const free = ctx.store.createKey({ label: 'free', workspaceId: ws.id, limits: NO_LIMITS, expiresAt: null, routingPolicy: FREE_ONLY_PRICE_CAPS })
    assert.equal((await ctx.send(paid.secret, '/v1/chat/completions', { model: 'm' })).status, 200)
    await ctx.feed.pollOnce()
    const freeRefused = await ctx.send(free.secret, '/v1/chat/completions', { model: 'free-model' })
    assert.equal(freeRefused.status, 503, JSON.stringify(freeRefused.body))
    assert.equal(freeRefused.body.error.code, 'buyer_upgrade_required')
    assert.equal(ctx.buyer.captured.length, 1)
  } finally {
    await ctx.close()
  }
})

test('gateway rejects client-supplied external spending authorizations before forwarding', async () => {
  const ctx = await setup()
  try {
    const zero = ctx.store.createKey({ label: 'zero-auth', limits: { ...NO_LIMITS, daily: 0 }, expiresAt: null })
    const refused = await ctx.send(zero.secret, '/v1/chat/completions', { model: 'free-model' }, {
      'x-antseed-spending-auth': 'signed-auth-payload',
    })
    assert.equal(refused.status, 400, JSON.stringify(refused.body))
    assert.equal(refused.body.error.code, 'spending_auth_not_allowed')
    assert.equal(ctx.buyer.captured.length, 0)
  } finally {
    await ctx.close()
  }
})

test('free-only bypass falls back to normal admission when the buyer closes the capability socket', async () => {
  const ctx = await setup({ closeOnSpendFeed: true })
  try {
    const zero = ctx.store.createKey({ label: 'zero-close', limits: { ...NO_LIMITS, daily: 0 }, expiresAt: null })
    const refused = await ctx.send(zero.secret, '/v1/chat/completions', { model: 'free-model' })
    assert.equal(refused.status, 402, JSON.stringify(refused.body))
    assert.equal(refused.body.error.code, 'spend_limit_reached')
    assert.equal(ctx.buyer.captured.length, 0)
  } finally {
    await ctx.close()
  }
})

test('capability probe cancels when the client disconnects', async () => {
  let resolveProbeStarted = (): void => {}
  let resolveProbeClosed = (): void => {}
  let releaseProbe = (): void => {}
  const probeStarted = new Promise<void>((resolve) => { resolveProbeStarted = resolve })
  const probeClosed = new Promise<void>((resolve) => { resolveProbeClosed = resolve })
  const ctxSlow = await setup({
    spendFeedHandler: (req, res) => {
      if (!req.url?.includes(`${CAPABILITIES_ONLY_PARAM}=1`)) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          ok: true, bootId: 'abort-test', oldestSeq: 1, cursor: 0, events: [],
        }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.once('close', () => resolveProbeClosed())
      releaseProbe = () => {
        if (!res.writableEnded && !res.destroyed) {
          res.end(JSON.stringify({ ok: true, capabilities: ['free-only-routing'] }))
        }
      }
      resolveProbeStarted()
    },
  })
  try {
    const zero = ctxSlow.store.createKey({ label: 'zero-disconnect', limits: { ...NO_LIMITS, daily: 0 }, expiresAt: null })
    const clientReq = http.request({
      hostname: '127.0.0.1',
      port: ctxSlow.port,
      path: '/v1/chat/completions',
      method: 'POST',
      headers: { authorization: `Bearer ${zero.secret}`, 'content-type': 'application/json' },
    })
    const clientClosed = new Promise<void>((resolve) => { clientReq.on('error', () => resolve()); clientReq.on('close', () => resolve()) })
    clientReq.end(JSON.stringify({ model: 'free-model' }))
    await probeStarted
    clientReq.destroy()
    await Promise.all([clientClosed, probeClosed])
    releaseProbe()
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(ctxSlow.buyer.captured.length, 0, 'aborted client must not start inference after probe completes')
  } finally {
    await ctxSlow.close()
  }
})

test('capability probe rejects oversized responses and falls back to normal admission', async () => {
  const huge = JSON.stringify({ ok: true, capabilities: ['free-only-routing'], pad: 'x'.repeat(80 * 1024) })
  const ctxHuge = await setup({
    spendFeedHandler: (req, res) => {
      if (req.url?.includes(`${CAPABILITIES_ONLY_PARAM}=1`)) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(huge)
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        ok: true, bootId: 'huge-test', oldestSeq: 1, cursor: 0, events: [], capabilities: ['free-only-routing'],
      }))
    },
  })
  try {
    const zero = ctxHuge.store.createKey({ label: 'zero-huge', limits: { ...NO_LIMITS, daily: 0 }, expiresAt: null })
    const refused = await ctxHuge.send(zero.secret, '/v1/chat/completions', { model: 'free-model' })
    assert.equal(refused.status, 402, JSON.stringify(refused.body))
    assert.equal(ctxHuge.buyer.captured.length, 0)
  } finally {
    await ctxHuge.close()
  }
})

test('a $0 spend limit still enforces normal budget admission on video creates, while committed video jobs stay retrievable', async () => {
  const ctx = await setup()
  try {
    const zero = ctx.store.createKey({ label: 'zero-video', limits: { ...NO_LIMITS, daily: 0 }, expiresAt: null })
    const refused = await ctx.send(zero.secret, '/api/v1/video/queue', { model: 'video-model', prompt: 'An ant' })
    assert.equal(refused.status, 402, JSON.stringify(refused.body))
    assert.equal(refused.body.error.code, 'spend_limit_reached')
    assert.equal(ctx.buyer.captured.length, 0)

    // Ordinary non-zero configured price caps stay in place on committed retrieves when spend limits remain positive.
    const owner = ctx.store.createKey({ label: 'video-owner', limits: { ...NO_LIMITS, daily: 1_000_000 }, expiresAt: null })
    const queued = await ctx.send(owner.secret, '/api/v1/video/queue', { model: 'seedance', prompt: 'An ant' })
    assert.equal(queued.status, 200, JSON.stringify(queued.body))
    ctx.store.updateKey(owner.key.id, { routingPolicy: { maxInputUsdPerMillion: 5 } })
    const withNonZeroCap = await ctx.send(owner.secret, '/api/v1/video/retrieve', { model: 'seedance', queue_id: 'job-1' })
    assert.equal(withNonZeroCap.status, 200, JSON.stringify(withNonZeroCap.body))
    assert.deepEqual(
      decodePolicyHeader(ctx.buyer.captured.at(-1)!.headers[ROUTING_POLICY_HEADER] as string),
      { maxInputUsdPerMillion: 5 },
      'ordinary configured price caps are preserved on committed video retrieves',
    )

    // Lowering the spend limit to $0 and explicitly switching to free-only with a blocked seller
    // grandfathers the already-committed retrieve without its $0 price caps while keeping blockedPeerIds.
    const blockedPeer = 'aa'.repeat(20)
    ctx.store.updateKey(owner.key.id, {
      limits: { daily: 0 },
      routingPolicy: { ...FREE_ONLY_PRICE_CAPS, blockedPeerIds: [blockedPeer] },
    })
    const retrieved = await ctx.send(owner.secret, '/api/v1/video/retrieve', { model: 'seedance', queue_id: 'job-1' })
    assert.equal(retrieved.status, 200, JSON.stringify(retrieved.body))
    const retrieveHeader = ctx.buyer.captured.at(-1)!.headers[ROUTING_POLICY_HEADER] as string | undefined
    assert.ok(retrieveHeader, 'non-price restrictions stay on committed retrieve')
    assert.deepEqual(decodePolicyHeader(retrieveHeader), { blockedPeerIds: [blockedPeer] })

    // Simulate a failed startup commitment read through store fault injection, then restore reads before the first retrieve.
    ctx.store.updateKey(owner.key.id, { routingPolicy: null })
    const originalList = ctx.store.listVideoCommitments.bind(ctx.store)
    let failReads = true
    ctx.store.listVideoCommitments = (now) => {
      if (failReads) throw new Error('database is locked')
      return originalList(now)
    }
    const restartedAccounting = new GatewayAccounting(ctx.store, { holdUsdc: 100_000, settleGraceMs: 20 })
    const restartedServer = new GatewayServer({
      store: ctx.store,
      accounting: restartedAccounting,
      buyerPort: ctx.buyer.port,
      identityAddress: async () => null,
      spendFeedState: () => ctx.feed.state,
      refreshSpendFeed: () => ctx.feed.pollOnce(),
      buyerHasCapability: (name) => ctx.feed.hasCapability(name),
      controlSecret: 'control-secret',
      console: null,
    })
    try {
      const restartedPort = await restartedServer.start()
      assert.equal(restartedAccounting.videoCommitmentsReady(), false)
      failReads = false
      const retried = await sendToGateway(restartedPort, owner.secret, '/api/v1/video/retrieve', { model: 'seedance', queue_id: 'job-1' })
      assert.equal(retried.status, 200, JSON.stringify(retried.body))
      assert.equal(ctx.buyer.captured.at(-1)!.headers[ROUTING_POLICY_HEADER], undefined, 'retried load sees commitment before policy resolution')
    } finally {
      ctx.store.listVideoCommitments = originalList
      await restartedServer.stop()
      restartedAccounting.dispose()
    }
  } finally {
    await ctx.close()
  }
})

test('a $0 spend limit hides video offers from model discovery, while an explicit free-only policy with budget keeps them', async () => {
  const ctx = await setup({
    capabilities: ['free-only-routing'],
    models: [
      { id: 'free-chat', aliases: [], type: 'text' },
      { id: 'free-video', aliases: [], type: 'video' },
    ],
  })
  try {
    const zeroKey = ctx.store.createKey({ label: 'zero-models', limits: { ...NO_LIMITS, daily: 0 }, expiresAt: null })
    const explicitFreeKey = ctx.store.createKey({ label: 'explicit-free-models', limits: NO_LIMITS, expiresAt: null, routingPolicy: FREE_ONLY_PRICE_CAPS })

    const zeroList = await fetch(`http://127.0.0.1:${ctx.port}/v1/models`, { headers: { authorization: `Bearer ${zeroKey.secret}` } })
    assert.equal(zeroList.status, 200)
    assert.deepEqual(((await zeroList.json()) as { data: Array<{ id: string }> }).data.map((m) => m.id), ['free-chat'])
    assert.equal(ctx.buyer.captured.at(-1)!.headers[EXCLUDE_VIDEO_MODELS_HEADER], '1')

    const zeroVideoDetail = await fetch(`http://127.0.0.1:${ctx.port}/v1/models/free-video`, { headers: { authorization: `Bearer ${zeroKey.secret}` } })
    assert.equal(zeroVideoDetail.status, 404)

    const explicitList = await fetch(`http://127.0.0.1:${ctx.port}/v1/models`, { headers: { authorization: `Bearer ${explicitFreeKey.secret}` } })
    assert.equal(explicitList.status, 200)
    assert.deepEqual(((await explicitList.json()) as { data: Array<{ id: string }> }).data.map((m) => m.id), ['free-chat', 'free-video'])
    assert.equal(ctx.buyer.captured.at(-1)!.headers[EXCLUDE_VIDEO_MODELS_HEADER], undefined)

    const explicitVideoDetail = await fetch(`http://127.0.0.1:${ctx.port}/v1/models/free-video`, { headers: { authorization: `Bearer ${explicitFreeKey.secret}` } })
    assert.equal(explicitVideoDetail.status, 200)
  } finally {
    await ctx.close()
  }
})

test('a free-only routing policy keeps working once its workspace budget is spent; paid keys are still refused', async () => {
  const ctx = await setup({ costUsdc: 400_000 })
  try {
    const ws = ctx.store.createWorkspace({ name: 'W', buyerIdentity: 'ws-w', limits: { ...NO_LIMITS, weekly: 300_000 } })
    const paid = ctx.store.createKey({ label: 'paid', workspaceId: ws.id, limits: NO_LIMITS, expiresAt: null })
    const free = ctx.store.createKey({ label: 'free', workspaceId: ws.id, limits: NO_LIMITS, expiresAt: null, routingPolicy: FREE_ONLY_PRICE_CAPS })
    assert.equal((await ctx.send(paid.secret, '/v1/responses', { model: 'm' })).status, 200)
    await ctx.feed.pollOnce()
    const blocked = await ctx.send(paid.secret, '/v1/responses', { model: 'm' })
    assert.equal(blocked.status, 402)
    assert.equal(blocked.body.error.code, 'spend_limit_reached')

    const answered = await ctx.send(free.secret, '/v1/responses', { model: 'free-model' })
    assert.equal(answered.status, 200, JSON.stringify(answered.body))
    assert.deepEqual(decodePolicyHeader(ctx.buyer.captured.at(-1)!.headers[ROUTING_POLICY_HEADER] as string), EXPECTED_ZERO_CAPS)
    assert.equal(ctx.accounting.heldUsdc(free.key.id), 0)

    // A free-only key with its own $0 cap too.
    const zeroFree = ctx.store.createKey({ label: 'zero-free', workspaceId: ws.id, limits: { ...NO_LIMITS, daily: 0 }, expiresAt: null, routingPolicy: FREE_ONLY_PRICE_CAPS })
    assert.equal((await ctx.send(zeroFree.secret, '/v1/chat/completions', { model: 'free-model' })).status, 200)
  } finally {
    await ctx.close()
  }
})

test('a non-zero cap that is spent still answers 402 and is not turned into free-only routing', async () => {
  const ctx = await setup({ costUsdc: 1_000_000 })
  try {
    const { secret } = ctx.store.createKey({ label: 'dollar', limits: { ...NO_LIMITS, daily: 1_000_000 }, expiresAt: null })
    assert.equal((await ctx.send(secret, '/v1/chat/completions', { model: 'm' })).status, 200)
    assert.equal(ctx.buyer.captured[0]!.headers[ROUTING_POLICY_HEADER], undefined, 'a cap with room left adds no price caps')
    await ctx.feed.pollOnce()
    const refused = await ctx.send(secret, '/v1/chat/completions', { model: 'm' })
    assert.equal(refused.status, 402)
    assert.equal(refused.body.error.code, 'spend_limit_reached')
    assert.equal(refused.body.error.limit.limit_usd, '1.000000')
    assert.equal(ctx.buyer.captured.length, 1)
  } finally {
    await ctx.close()
  }
})

test('content is logged only when enabled, and keys of disabled members stop working', async () => {
  const ctx = await setup()
  try {
    ctx.store.setSetting(OBSERVABILITY_SETTING, { otlpEndpoint: null, otlpHeaders: {}, logContent: true, retentionDays: null })
    const member = ctx.store.createOwner({ label: 'O', email: null })
    const { secret, key } = ctx.store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null, ownerMemberId: member.id })
    assert.equal((await ctx.send(secret, '/v1/responses', { model: 'm', input: 'hello' })).status, 200)
    const [listed] = ctx.store.listRequests({ keyId: key.id })
    const row = ctx.store.getRequest(listed!.tag)
    assert.equal(row!.requestBody, '{"model":"m","input":"hello"}')
    assert.equal(row!.responseBody, '{"answer":"ok"}')

    ctx.store.setMemberStatus(member.id, 'disabled')
    assert.equal((await ctx.send(secret, '/v1/responses', { model: 'm' })).status, 401)
  } finally {
    await ctx.close()
  }
})

test('requests under /console go to the console handler before API-key auth', async () => {
  const seen: string[] = []
  const ctx = await setup({
    console: {
      async handle(req, res) {
        seen.push(req.url ?? '')
        res.writeHead(200, { 'content-type': 'text/plain' }).end('console')
        return true
      },
    },
  })
  try {
    const response = await ctx.send('no-key', '/console/api/auth/config', {})
    assert.equal(response.status, 200)
    assert.equal(response.body, 'console')
    assert.equal((await ctx.send('no-key', '/consoles', {})).status, 404)
    assert.deepEqual(seen, ['/console/api/auth/config'])
  } finally {
    await ctx.close()
  }
})

test('a non-default buyer identity always goes to the buyer with the control secret', async () => {
  const ctx = await setup()
  try {
    const team = ctx.store.createKey({ label: 'team', buyerIdentity: 'team-a', limits: NO_LIMITS, expiresAt: null })
    assert.equal((await ctx.send(team.secret, '/v1/chat/completions', { model: 'm' })).status, 200)
    const headers = ctx.buyer.captured[0]!.headers
    assert.equal(headers[BUYER_IDENTITY_HEADER], 'team-a')
    assert.equal(headers[GATEWAY_CONTROL_HEADER], 'control-secret')
    assert.equal(headers[ROUTING_POLICY_HEADER], undefined)
  } finally {
    await ctx.close()
  }
})

test('a policy that changes nothing is not sent, so the request routes as with no policy at all', async () => {
  const ctx = await setup()
  try {
    ctx.store.setSetting(GATEWAY_ROUTING_SETTING, { sort: 'balanced', preferFreePeers: false, requireVerified: false })
    const { secret } = ctx.store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null, routingPolicy: { requireTee: false } })
    assert.equal((await ctx.send(secret, '/v1/chat/completions', { model: 'qwen3-coder' })).status, 200)
    assert.equal(ctx.buyer.captured[0]!.headers[ROUTING_POLICY_HEADER], undefined)
    assert.equal(ctx.buyer.captured[0]!.headers[GATEWAY_CONTROL_HEADER], undefined)

    // Only the settings that matter go out.
    ctx.store.setSetting(GATEWAY_ROUTING_SETTING, { sort: 'balanced', preferFreePeers: false, minTrustScore: 5 })
    await ctx.send(secret, '/v1/chat/completions', { model: 'qwen3-coder' })
    assert.deepEqual(decodePolicyHeader(ctx.buyer.captured[1]!.headers[ROUTING_POLICY_HEADER] as string), { minTrustScore: 5 })
  } finally {
    await ctx.close()
  }
})

test('a failure after admission answers 500 and releases the hold', async () => {
  const ctx = await setup({ costUsdc: 1 })
  try {
    const { secret, key } = ctx.store.createKey({ label: 'k', limits: { ...NO_LIMITS, daily: 1_000_000 }, expiresAt: null })
    await ctx.feed.pollOnce()
    const getSetting = ctx.store.getSetting.bind(ctx.store)
    ctx.store.getSetting = (<T>(name: string): T | null => {
      if (name === OBSERVABILITY_SETTING) throw new Error('settings unavailable')
      return getSetting<T>(name)
    }) as typeof ctx.store.getSetting
    const response = await ctx.send(secret, '/v1/responses', { model: 'm' })
    assert.equal(response.status, 500)
    assert.equal(response.body.error.code, 'internal_error')
    assert.equal(ctx.accounting.heldUsdc(key.id), 0, 'the hold is released')
    const [row] = ctx.store.listRequests({ keyId: key.id })
    assert.equal(row!.status, 500)
    assert.equal(ctx.buyer.captured.length, 0)
    ctx.store.getSetting = getSetting
  } finally {
    await ctx.close()
  }
})

test('the gateway itself can call /v1 as a key by id with the control secret; nobody else can, and the header never reaches the buyer', async () => {
  const ctx = await setup()
  try {
    const { key } = ctx.store.createKey({ label: 'chat', limits: NO_LIMITS, expiresAt: null })
    const body = { model: 'm', messages: [] }
    const asKey = { [GATEWAY_INTERNAL_KEY_HEADER]: key.id }
    // A key id alone, or with a wrong secret, is not a key.
    assert.equal((await ctx.send('', '/v1/chat/completions', body, asKey)).status, 401)
    assert.equal((await ctx.send('', '/v1/chat/completions', body, { ...asKey, [GATEWAY_CONTROL_HEADER]: 'nope' })).status, 401)
    const ok = await ctx.send('', '/v1/chat/completions', body, { ...asKey, [GATEWAY_CONTROL_HEADER]: 'control-secret' })
    assert.equal(ok.status, 200)
    const forwarded = ctx.buyer.captured.at(-1)!
    assert.equal(forwarded.headers[GATEWAY_INTERNAL_KEY_HEADER], undefined)
    // Accounted to that key like any request with it.
    assert.equal(ctx.store.getKey(key.id)!.lastUsedAt !== null, true)
    // From anyone else the header is ignored: a valid Bearer key still works and is the key used.
    const { secret: clientSecret, key: clientKey } = ctx.store.createKey({ label: 'client', limits: NO_LIMITS, expiresAt: null })
    assert.equal((await ctx.send(clientSecret, '/v1/chat/completions', body, asKey)).status, 200)
    assert.equal((await ctx.send(clientSecret, '/v1/chat/completions', body, { ...asKey, [GATEWAY_CONTROL_HEADER]: 'nope' })).status, 200)
    assert.equal(ctx.store.listRequests({ keyId: clientKey.id }).length, 2)
    assert.equal(ctx.buyer.captured.at(-1)!.headers[GATEWAY_INTERNAL_KEY_HEADER], undefined)
    // A revoked key stops working this way too.
    ctx.store.revokeKey(key.id)
    assert.equal((await ctx.send('', '/v1/chat/completions', body, { ...asKey, [GATEWAY_CONTROL_HEADER]: 'control-secret' })).status, 401)
  } finally {
    await ctx.close()
  }
})
