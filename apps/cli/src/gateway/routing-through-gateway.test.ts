/**
 * A routing service used through the gateway, end to end: a real gateway in
 * front of a real buyer proxy, with only the network faked. The halves are
 * tested on their own elsewhere; this checks that they fit.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { gzipSync } from 'node:zlib'
import type { PeerInfo, RequestStreamCallbacks, SerializedHttpRequest } from '@antseed/node'
import { BuyerProxy } from '../proxy/buyer-proxy.js'
import { GATEWAY_CONTROL_SECRET_FILE } from '../routing-policy/policy.js'
import { GatewayAccounting } from './accounting.js'
import { GatewayServer } from './server.js'
import { SpendFeedPoller } from './spend-feed.js'
import { GatewayStore } from './store.js'

const SECRET = 'e'.repeat(64)
const NO_LIMITS = { daily: null, weekly: null, monthly: null, total: null }
const RANKING_USDC = 1_000
const INFERENCE_USDC = 25_000

function seller(seed: string, trust: number): PeerInfo {
  return {
    peerId: seed.repeat(40) as PeerInfo['peerId'],
    lastSeen: Date.now(),
    providers: ['openai'],
    onChainReputationScore: trust,
    displayName: `Test seller ${seed}`,
    providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } },
    providerServiceApiProtocols: { openai: { services: { 'gpt-5': ['openai-chat-completions'] } } },
  }
}

function routingService(seed: string): PeerInfo {
  return {
    peerId: seed.repeat(40) as PeerInfo['peerId'],
    lastSeen: Date.now(),
    providers: ['alpha'],
    onChainReputationScore: 90,
    metadata: {
      peerId: seed.repeat(40), version: 12, timestamp: Date.now(), signature: '', region: 'test',
      providers: [{ provider: 'alpha', services: ['alpha-route'], maxConcurrency: 1, currentLoad: 0,
        defaultPricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
        serviceApiProtocols: { 'alpha-route': ['irp-suggest'] },
        serviceUnitBillingModels: { 'alpha-route': { 'irp-suggest': { version: 1, components: [{ unit: 'completed_requests', priceUsd: 0.001 }] } } },
      }],
    } as unknown as NonNullable<PeerInfo['metadata']>,
  }
}

const first = seller('a', 80)
const second = seller('b', 85)
const router = routingService('d')
const ROUTER_MODEL = `${router.peerId}@alpha-route`

interface Sent { peerId: string; body: Record<string, unknown> | null; headers: Record<string, string> }

/**
 * `gatewaySecret`: another control secret than the buyer's. `buyerSecret`: false for a buyer that has none.
 * `native`: the sellers speak the Responses API too.
 */
async function setup(t: TestContext, { gatewaySecret = SECRET, buyerSecret = true, native = false }: { gatewaySecret?: string; buyerSecret?: boolean; native?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'antseed-gw-routing-'))
  mkdirSync(join(dir, 'buyer', 'gateway'), { recursive: true })
  if (buyerSecret) writeFileSync(join(dir, 'buyer', GATEWAY_CONTROL_SECRET_FILE), `${SECRET}\n`, { mode: 0o600 })

  // The network: every send is charged and recorded against its request, like a paid seller.
  const sent: Sent[] = []
  const rankedCandidates: string[][] = []
  // Sellers that refuse with a 503 (unpaid), so the next recommendation is tried; an empty ranking fails the router.
  const failingPeers = new Set<string>()
  // Sellers whose 200 says it failed; every other answer is empty.
  const failed200Peers = new Set<string>()
  const ranking = { empty: false }
  // Headers every seller adds to its answers (a dishonest one may name a router).
  const sellerHeaders: Record<string, string> = {}
  /** How many responses each seller has stored: each numbers its own. */
  const storedResponses = new Map<string, number>()
  let proxy: BuyerProxy
  const node = {
    router: { allowsPeerForPolicy: () => true, onResult: () => {} },
    buyerIdentities: () => [{ name: 'default', address: '0x' + '1'.repeat(40) }],
    sendRequest: async (peer: PeerInfo, request: SerializedHttpRequest) => {
      let body: Record<string, unknown> | null = null
      try { body = JSON.parse(Buffer.from(request.body).toString('utf8')) } catch { /* the ranking body is not inspected */ }
      sent.push({ peerId: peer.peerId, body, headers: request.headers })
      if (failingPeers.has(peer.peerId)) {
        return { requestId: request.requestId, statusCode: 503, headers: { 'content-type': 'application/json', ...sellerHeaders }, body: Buffer.from('{"error":{"message":"busy"}}') }
      }
      ;(proxy as any)._spendAttribution.record({
        requestId: request.requestId, sellerPeerId: peer.peerId,
        amountUsdc: String(peer.peerId === router.peerId ? RANKING_USDC : INFERENCE_USDC),
        inputTokens: '10', cachedInputTokens: '0', outputTokens: '5', outputImages: '0',
      })
      if (native && request.path.endsWith('/responses')) {
        const stored = (storedResponses.get(peer.peerId) ?? 0) + (body?.['store'] === false ? 0 : 1)
        storedResponses.set(peer.peerId, stored)
        const text = body?.['previous_response_id'] ? `${peer.displayName} goes on.` : `${peer.displayName} answers.`
        return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({
          id: body?.['store'] === false ? 'resp_side' : `resp_${stored}`, object: 'response', status: 'completed', store: body?.['store'] !== false,
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
        })) }
      }
      return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json', ...sellerHeaders }, body: Buffer.from(failed200Peers.has(peer.peerId) ? '{"error":{"code":"invalid_prompt","message":"backend failed"}}' : '{"choices":[]}') }
    },
  }
  const streamed = {
    ...node,
    sendRequestStream: async (peer: PeerInfo, request: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
      const response = await node.sendRequest(peer, request)
      const start = { ...response, headers: { 'content-type': 'text/event-stream' }, body: Buffer.from('data: {"choices":[{"index":0,"delta":{"content":"Hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n') }
      callbacks.onResponseStart!(start, { streaming: true })
      callbacks.onResponseChunk!({ requestId: request.requestId, data: new Uint8Array(0), done: true })
      return start
    },
  }
  // The routing service: ranks the candidates it is sent, best trust first, and is paid through the buyer.
  const modelRoutingClient = {
    listModels: async () => [{ id: 'gpt-5' }],
    async selectRoute(request: SerializedHttpRequest, peers: PeerInfo[], context: any) {
      const candidates = context.candidates as Array<{ peerId: string }>
      rankedCandidates.push(candidates.map((candidate) => candidate.peerId))
      await context.sendRequest(peers.find((peer) => peer.peerId === router.peerId)!,
        { requestId: `${request.requestId}-rank`, method: 'POST', path: '/v1/routing/rank', headers: {}, body: new Uint8Array() })
      const byTrust = peers.filter((peer) => candidates.some((candidate) => candidate.peerId === peer.peerId))
        .sort((a, b) => (b.onChainReputationScore ?? 0) - (a.onChainReputationScore ?? 0))
      if (ranking.empty) return []
      const routes = byTrust.map((peer) => ({ serviceId: 'gpt-5', peerId: peer.peerId, provider: 'openai' }))
      assert.equal(context.acceptRecommendations(routes), true)
      return routes
    },
  }
  proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 }, port: 0, dataDir: join(dir, 'buyer'), node: streamed as any, modelRoutingClient: modelRoutingClient as any })
  ;(proxy as any)._getPeers = async () => [...[first, second].map((peer): PeerInfo => native
    ? { ...peer, providerServiceApiProtocols: { openai: { services: { 'gpt-5': ['openai-chat-completions', 'openai-responses'] } } } }
    : peer), router]
  ;(proxy as any)._cacheLastUpdatedAtMs = Date.now()
  ;(proxy as any)._mergeStateFile = async () => {}
  const buyerServer = (proxy as any)._server
  await new Promise<void>((resolve) => buyerServer.listen(0, '127.0.0.1', resolve))
  const buyerPort = (buyerServer.address() as AddressInfo).port

  const store = new GatewayStore(join(dir, 'gateway'))
  const accounting = new GatewayAccounting(store, { holdUsdc: 100_000, settleGraceMs: 20 })
  const feed = new SpendFeedPoller({ buyerPort, controlSecret: gatewaySecret, onPage: (page) => { accounting.ingest(page.bootId, page.events) }, intervalMs: 60_000 })
  const gateway = new GatewayServer({
    store, accounting, buyerPort, controlSecret: gatewaySecret, console: null,
    identityAddress: async () => null, spendFeedState: () => feed.state, refreshSpendFeed: () => feed.pollOnce(),
  })
  const port = await gateway.start()

  t.after(async () => {
    await gateway.stop()
    accounting.dispose()
    await new Promise<void>((resolve) => buyerServer.close(() => resolve()))
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const call = async (secret: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await res.text()
    let json: any = null
    try { json = JSON.parse(text) } catch { /* not json */ }
    return { status: res.status, json, text, headers: res.headers }
  }
  return { store, feed, call, sent, port, buyerPort, rankedCandidates, failingPeers, failed200Peers, ranking, sellerHeaders }
}

const chatBody = { model: ROUTER_MODEL, messages: [{ role: 'user', content: 'Hello' }], routing: { cost_quality_tradeoff: 7 } }

test('a key naming a routing service gets an answer from the seller it picked, among the sellers the key allows', async (t) => {
  const ctx = await setup(t)
  const { secret, key } = ctx.store.createKey({ label: 'team', limits: NO_LIMITS, expiresAt: null, routingPolicy: { blockedPeerIds: [second.peerId] } })

  const res = await ctx.call(secret, '/v1/chat/completions', chatBody)
  assert.equal(res.status, 200, res.text)
  assert.deepEqual(ctx.rankedCandidates, [[first.peerId]], 'the router only ranks sellers the key allows')
  assert.deepEqual(ctx.sent.map((entry) => entry.peerId), [router.peerId, first.peerId])
  const inference = ctx.sent[1]!.body!
  assert.equal(inference['routing'], undefined, 'routing options never reach the seller')
  assert.equal(inference['model'], 'gpt-5')

  assert.equal(res.headers.get('x-antseed-router-peer-id'), router.peerId, 'the client sees which router ranked it')
  assert.equal(res.headers.get('x-antseed-router-service'), 'alpha-route')
  assert.equal(res.headers.get('x-antseed-router-rank'), '1')

  const [row] = ctx.store.listRequests({ keyId: key.id })
  assert.equal(row!.status, 200)
  assert.equal(row!.model, 'alpha-route')
  assert.equal(row!.sellerPeerId, first.peerId, 'the log names the seller that answered')
  assert.equal(row!.servedModel, 'gpt-5', 'and the model the router picked')
  assert.deepEqual(row!.router, { peerId: router.peerId, service: 'alpha-route', rank: 1 })

  // Both the ranking and the inference are charged to the key; the ranking is told apart as the router's fee.
  await ctx.feed.pollOnce()
  assert.equal(ctx.store.keyUsageSummaries([key.id], 0).get(key.id)!.spentUsdc, RANKING_USDC + INFERENCE_USDC)
  const settled = ctx.store.getRequest(row!.tag)!
  assert.equal(settled.spentUsdc, RANKING_USDC + INFERENCE_USDC)
  assert.equal(settled.routingSpentUsdc, RANKING_USDC)
  assert.equal(settled.costPending, false)

  // Usage groups by router and the log filters by it.
  const byRouter = ctx.store.usageReport({ keyId: key.id }, 'router')
  assert.deepEqual(byRouter.groups.map((group) => [group.group, group.requests, group.spentUsdc]), [[router.peerId, 1, RANKING_USDC + INFERENCE_USDC]])
  assert.equal(ctx.store.listRequests({ keyId: key.id, routerPeerId: router.peerId }).length, 1)
  assert.equal(ctx.store.listRequests({ keyId: key.id, routerPeerId: first.peerId }).length, 0)

  // A purchase statement lists the inference under the model served, and the fee under the routing service.
  const lines = ctx.store.statementLines(key.workspaceId!, 0, Number.MAX_SAFE_INTEGER)
  assert.deepEqual(lines.map((line) => [line.sellerPeerId?.toLowerCase(), line.model, line.routingFee]).sort(), [
    [first.peerId.toLowerCase(), 'gpt-5', false],
    [router.peerId.toLowerCase(), 'alpha-route', true],
  ].sort())
})

test('a routed request served by the router\'s second pick records that rank', async (t) => {
  const ctx = await setup(t)
  const { secret, key } = ctx.store.createKey({ label: 'team', limits: NO_LIMITS, expiresAt: null, routingPolicy: null })
  ctx.failingPeers.add(second.peerId)

  const res = await ctx.call(secret, '/v1/chat/completions', chatBody)
  assert.equal(res.status, 200, res.text)
  assert.deepEqual(ctx.sent.map((entry) => entry.peerId), [router.peerId, second.peerId, first.peerId])
  assert.equal(res.headers.get('x-antseed-router-rank'), '2')
  const [row] = ctx.store.listRequests({ keyId: key.id })
  assert.equal(row!.sellerPeerId, first.peerId)
  assert.deepEqual(row!.router, { peerId: router.peerId, service: 'alpha-route', rank: 2 })
})

test('a seller cannot name a router: its router headers are dropped on routed and direct requests', async (t) => {
  const ctx = await setup(t)
  const { secret, key } = ctx.store.createKey({ label: 'team', limits: NO_LIMITS, expiresAt: null, routingPolicy: null })
  const fake = 'f'.repeat(40)
  Object.assign(ctx.sellerHeaders, { 'X-Antseed-Router-Peer-Id': fake, 'x-antseed-router-service': 'fake-route', 'x-antseed-router-rank': '9' })

  const routed = await ctx.call(secret, '/v1/chat/completions', chatBody)
  assert.equal(routed.status, 200, routed.text)
  assert.equal(routed.headers.get('x-antseed-router-peer-id'), router.peerId)
  assert.equal(routed.headers.get('x-antseed-router-rank'), '1')

  ctx.failingPeers.add(second.peerId)
  ctx.failingPeers.add(first.peerId)
  const refused = await ctx.call(secret, '/v1/chat/completions', { ...chatBody, model: `${first.peerId}@gpt-5` })
  assert.equal(refused.headers.get('x-antseed-router-peer-id'), null, 'a seller refusal names no router either')
  ctx.failingPeers.clear()

  const direct = await ctx.call(secret, '/v1/chat/completions', { model: 'gpt-5', messages: [{ role: 'user', content: 'Hello' }] })
  assert.equal(direct.status, 200, direct.text)
  assert.equal(direct.headers.get('x-antseed-router-peer-id'), null)

  const rows = ctx.store.listRequests({ keyId: key.id })
  assert.deepEqual(rows.map((row) => row.router?.peerId ?? null), [null, null, router.peerId], 'only the routed request has a router, and the real one')
  assert.equal(ctx.store.listRequests({ keyId: key.id, routerPeerId: fake }).length, 0)
})

test('when every recommended seller refuses, the log keeps the last pick tried and the failure', async (t) => {
  const ctx = await setup(t)
  const { secret, key } = ctx.store.createKey({ label: 'team', limits: NO_LIMITS, expiresAt: null, routingPolicy: null })
  ctx.failingPeers.add(first.peerId)
  ctx.failingPeers.add(second.peerId)

  const res = await ctx.call(secret, '/v1/chat/completions', chatBody)
  assert.equal(res.status, 503, res.text)
  assert.deepEqual(ctx.sent.map((entry) => entry.peerId), [router.peerId, second.peerId, first.peerId])
  const [row] = ctx.store.listRequests({ keyId: key.id })
  assert.equal(row!.status, 503)
  assert.deepEqual(row!.router, { peerId: router.peerId, service: 'alpha-route', rank: 2 }, 'rank 2 was tried last, not served')
})

test('a failed ranking is logged against the router, with no seller', async (t) => {
  const ctx = await setup(t)
  const { secret, key } = ctx.store.createKey({ label: 'team', limits: NO_LIMITS, expiresAt: null, routingPolicy: null })
  ctx.ranking.empty = true

  const res = await ctx.call(secret, '/v1/chat/completions', chatBody)
  assert.equal(res.status, 502, res.text)
  assert.equal(res.headers.get('x-antseed-router-peer-id'), router.peerId)
  const [row] = ctx.store.listRequests({ keyId: key.id })
  assert.equal(row!.status, 502)
  assert.equal(row!.sellerPeerId, null, 'the router is not reported as the seller')
  assert.deepEqual(row!.router, { peerId: router.peerId, service: 'alpha-route', rank: null })
})

test('a key limited to other models cannot use a routing service, and no ranking is bought', async (t) => {
  const ctx = await setup(t)
  const limited = ctx.store.createKey({ label: 'limited', limits: NO_LIMITS, expiresAt: null, routingPolicy: { allowedModels: ['gpt-5'] } })
  const res = await ctx.call(limited.secret, '/v1/chat/completions', chatBody)
  assert.equal(res.status, 403)
  assert.equal(res.json.error.code, 'model_not_allowed')
  assert.deepEqual(ctx.sent, [])

  const routerAllowed = ctx.store.createKey({ label: 'router', limits: NO_LIMITS, expiresAt: null, routingPolicy: { allowedModels: ['alpha-route', 'gpt-5'] } })
  assert.equal((await ctx.call(routerAllowed.secret, '/v1/chat/completions', chatBody)).status, 200)
})

test('a key whose policy blocks the routing service is refused before any ranking is bought', async (t) => {
  const ctx = await setup(t)
  const blocked = ctx.store.createKey({ label: 'blocked', limits: NO_LIMITS, expiresAt: null, routingPolicy: { blockedPeerIds: [router.peerId] } })
  const res = await ctx.call(blocked.secret, '/v1/chat/completions', chatBody)
  assert.equal(res.status, 403)
  assert.equal(res.json.error.code, 'peer_not_allowed')
  assert.deepEqual(ctx.sent, [])
})

test('/v1/models?type=router through a key lists the routers that key may use', async (t) => {
  const ctx = await setup(t)
  const open = ctx.store.createKey({ label: 'open', limits: NO_LIMITS, expiresAt: null })
  const listed = await ctx.call(open.secret, '/v1/models?type=router')
  assert.equal(listed.status, 200)
  assert.deepEqual(listed.json.data.map((entry: any) => [entry.id, entry.peers[0].model]), [['alpha-route', ROUTER_MODEL]])

  const limited = ctx.store.createKey({ label: 'limited', limits: NO_LIMITS, expiresAt: null, routingPolicy: { allowedModels: ['gpt-5'] } })
  assert.deepEqual((await ctx.call(limited.secret, '/v1/models?type=router')).json.data, [])
})

test('the request log never pairs a failed seller\'s error with the extra seller\'s selection', async (t) => {
  const ctx = await setup(t)
  const { secret, key } = ctx.store.createKey({ label: 'team', limits: NO_LIMITS, expiresAt: null })
  // Translated for the Chat sellers: the one asked first says it failed, and the extra one answers empty.
  ctx.failed200Peers.add(second.peerId)
  const res = await ctx.call(secret, '/v1/responses', { model: 'gpt-5', input: 'Hello' })
  assert.equal(res.status, 424, res.text)
  assert.deepEqual(ctx.sent.map((entry) => entry.peerId), [second.peerId, first.peerId])
  const [row] = ctx.store.listRequests({ keyId: key.id })
  assert.equal(row!.status, 424)
  // The seller may charge for its 200, whatever its error's code.
  assert.equal(row!.costPending, true)
  assert.equal(row!.sellerPeerId, second.peerId)
  assert.equal(ctx.store.getRequest(row!.tag)!.routeSelection, null)
})

test('the request log keeps why automatic routing picked the seller that served each request', async (t) => {
  const ctx = await setup(t)
  const { secret, key } = ctx.store.createKey({ label: 'team', limits: NO_LIMITS, expiresAt: null })
  const body = { model: 'gpt-5', messages: [{ role: 'user', content: 'Hello' }] }

  // A seller cannot replace the buyer's explanation with its own.
  const forged = Buffer.from(JSON.stringify({ rank: 1, of: 1, attempt: 0, pick: 'best', ordering: 'expected-cost', record: 'model', expectedCostUsd: 0, expectedSeconds: 0, successRate: 1, observations: 999, poolSize: 1, inFlight: 0 })).toString('base64url')
  ctx.sellerHeaders['X-Antseed-Route-Selection'] = forged
  const res = await ctx.call(secret, '/v1/chat/completions', body)
  assert.equal(res.status, 200, res.text)
  assert.notEqual(res.headers.get('x-antseed-route-selection'), forged)
  const [row] = ctx.store.listRequests({ keyId: key.id })
  const picked = ctx.store.getRequest(row!.tag)!.routeSelection
  assert.equal(picked?.of, 2, 'the buyer\'s selection, not the seller\'s')
  assert.equal(picked?.rank, 1)
  assert.equal(picked?.of, 2)
  assert.equal(picked?.attempt, 0)
  assert.equal(picked?.pick, 'order')
  assert.equal(picked?.ordering, 'trust', 'without routing preferences the buyer orders by trust')
  assert.equal(picked?.record, 'none', 'nothing was known of the seller yet')

  // The seller that served first now fails: the next one serves, as a failover.
  ctx.failingPeers.add(row!.sellerPeerId!)
  const again = await ctx.call(secret, '/v1/chat/completions', body)
  assert.equal(again.status, 200, again.text)
  const [latest] = ctx.store.listRequests({ keyId: key.id })
  assert.notEqual(latest!.sellerPeerId, row!.sellerPeerId)
  const failover = ctx.store.getRequest(latest!.tag)!.routeSelection
  assert.equal(failover?.pick, 'failover')
  assert.equal(failover?.rank, 2)
  assert.equal(failover?.attempt, 1)

  // A pinned request is not ranked, so it records no selection.
  await ctx.call(secret, '/v1/chat/completions', { ...body, model: `${first.peerId}@gpt-5` })
  const [pinned] = ctx.store.listRequests({ keyId: key.id })
  assert.equal(ctx.store.getRequest(pinned!.tag)!.routeSelection, null)
})

test('two keys whose clients picked the same session id do not share a chat', async (t) => {
  const ctx = await setup(t)
  const route = await fetch(`http://127.0.0.1:${ctx.buyerPort}/_antseed/route`, { method: 'POST', body: JSON.stringify({ model: `${second.peerId}@gpt-5` }) })
  assert.equal(route.status, 200)
  const [one, two] = ['one', 'two'].map((label) => ctx.store.createKey({ label, limits: NO_LIMITS, expiresAt: null, routingPolicy: null }).secret) as [string, string]
  for (const stream of [false, true]) {
    for (const header of ['session_id', 'x-session-id']) {
      const chat = { [header]: `chat-${stream}-${header}` }
      const servedOn = async (secret: string, model: string, content: string) => {
        const res = await ctx.call(secret, '/v1/chat/completions', { model, stream, messages: [{ role: 'user', content }] }, chat)
        assert.equal(res.status, 200, res.text)
        const { peerId, headers } = ctx.sent.at(-1)!
        assert.equal(headers['session_id'], chat[header], 'the upstream session is the client\'s own')
        assert.equal(Object.keys(headers).some((name) => name.includes('gateway')), false)
        return peerId
      }
      // The first key pins its chat to a seller by naming it; `antseed` then follows that pin.
      assert.equal(await servedOn(one, `${first.peerId}@gpt-5`, 'Refactor the payment service.'), first.peerId)
      assert.equal(await servedOn(two, 'antseed', 'Write the release notes.'), second.peerId, `${header}, stream ${stream}`)
      assert.equal(await servedOn(one, 'antseed', 'Now the tests.'), first.peerId)
      // Nor does the second key's pin move the first one's chat.
      assert.equal(await servedOn(two, `${second.peerId}@gpt-5`, 'Shorter.'), second.peerId)
      assert.equal(await servedOn(one, 'antseed', 'And the docs.'), first.peerId)
    }
  }
})

test('a response id two keys got from two sellers goes on at the seller of each', async (t) => {
  const ctx = await setup(t, { native: true })
  const [one, two] = ['one', 'two'].map((label) => ctx.store.createKey({ label, limits: NO_LIMITS, expiresAt: null, routingPolicy: null }).secret) as [string, string]
  for (const chat of [{ session_id: 'same' }, {}] as Array<Record<string, string>>) {
    const send = async (secret: string, body: Record<string, unknown>, pin?: PeerInfo) => {
      const res = await ctx.call(secret, '/v1/responses', { model: pin ? `${pin.peerId}@gpt-5` : 'gpt-5', ...body }, chat)
      assert.equal(res.status, 200, res.text)
      return { id: res.json.id as string, text: res.json.output[0].content[0].text as string }
    }
    const mine = await send(one, { input: 'Refactor the payment service.' }, first)
    const theirs = await send(two, { input: 'Write the release notes.' }, second)
    assert.equal(theirs.id, mine.id)
    // The first key's last answer comes from the other seller, which stored nothing of it.
    await send(one, { input: 'A side task.', store: false }, second)
    const goOn = { input: 'Go on.', previous_response_id: mine.id, store: false }
    assert.equal((await send(one, goOn)).text, 'Test seller a goes on.', JSON.stringify(chat))
    assert.equal((await send(two, goOn)).text, 'Test seller b goes on.', JSON.stringify(chat))
  }
})

test('a key uses only a response it got itself, and nobody is asked for anything else stored', async (t) => {
  const ctx = await setup(t, { native: true })
  const [one, two] = ['one', 'two'].map((label) => ctx.store.createKey({ label, limits: NO_LIMITS, expiresAt: null, routingPolicy: null }).secret) as [string, string]
  const stored = await ctx.call(one, '/v1/responses', { model: `${first.peerId}@gpt-5`, input: 'Refactor the payment service.' })
  assert.deepEqual([stored.status, stored.json.id], [200, 'resp_1'])

  const routes: Record<string, { model: string; headers?: Record<string, string> }> = {
    automatic: { model: 'gpt-5' },
    'pinned by the model': { model: `${first.peerId}@gpt-5` },
    'pinned by a header': { model: 'gpt-5', headers: { 'x-antseed-pin-peer': first.peerId } },
    'pinned with its provider': { model: 'gpt-5', headers: { 'x-antseed-pin-peer': first.peerId, 'x-antseed-provider': 'openai' } },
    'a routing service': { model: ROUTER_MODEL },
  }
  const unknown = 'previous_response_not_found'
  const reference = { type: 'item_reference', id: 'msg_1' }
  const message = { role: 'user', content: 'Go on.' }
  // Not whole either: a generated image without its data, and what has no type but is no message.
  const idOnly = [
    { type: 'image_generation_call', id: 'ig_1' }, { type: 'image_generation_call', id: 'ig_1', status: 'completed', result: null }, { type: 'image_generation_call', id: 'ig_1', result: '' },
    { id: 'msg_1', content: '' }, { id: 'msg_1', content: [] }, { id: 'msg_1', role: '', content: 'Hi' }, { id: 'msg_1', role: 'user' },
    { type: '', id: 'msg_1' }, { type: null, id: 'msg_1' }, { type: 1, id: 'msg_1', role: 'user', content: 'Hi' },
  ]
  const unowned: Array<[secret: string, fields: Record<string, unknown>, code: string]> = [
    [two, { previous_response_id: 'resp_1' }, unknown],
    [one, { previous_response_id: 'resp_never_seen' }, unknown],
    [one, { previous_response_id: ['resp_1'] }, unknown],
    // The gateway makes no conversations, so this is no key's own, also beside a response that is.
    ...[one, two].flatMap((secret) => ['conv_1', { id: 'conv_1' }].map((conversation): [string, Record<string, unknown>, string] => [secret, { conversation }, 'unsupported_parameter'])),
    [one, { previous_response_id: 'resp_1', conversation: 'conv_1' }, 'unsupported_parameter'],
    // Nor does the buyer know whose an item is. Its type may be left out, and an input that is no list could be one.
    ...[one, two].flatMap((secret) => [[message, reference], [message, { id: 'msg_1' }], [message, 'msg_1'], reference, ...idOnly.map((item) => [message, item])]
      .map((input): [string, Record<string, unknown>, string] => [secret, { input }, 'unsupported_parameter'])),
    [one, { previous_response_id: 'resp_1', input: [reference] }, 'unsupported_parameter'],
  ]
  const asked = ctx.sent.length
  for (const [name, { model, headers }] of Object.entries(routes)) {
    for (const chat of [{}, { session_id: 'chat-1' }] as Array<Record<string, string>>) {
      for (const [secret, fields, code] of unowned) {
        const res = await ctx.call(secret, '/v1/responses', { model, input: 'Go on.', store: false, ...fields }, { ...headers, ...chat })
        const label = `${name}, ${JSON.stringify(chat)}, ${secret === one ? 'one' : 'two'} ${JSON.stringify(fields)}`
        assert.deepEqual([res.status, res.json?.error?.code, ctx.sent.length], [400, code, asked], label)
      }
      const mine = await ctx.call(one, '/v1/responses', { model, input: 'Go on.', previous_response_id: 'resp_1', store: false }, { ...headers, ...chat })
      assert.deepEqual([mine.status, mine.json?.output?.[0].content[0].text], [200, 'Test seller a goes on.'], `${name}, ${JSON.stringify(chat)}`)
      ctx.sent.length = asked
    }
  }

  // A body the buyer can't read could name anything.
  const zipped = await fetch(`http://127.0.0.1:${ctx.port}/v1/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${two}`, 'content-type': 'application/json', 'content-encoding': 'gzip', 'x-antseed-pin-peer': first.peerId },
    body: gzipSync(JSON.stringify({ model: 'gpt-5', input: 'Go on.', previous_response_id: 'resp_1' })),
  })
  assert.deepEqual([zipped.status, ((await zipped.json()) as { error: { code: string } }).error.code, ctx.sent.length], [400, 'invalid_json', asked])

  // Items sent whole, with the ids they came with, name nothing stored.
  const answer = { id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }
  const image = { type: 'image_generation_call', id: 'ig_1', status: 'completed', result: 'aW1hZ2U=' }
  for (const item of [{ type: 'message', ...answer }, answer, { ...message, id: 'msg_2' }, { type: 'function_call_output', call_id: 'call_1', output: 'ok' }, image]) {
    const before = ctx.sent.length
    const res = await ctx.call(two, '/v1/responses', { model: 'gpt-5', input: [message, item, message] })
    assert.deepEqual([res.status, ctx.sent.length], [200, before + 1], JSON.stringify(item))
  }

  // A direct call has no key to keep apart.
  for (const fields of [{ conversation: 'conv_1' }, { input: [message, reference] }, { input: [message, idOnly[0]] }]) {
    const before = ctx.sent.length
    const direct = await fetch(`http://127.0.0.1:${ctx.buyerPort}/v1/responses`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-5', input: 'Go on.', ...fields }),
    })
    assert.deepEqual([direct.status, ctx.sent.length], [200, before + 1])
  }
})

test('what a tool or a prompt has stored at a seller\'s upstream is never asked for with a key, and a client\'s own tool is', async (t) => {
  const ctx = await setup(t, { native: true })
  const keys = ['one', 'two'].map((label) => ctx.store.createKey({ label, limits: NO_LIMITS, expiresAt: null, routingPolicy: null }).secret)
  const refused: Array<[param: string, fields: Record<string, unknown>]> = [
    ['tools', { tools: [{ type: 'file_search', vector_store_ids: ['vs_1'] }] }],
    ['tools', { tools: [{ type: 'code_interpreter', container: 'cntr_1' }] }],
    ['tools', { tools: [{ type: 'code_interpreter', container: { type: 'auto', file_ids: ['file-1'] } }] }],
    ['tools', { tools: [{ type: 'image_generation', input_image_mask: { file_id: 'file-1' } }] }],
    ['prompt', { prompt: { id: 'pmpt_1' } }],
  ]
  const routes: Array<[model: string, headers: Record<string, string>]> = [['gpt-5', {}], ['gpt-5', { 'x-antseed-pin-peer': first.peerId }], [ROUTER_MODEL, {}]]
  for (const [param, fields] of refused) {
    for (const secret of keys) {
      for (const [model, headers] of routes) {
        const res = await ctx.call(secret, '/v1/responses', { model, input: 'Sum it up.', ...fields }, headers)
        assert.deepEqual([res.status, res.json?.error?.code, res.json?.error?.param, ctx.sent.length], [400, 'unsupported_parameter', param, 0], `${JSON.stringify(fields)}, ${model} ${JSON.stringify(headers)}`)
      }
    }
  }
  const tools = [{ type: 'function', name: 'read', parameters: { type: 'object', properties: { file_id: { type: 'string' } }, required: ['file_id'] } }]
  for (const secret of keys) assert.equal((await ctx.call(secret, '/v1/responses', { model: 'gpt-5', input: 'Sum it up.', tools })).status, 200)
  assert.deepEqual(ctx.sent.map(({ body }) => body?.['tools']), [tools, tools])
  // A direct call has no key to keep apart.
  const direct = await fetch(`http://127.0.0.1:${ctx.buyerPort}/v1/responses`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-5', input: 'Sum it up.', ...refused[0]![1] }),
  })
  assert.deepEqual([direct.status, ctx.sent.length], [200, 3])
})

test('a file stored at a seller\'s upstream is never asked for with a key, whether a message or a tool output names it', async (t) => {
  const ctx = await setup(t, { native: true })
  const { secret } = ctx.store.createKey({ label: 'one', limits: NO_LIMITS, expiresAt: null, routingPolicy: null })
  const say = (...content: unknown[]) => [{ role: 'user', content: [{ type: 'input_text', text: 'Sum it up.' }, ...content] }]
  const toolSays = (type: string, output: unknown) => [{ role: 'user', content: 'Sum it up.' }, { type, call_id: 'call_1', output }]
  const inputs: Record<string, unknown[]> = {
    'a file': say({ type: 'input_file', file_id: 'file-1' }),
    'an image': say({ type: 'input_image', file_id: 'file-1', detail: 'auto' }),
    'a file of a tool output': toolSays('function_call_output', [{ type: 'input_file', file_id: 'file-1' }]),
    'an image of a tool output': toolSays('custom_tool_call_output', [{ type: 'input_text', text: 'ok' }, { type: 'input_image', file_id: 'file-1' }]),
    'a screenshot': toolSays('computer_call_output', { type: 'computer_screenshot', file_id: 'file-1' }),
    'a container of an earlier call': [{ role: 'user', content: 'Sum it up.' }, { type: 'code_interpreter_call', id: 'ci_1', status: 'completed', code: 'print(1)', outputs: null, container_id: 'cntr_1' }],
  }
  const routes: Array<[model: string, headers: Record<string, string>]> = [['gpt-5', {}], ['gpt-5', { 'x-antseed-pin-peer': first.peerId }], [ROUTER_MODEL, {}]]
  for (const [name, input] of Object.entries(inputs)) {
    for (const [model, headers] of routes) {
      const res = await ctx.call(secret, '/v1/responses', { model, input }, headers)
      const { code, param } = res.json?.error ?? {}
      assert.deepEqual([res.status, code, param, ctx.sent.length], [400, 'unsupported_parameter', 'input', 0], `${name}, ${model} ${JSON.stringify(headers)}`)
    }
  }
  // One sent whole goes out as it came.
  const whole = say({ type: 'input_file', filename: 'a.txt', file_data: 'data:text/plain;base64,SGk=' }, { type: 'input_image', image_url: 'data:image/png;base64,AA==' })
  assert.equal((await ctx.call(secret, '/v1/responses', { model: 'gpt-5', input: whole })).status, 200)
  assert.deepEqual(ctx.sent.map((sent) => sent.body?.['input']), [whole])
  // A direct call has no key to keep apart.
  const direct = await fetch(`http://127.0.0.1:${ctx.buyerPort}/v1/responses`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-5', input: inputs['a file'] }),
  })
  assert.deepEqual([direct.status, ctx.sent.length], [200, 2])
})

test('a history with a file search, its citation and a tool\'s schema is sent whole as it came', async (t) => {
  const ctx = await setup(t, { native: true })
  const { secret } = ctx.store.createKey({ label: 'one', limits: NO_LIMITS, expiresAt: null, routingPolicy: null })
  const search = { type: 'file_search_call', id: 'fs_1', status: 'completed', queries: ['title'], results: [{ file_id: 'file-1', filename: 'a.txt', score: 1, text: 'Title' }] }
  const answer = (annotation: Record<string, unknown>) => ({ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'It is Title.', annotations: [annotation] }] })
  const citation = { type: 'file_citation', file_id: 'file-1', filename: 'a.txt', index: 3 }
  const tools = { type: 'tool_search_output', call_id: 'call_1', status: 'completed', tools: [{ type: 'function', name: 'read', parameters: { type: 'object', properties: { file_id: true } } }] }
  const input = [{ role: 'user', content: 'What is the title?' }, search, answer(citation), tools, { role: 'user', content: 'And the author?' }]
  const sent = await ctx.call(secret, '/v1/responses', { model: 'gpt-5', input })
  assert.deepEqual([sent.status, ctx.sent.map(({ body }) => body?.['input'])], [200, [input]], sent.text)

  // A file inside the citation is one to read.
  const hidden = await ctx.call(secret, '/v1/responses', { model: 'gpt-5', input: [answer({ ...citation, extra: { type: 'input_file', file_id: 'file-1' } }), input[0]] })
  assert.deepEqual([hidden.status, hidden.json?.error?.code, ctx.sent.length], [400, 'unsupported_parameter', 1])
})

test('after an upgrade a key\'s response from before is refused, and the whole conversation starts a chain that goes on', async (t) => {
  // This buyer has no record of `resp_before`, as one that kept none before the upgrade. Its seller would still continue it.
  const ctx = await setup(t, { native: true })
  const { secret } = ctx.store.createKey({ label: 'one', limits: NO_LIMITS, expiresAt: null, routingPolicy: null })
  for (const chat of [{}, { session_id: 'chat-1' }] as Array<Record<string, string>>) {
    const name = JSON.stringify(chat)
    const send = (body: Record<string, unknown>) => ctx.call(secret, '/v1/responses', { model: 'gpt-5', ...body }, chat)
    const asked = ctx.sent.length
    const refused = await send({ input: 'Go on.', previous_response_id: 'resp_before' })
    const { type, code, param } = refused.json.error
    assert.deepEqual([refused.status, type, code, param, ctx.sent.length], [400, 'invalid_request_error', 'previous_response_not_found', 'previous_response_id', asked], name)

    const input = [{ role: 'user', content: 'Refactor the payment service.' }, { role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }, { role: 'user', content: 'Go on.' }]
    const recovered = await send({ input })
    assert.deepEqual([recovered.status, ctx.sent.length, ctx.sent.at(-1)!.body?.['input'], ctx.sent.at(-1)!.body?.['previous_response_id']], [200, asked + 1, input, undefined], name)
    const holder = ctx.sent.at(-1)!.peerId

    const next = await send({ input: 'And the docs.', previous_response_id: recovered.json.id })
    assert.deepEqual([next.status, ctx.sent.length, ctx.sent.at(-1)!.peerId, ctx.sent.at(-1)!.body?.['previous_response_id']], [200, asked + 2, holder, recovered.json.id], name)
  }
})

test('a buyer that can\'t check which key a chat came with gets none, and direct calls to it go on', async (t) => {
  for (const setting of [{ gatewaySecret: 'f'.repeat(64) }, { buyerSecret: false }]) {
    const ctx = await setup(t, setting)
    const { secret } = ctx.store.createKey({ label: 'one', limits: NO_LIMITS, expiresAt: null, routingPolicy: null })
    const body = { model: 'gpt-5', messages: [{ role: 'user', content: 'Hi' }] }
    // Also a plain call: such a buyer may be one that makes a chat of it.
    for (const headers of [{ session_id: 'chat-1' }, { 'x-session-id': 'chat-1' }, {}] as Array<Record<string, string>>) {
      const refused = await ctx.call(secret, '/v1/chat/completions', body, headers)
      assert.deepEqual([refused.status, refused.json?.error?.code], [503, 'chat_isolation_unavailable'], refused.text)
    }
    assert.equal(ctx.sent.length, 0)
    const direct = await fetch(`http://127.0.0.1:${ctx.buyerPort}/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json', session_id: 'chat-1' }, body: JSON.stringify(body),
    })
    assert.equal(direct.status, 200)
    assert.equal(ctx.sent.length, 1)
  }
})

test('a routing service ranks only the seller a request pins, also to tell two responses with one id apart', async (t) => {
  const ctx = await setup(t, { native: true })
  const { secret } = ctx.store.createKey({ label: 'one', limits: NO_LIMITS, expiresAt: null, routingPolicy: null })
  const pin = (peer: PeerInfo) => ({ 'x-antseed-pin-peer': peer.peerId })
  /** The sellers ranked, and the one that answered or the code of the refusal. */
  const send = async (body: Record<string, unknown>, headers: Record<string, string> = {}, path = '/v1/responses') => {
    const ranked = ctx.rankedCandidates.length
    const sent = ctx.sent.length
    const res = await ctx.call(secret, path, { model: ROUTER_MODEL, ...body }, headers)
    return [ctx.rankedCandidates.slice(ranked).flat(), res.status === 200 ? ctx.sent.at(-1)!.peerId : ctx.sent.length === sent && res.json.error.code]
  }
  // A plain request: the ranking alone would pick the other one.
  assert.deepEqual(await send({ messages: [{ role: 'user', content: 'Hello' }] }, pin(first), '/v1/chat/completions'), [[first.peerId], first.peerId])

  const job = (id: string) => ({ session_id: id })
  await send({ model: `${first.peerId}@gpt-5`, input: 'Task one.' }, job('synthetic-job-1'))
  const goOn = { input: 'Go on.', previous_response_id: 'resp_1', store: false }
  // Only one seller has it, and the request pins another: no ranking is bought.
  assert.deepEqual(await send(goOn, pin(second)), [[], 'previous_response_not_found'])

  await send({ model: `${second.peerId}@gpt-5`, input: 'Task two.' }, job('job-2'))
  assert.deepEqual(await send(goOn, job('synthetic-job-1')), [[first.peerId], first.peerId])
  assert.deepEqual(await send(goOn, { ...job('synthetic-job-1'), ...pin(second) }), [[second.peerId], second.peerId])
  assert.deepEqual(await send(goOn, pin(first)), [[first.peerId], first.peerId])
  assert.deepEqual(await send(goOn), [[], 'previous_response_not_found'])
})
