import { DEFAULT_MODEL_ROUTING_PREFERENCES } from '@antseed/node/model-routing'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { ANTSEED_REQUIRE_TEE_HEADER, type PeerInfo, type RequestStreamCallbacks, type SerializedHttpRequest, type ServiceApiProtocol, type UnitBillingComponentV1 } from '@antseed/node'
import { BuyerPaymentManager, ChannelStore } from '@antseed/node/payments'
import { encodeFreeTierCapabilities } from '@antseed/node/free-tier-program'
import localPlugin from '@antseed/router-local'
import Database from 'better-sqlite3'
import { Wallet } from 'ethers'
import { BuyerProxy, type BuyerBalanceReader, type BuyerProxyConfig } from './buyer-proxy.js'
import { BUYER_IDENTITY_HEADER } from './request-utils.js'
import { REQUIRED_PARAMETERS_HEADER, resolvePeerRoutePlan } from './routing.js'
import { SPEND_ATTRIBUTION_HEADER } from './spend-attribution.js'
import { STORED_RESPONSES_DB_FILE, StoredResponses } from './stored-responses.js'
import { decodeServedSelection, ROUTE_SELECTION_HEADER, type RouteSelection } from './route-selection.js'
import { encodeKeyScope, GATEWAY_KEY_SCOPE_HEADER } from '../routing-policy/key-scope.js'
import {
  EXCLUDE_VIDEO_MODELS_HEADER,
  FREE_ONLY_PRICE_CAPS,
  GATEWAY_CONTROL_HEADER,
  GATEWAY_CONTROL_SECRET_FILE,
  ROUTING_POLICY_HEADER,
  encodePolicyHeader,
  type RoutingPolicy,
} from '../routing-policy/policy.js'

const SECRET = 'f'.repeat(64)

function makePeer(seed: string, opts: { input: number; output: number; trust: number; cached?: number; capabilities?: string[] }): PeerInfo {
  return {
    peerId: seed.repeat(40) as PeerInfo['peerId'],
    lastSeen: Date.now(),
    providers: ['openai'],
    onChainReputationScore: opts.trust,
    displayName: `Test seller ${seed}`,
    ...(opts.capabilities ? { capabilities: opts.capabilities } : {}),
    providerPricing: { openai: { defaults: {
      inputUsdPerMillion: opts.input, outputUsdPerMillion: opts.output,
      ...(opts.cached !== undefined ? { cachedInputUsdPerMillion: opts.cached } : {}),
    } } },
    providerServiceApiProtocols: { openai: { services: { 'gpt-5': ['openai-chat-completions'] } } },
  }
}

type SendRequest = (peer: PeerInfo, request: SerializedHttpRequest, options?: { buyerIdentity?: string; channelBinding?: string; onPaymentWait?: () => void }) =>
  Promise<{ requestId: string; statusCode: number; headers: Record<string, string | undefined>; body: Uint8Array }>

/** The buyer's node as the proxy sees it. Tests replace its methods to change what sellers answer. */
interface SellerStub {
  getChannelBinding(): string | null
  router: object
  buyerIdentities(): Array<{ name: string; address: string }>
  sendRequest: SendRequest
  sendRequestStream?: (peer: PeerInfo, request: SerializedHttpRequest, callbacks: RequestStreamCallbacks, options?: Parameters<SendRequest>[2]) => ReturnType<SendRequest>
  findPeer?: (peerId: string) => Promise<PeerInfo | null>
}

interface Harness {
  proxy: BuyerProxy
  node: SellerStub
  url: string
  dispatched: Array<{ peerId: string; headers: Record<string, string>; body?: Uint8Array; buyerIdentity?: string; channelBinding?: string }>
  /** The session hash the buyer's node reports for its connection to any seller. */
  binding: { current: string | null }
}

async function startHarness(t: TestContext, peers: PeerInfo[], extra: Partial<BuyerProxyConfig> = {}, withSecret = true): Promise<Harness> {
  const dataDir = await mkdtemp(join(tmpdir(), 'antseed-gateway-policy-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  if (withSecret) {
    await mkdir(join(dataDir, 'gateway'), { recursive: true })
    await writeFile(join(dataDir, GATEWAY_CONTROL_SECRET_FILE), `${SECRET}\n`, { mode: 0o600 })
  }
  const dispatched: Harness['dispatched'] = []
  const binding: Harness['binding'] = { current: 'c'.repeat(64) }
  const node: SellerStub = {
    getChannelBinding: () => binding.current,
    router: { allowsPeerForPolicy: () => true, onResult: () => {} },
    buyerIdentities: () => [{ name: 'default', address: '0x' + '1'.repeat(40) }],
    sendRequest: async (peer, request, options) => {
      dispatched.push({ peerId: peer.peerId, headers: request.headers, body: request.body, buyerIdentity: options?.buyerIdentity, ...(options?.channelBinding ? { channelBinding: options.channelBinding } : {}) })
      return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{}') }
    },
  }
  const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 }, port: 0, dataDir, node: node as any, ...extra })
  ;(proxy as any)._getPeers = async () => peers
  ;(proxy as any)._cachedPeers = peers
  ;(proxy as any)._cacheLastUpdatedAtMs = Date.now()
  ;(proxy as any)._mergeStateFile = async () => {}
  const server = (proxy as any)._server
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const { port } = server.address() as AddressInfo
  return { proxy, node, url: `http://127.0.0.1:${port}`, dispatched, binding }
}

function chat(h: Harness, headers: Record<string, string> = {}, model = 'gpt-5'): Promise<Response> {
  return fetch(`${h.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ model, messages: [] }),
  })
}

function withPolicy(policy: RoutingPolicy): Record<string, string> {
  return { [GATEWAY_CONTROL_HEADER]: SECRET, [ROUTING_POLICY_HEADER]: encodePolicyHeader(policy) }
}

const cheap = makePeer('a', { input: 1, output: 1, trust: 70 })
const pricey = makePeer('b', { input: 9, output: 9, trust: 95 })

test('an authenticated policy filters automatic routing and both headers are stripped', async (t) => {
  const h = await startHarness(t, [cheap, pricey])
  const res = await chat(h, withPolicy({ blockedPeerIds: [pricey.peerId] }))
  assert.equal(res.status, 200)
  assert.equal(h.dispatched[0]?.peerId, cheap.peerId)
  assert.equal(h.dispatched[0]?.headers[GATEWAY_CONTROL_HEADER], undefined)
  assert.equal(h.dispatched[0]?.headers[ROUTING_POLICY_HEADER], undefined)
})

test('/v1/models under a gateway policy lists only the models and sellers the policy allows', async (t) => {
  const h = await startHarness(t, [cheap, pricey])
  const list = async (headers: Record<string, string> = {}) => {
    const res = await fetch(`${h.url}/v1/models`, { headers })
    assert.equal(res.status, 200)
    const body = await res.json() as { data: Array<{ id: string; peers: Array<{ peerId: string }> }> }
    return body.data.map((model) => [model.id, model.peers.map((peer) => peer.peerId).sort()])
  }
  assert.deepEqual(await list(), [['gpt-5', [cheap.peerId, pricey.peerId]]])
  assert.deepEqual(await list(withPolicy({ blockedPeerIds: [pricey.peerId] })), [['gpt-5', [cheap.peerId]]])
  assert.deepEqual(await list(withPolicy({ maxInputUsdPerMillion: 5 })), [['gpt-5', [cheap.peerId]]])
  assert.deepEqual(await list(withPolicy({ allowedModels: ['other-model'] })), [])
  assert.deepEqual(await list(withPolicy({ modelRoutes: { 'gpt-5': { peerIds: [pricey.peerId], strict: true } } })), [['gpt-5', [pricey.peerId]]])
  const forged = await fetch(`${h.url}/v1/models`, { headers: { [GATEWAY_CONTROL_HEADER]: 'nope', [ROUTING_POLICY_HEADER]: encodePolicyHeader({ allowedModels: [] }) } })
  assert.equal(forged.status, 401)
})

test('sort modes change which seller is tried first', async (t) => {
  const h = await startHarness(t, [cheap, pricey])
  await chat(h, withPolicy({ sort: 'trust' }))
  await chat(h, withPolicy({ sort: 'price' }))
  assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [pricey.peerId, cheap.peerId])
})

test('a policy sent without any control header is stripped and ignored', async (t) => {
  const h = await startHarness(t, [cheap, pricey])
  const res = await chat(h, { [ROUTING_POLICY_HEADER]: encodePolicyHeader({ allowedPeerIds: [] }) })
  assert.equal(res.status, 200)
  assert.equal(h.dispatched.length, 1)
  assert.equal(h.dispatched[0]?.headers[ROUTING_POLICY_HEADER], undefined)
  assert.equal(h.dispatched[0]?.headers[GATEWAY_CONTROL_HEADER], undefined)
})

test('a wrong control secret fails closed with 401 gateway_auth_invalid, with or without a policy', async (t) => {
  const h = await startHarness(t, [cheap, pricey])
  const withBadPolicy = await chat(h, {
    [GATEWAY_CONTROL_HEADER]: 'wrong',
    [ROUTING_POLICY_HEADER]: encodePolicyHeader({ allowedPeerIds: [] }),
  })
  assert.equal(withBadPolicy.status, 401)
  assert.equal(((await withBadPolicy.json()) as any).error.code, 'gateway_auth_invalid')
  const authOnly = await chat(h, { [GATEWAY_CONTROL_HEADER]: 'wrong' })
  assert.equal(authOnly.status, 401)
  assert.equal(h.dispatched.length, 0)
})

test('a mismatch re-reads a rotated secret immediately instead of waiting out the throttle', async (t) => {
  const h = await startHarness(t, [cheap, pricey])
  assert.equal((await chat(h, withPolicy({}))).status, 200)
  const rotated = 'e'.repeat(64)
  const dataDir = (h.proxy as any)._stateDir as string
  await writeFile(join(dataDir, GATEWAY_CONTROL_SECRET_FILE), `${rotated}\n`)
  // The cached secret was just read, so only the forced re-read can see the new one.
  ;(h.proxy as any)._controlSecretCheckedAt = Date.now()
  ;(h.proxy as any)._controlSecretForcedAt = 0
  const res = await chat(h, { [GATEWAY_CONTROL_HEADER]: rotated, [ROUTING_POLICY_HEADER]: encodePolicyHeader({}) })
  assert.equal(res.status, 200)
  // The old secret is now wrong; forced re-reads are rate limited, so this
  // one is rejected from the cache without touching the file.
  const stale = await chat(h, withPolicy({}))
  assert.equal(stale.status, 401)
})

test('the secret file is picked up when the gateway creates it after the buyer starts', async (t) => {
  const h = await startHarness(t, [cheap, pricey], {}, false)
  const before = await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, { headers: { [GATEWAY_CONTROL_HEADER]: SECRET } })
  assert.equal(before.status, 401)
  const dataDir = (h.proxy as any)._stateDir as string
  await mkdir(join(dataDir, 'gateway'), { recursive: true })
  await writeFile(join(dataDir, GATEWAY_CONTROL_SECRET_FILE), SECRET)
  ;(h.proxy as any)._controlSecretCheckedAt = 0
  const after = await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, { headers: { [GATEWAY_CONTROL_HEADER]: SECRET } })
  assert.equal(after.status, 200)
})

test('a malformed authenticated policy is rejected, never routed unrestricted', async (t) => {
  const h = await startHarness(t, [cheap, pricey])
  const res = await chat(h, { [GATEWAY_CONTROL_HEADER]: SECRET, [ROUTING_POLICY_HEADER]: 'bm90IGpzb24' })
  assert.equal(res.status, 400)
  assert.equal(((await res.json()) as any).error.code, 'invalid_routing_policy')
  assert.equal(h.dispatched.length, 0)
})

test('a disallowed model is refused with model_not_allowed', async (t) => {
  const h = await startHarness(t, [cheap, pricey])
  const res = await chat(h, withPolicy({ allowedModels: ['other-model'] }))
  assert.equal(res.status, 403)
  assert.equal(((await res.json()) as any).error.code, 'model_not_allowed')
})

test('hard pins the policy excludes get 403 peer_not_allowed; soft preferences are ignored', async (t) => {
  const h = await startHarness(t, [cheap, pricey])
  const policy = withPolicy({ blockedPeerIds: [pricey.peerId] })

  const headerPin = await chat(h, { ...policy, 'x-antseed-pin-peer': pricey.peerId })
  assert.equal(headerPin.status, 403)
  assert.equal(((await headerPin.json()) as any).error.code, 'peer_not_allowed')

  const modelPin = await chat(h, policy, `${pricey.peerId}@gpt-5`)
  assert.equal(modelPin.status, 403)

  const capped = await chat(h, { ...withPolicy({ maxInputUsdPerMillion: 2 }), 'x-antseed-pin-peer': pricey.peerId })
  assert.equal(capped.status, 403)
  assert.match(((await capped.json()) as any).error.message, /input price \$9 over cap \$2/)

  const strict = await chat(h, { ...withPolicy({ modelRoutes: { 'gpt-5': { peerIds: [cheap.peerId], strict: true } } }), 'x-antseed-pin-peer': pricey.peerId })
  assert.equal(strict.status, 403)

  const allowedPin = await chat(h, { ...policy, 'x-antseed-pin-peer': cheap.peerId })
  assert.equal(allowedPin.status, 200)

  const preferred = await chat(h, { ...policy, 'x-antseed-prefer-peer': pricey.peerId })
  assert.equal(preferred.status, 200)
  assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [cheap.peerId, cheap.peerId])
})

test('the session pin cannot escape the policy either', async (t) => {
  const h = await startHarness(t, [cheap, pricey], { pinnedPeerId: pricey.peerId })
  const res = await chat(h, withPolicy({ allowedPeerIds: [cheap.peerId] }))
  assert.equal(res.status, 403)
  assert.equal(h.dispatched.length, 0)
})

test('strict and non-strict model routes on the automatic path', async (t) => {
  const third = makePeer('c', { input: 0.5, output: 0.5, trust: 99 })
  const h = await startHarness(t, [cheap, pricey, third])
  h.node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    h.dispatched.push({ peerId: peer.peerId, headers: request.headers })
    const status = peer.peerId === pricey.peerId ? 503 : 200
    return { requestId: request.requestId, statusCode: status, headers: { 'content-type': 'application/json' }, body: Buffer.from('{}') }
  }
  // Non-strict: chain first (pricey fails), then the chain's next seller.
  await chat(h, withPolicy({ modelRoutes: { 'gpt-5': { peerIds: [pricey.peerId, cheap.peerId] } } }))
  assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [pricey.peerId, cheap.peerId])
  h.dispatched.length = 0
  // Strict: only the chain may serve; its failure is returned rather than falling through.
  const res = await chat(h, withPolicy({ modelRoutes: { 'gpt-5': { peerIds: [pricey.peerId], strict: true } } }))
  assert.equal(res.status, 503)
  assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [pricey.peerId])
})

test('route-preview shares routing logic and explains ineligible sellers', async (t) => {
  const tee = makePeer('c', { input: 0.5, output: 0.5, trust: 40, cached: 0.05 })
  const h = await startHarness(t, [cheap, pricey, tee])
  ;(h.proxy as any)._peerHealth.set(cheap.peerId, { failureStreak: 3, cooldownUntil: Date.now() + 60_000, lastFailureAt: Date.now(), lastReason: 'seller-5xx', windowStartedAt: 0, episodeStartedAt: 0, lastSuccessAt: 0 })

  const unauth = await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`)
  assert.equal(unauth.status, 401)

  const res = await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, {
    headers: withPolicy({ minTrustScore: 60, maxInputUsdPerMillion: 5, requireVerified: false }),
  })
  assert.equal(res.status, 200)
  const body = await res.json() as { model: string; candidates: Array<Record<string, unknown>> }
  assert.equal(body.model, 'gpt-5')
  const byId = new Map(body.candidates.map((candidate) => [candidate['peerId'], candidate]))
  assert.deepEqual(Object.keys(body.candidates[0]!).sort(), [
    'cachedInputUsdPerMillion', 'displayName', 'eligible', 'health', 'inputUsdPerMillion', 'outputUsdPerMillion', 'peerId', 'rank', 'reasons', 'selection', 'trustScore',
  ])
  // Each seller's cache-read price, so a seller charging only for those isn't shown as free.
  assert.equal(byId.get(tee.peerId)?.['cachedInputUsdPerMillion'], 0.05)
  assert.equal(byId.get(cheap.peerId)?.['cachedInputUsdPerMillion'], null)
  // Only eligible sellers carry the numbers routing ranked them by.
  assert.equal(byId.get(pricey.peerId)?.['selection'], null)
  assert.equal((byId.get(cheap.peerId)?.['selection'] as { coolingDown?: boolean } | null)?.coolingDown, true)
  assert.equal(byId.get(pricey.peerId)?.['eligible'], false)
  assert.deepEqual(byId.get(pricey.peerId)?.['reasons'], ['input price $9 over cap $5'])
  assert.deepEqual(byId.get(tee.peerId)?.['reasons'], ['trust 40 below 60'])
  // The only ready seller is cooling down, so routing falls back to it.
  assert.equal(byId.get(cheap.peerId)?.['eligible'], true)
  assert.equal(byId.get(cheap.peerId)?.['rank'], 1)

  const verified = await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, { headers: withPolicy({ requireVerified: true }) })
  const verifiedBody = await verified.json() as { candidates: Array<{ eligible: boolean; reasons: string[] }> }
  assert.ok(verifiedBody.candidates.every((candidate) => !candidate.eligible && candidate.reasons.some((reason) => reason.startsWith('not verified'))))

  const bad = await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, { headers: { [GATEWAY_CONTROL_HEADER]: SECRET, [ROUTING_POLICY_HEADER]: '!!' } })
  assert.equal(bad.status, 400)
})

test('route-preview carries each seller\'s last announced self health check, failing ones included', async (t) => {
  const healthy = makePeer('e', { input: 1, output: 1, trust: 80 })
  healthy.providerServiceHealth = { openai: { services: { 'gpt-5': { status: 'healthy', checkedAt: 1_793_328_100_000, source: 'traffic' } } } }
  const failing = makePeer('f', { input: 1, output: 1, trust: 80 })
  const failingHealth = { status: 'failing' as const, checkedAt: 1_793_328_180_000, source: 'probe' as const, failingSince: 1_793_327_880_000, consecutiveFailures: 3, reason: 'timeout' as const }
  failing.providerServiceHealth = { openai: { services: { 'gpt-5': failingHealth } } }
  const silent = makePeer('g', { input: 1, output: 1, trust: 80 })
  const h = await startHarness(t, [healthy, failing, silent])

  const res = await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, { headers: withPolicy({}) })
  const body = await res.json() as { candidates: Array<{ peerId: string; eligible: boolean; reasons: string[]; health: unknown }> }
  const byId = new Map(body.candidates.map((candidate) => [candidate.peerId, candidate]))
  assert.deepEqual(byId.get(healthy.peerId)?.health, { status: 'healthy', checkedAt: 1_793_328_100_000, source: 'traffic' })
  assert.equal(byId.get(failing.peerId)?.eligible, false)
  assert.deepEqual(byId.get(failing.peerId)?.reasons, ['self health check failing (timeout)'])
  assert.deepEqual(byId.get(failing.peerId)?.health, failingHealth)
  assert.equal(byId.get(silent.peerId)?.health, null)
})

test('route-preview starts a seller the buyer has not used from its reported performance', async (t) => {
  const struggling = makePeer('h', { input: 1, output: 1, trust: 80 })
  struggling.providerServicePerformance = { openai: { services: { 'gpt-5': { requests: 200, successRate: 0.4, firstTokenMsP50: 900, tokensPerSecondP50: 40 } } } }
  const steady = makePeer('i', { input: 1, output: 1, trust: 80 })
  steady.providerServicePerformance = { openai: { services: { 'gpt-5': { requests: 200, successRate: 0.99, firstTokenMsP50: 400 } } } }
  const h = await startHarness(t, [struggling, steady])

  const res = await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, { headers: withPolicy({}) })
  const body = await res.json() as { candidates: Array<{ peerId: string; rank: number; reasons: string[]; selection: { successRate: number; record: string; reported: unknown } }> }
  const byId = new Map(body.candidates.map((candidate) => [candidate.peerId, candidate]))
  assert.deepEqual(body.candidates.map((candidate) => candidate.peerId), [steady.peerId, struggling.peerId])
  const first = byId.get(steady.peerId)!
  assert.equal(first.selection.record, 'none')
  assert.ok(Math.abs(first.selection.successRate - 0.95) < 1e-9, 'a reported rate is capped')
  assert.deepEqual(first.selection.reported, { requests: 200, successRate: 0.99, firstTokenMsP50: 400, tokensPerSecondP50: null })
  assert.ok(byId.get(struggling.peerId)!.reasons.includes('success ~40% (seller reports 200 requests in the last hour)'))
})

test('route-preview explains each eligible seller with the numbers routing ranked it by', async (t) => {
  const twin = makePeer('d', { input: 1, output: 1, trust: 99 })
  const h = await startHarness(t, [cheap, twin], {}, true)
  const proxy = h.proxy as any
  for (let i = 0; i < 6; i += 1) proxy._recordSellerSuccess(cheap.peerId, 'gpt-5', { firstTokenMs: 400, streamMs: 2000, outputTokens: 200, streamed: true })
  for (let i = 0; i < 4; i += 1) proxy._recordSellerFailure(twin.peerId, 'other-model', 'seller-5xx')

  const res = await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, { headers: withPolicy({}) })
  const body = await res.json() as { candidates: Array<{ peerId: string; rank: number | null; selection: RouteSelection | null }> }
  const byId = new Map(body.candidates.map((candidate) => [candidate.peerId, candidate]))
  const best = byId.get(cheap.peerId)!.selection!
  assert.equal(byId.get(cheap.peerId)!.rank, 1)
  assert.equal(best.record, 'model')
  assert.ok(best.observations > 5.9 && best.observations <= 6)
  assert.ok(best.successRate > 0.8)
  assert.equal(best.firstTokenMs, 400)
  assert.equal(best.tokensPerSecond, 100)
  assert.equal(best.failing, false)
  assert.equal(best.stale, false)
  // Failures on its other models count against the twin at half weight.
  const borrowed = byId.get(twin.peerId)!.selection!
  assert.equal(borrowed.record, 'other-models')
  assert.ok(borrowed.successRate < best.successRate)
  assert.equal(borrowed.lastFailureReason, 'seller-5xx')
  assert.ok(borrowed.expectedCostUsd > best.expectedCostUsd)
  // Without routing preferences the buyer orders by trust and spreads nothing.
  assert.equal(best.ordering, 'trust')
  assert.equal(best.poolSize, 0)
  assert.equal(best.sharesTraffic, false)
  const sorted = await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, { headers: withPolicy({ sort: 'price' }) })
  const sortedBody = await sorted.json() as { candidates: Array<{ selection: RouteSelection | null }> }
  assert.ok(sortedBody.candidates.every((candidate) => candidate.selection?.ordering === 'price'))
})

test('route-preview shows the sellers that share a model\'s traffic and their share', async (t) => {
  const twin = makePeer('d', { input: 1, output: 1, trust: 99 })
  const h = await startHarness(t, [cheap, twin], { adaptiveRouting: { explorationRate: 0 }, routingPreferences: { ...prefs60, minTrustScore: 0 } })
  const res = await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, { headers: withPolicy({}) })
  const body = await res.json() as { candidates: Array<{ selection: RouteSelection | null }> }
  const shares = body.candidates.map((candidate) => candidate.selection!)
  assert.ok(shares.every((selection) => selection.ordering === 'expected-cost' && selection.sharesTraffic && selection.poolSize === 2))
  assert.ok(Math.abs(shares.reduce((sum, selection) => sum + selection.trafficShare!, 0) - 1) < 1e-9)
})

test('a served request names its seller\'s rank and how it was picked, and a failover says so', async (t) => {
  const third = makePeer('c', { input: 0.5, output: 0.5, trust: 99 })
  const h = await startHarness(t, [cheap, pricey, third])
  const ok = await chat(h, withPolicy({}))
  const served = decodeServedSelection(ok.headers.get(ROUTE_SELECTION_HEADER) ?? undefined)
  assert.equal(served?.rank, 1)
  assert.equal(served?.attempt, 0)
  assert.equal(served?.pick, 'order')
  assert.equal(served?.ordering, 'trust')
  assert.equal(served?.of, 3)

  h.node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    const status = peer.peerId === pricey.peerId ? 503 : 200
    return { requestId: request.requestId, statusCode: status, headers: { 'content-type': 'application/json' }, body: Buffer.from('{}') }
  }
  const failover = await chat(h, withPolicy({ modelRoutes: { 'gpt-5': { peerIds: [pricey.peerId, cheap.peerId] } } }))
  const next = decodeServedSelection(failover.headers.get(ROUTE_SELECTION_HEADER) ?? undefined)
  assert.equal(next?.rank, 2)
  assert.equal(next?.attempt, 1)
  assert.equal(next?.pick, 'failover')
  assert.equal(next?.routeChainPosition, 2)
})

test('a malformed or oversized route-selection header decodes to null', () => {
  assert.equal(decodeServedSelection(undefined), null)
  assert.equal(decodeServedSelection('!!'), null)
  assert.equal(decodeServedSelection(Buffer.from(JSON.stringify({ rank: 1 })).toString('base64url')), null)
  assert.equal(decodeServedSelection('a'.repeat(4096)), null)
})

/**
 * Stub the buyer's TEE check: only the peers in `attested` pass the seller-node attestation, bound
 * to the connection hash current when checked. A cached verdict keeps its old hash unless forced.
 */
function stubTeeAttestation(h: Harness, attested: string[]): string[] {
  const checked: string[] = []
  const cached = new Map<string, string | null>()
  ;(h.proxy as any)._teeVerification.verify = async (peer: PeerInfo, policy: { require: boolean }, _run: unknown, force = false) => {
    checked.push(peer.peerId)
    const pass = attested.includes(peer.peerId)
    if (force || !cached.has(peer.peerId)) cached.set(peer.peerId, h.binding.current)
    const channelBinding = cached.get(peer.peerId)
    return {
      ok: !policy.require || pass, verified: pass, sdk: 'antseed-verifier', sellerNodeVerified: pass,
      ...(pass && channelBinding ? { channelBinding } : {}), ...(pass ? {} : { reason: 'not an approved TEE seller build' }),
    }
  }
  return checked
}

test('requireTee only admits sellers advertising the TEE verifier, on automatic, pinned and preview paths', async (t) => {
  const tee = makePeer('c', { input: 5, output: 5, trust: 50, capabilities: ['verifier.antseed-verifier'] })
  const h = await startHarness(t, [cheap, pricey, tee], { verifier: { require: false } })
  const checked = stubTeeAttestation(h, [tee.peerId])
  const policy = withPolicy({ requireTee: true })

  assert.equal((await chat(h, policy)).status, 200)
  assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [tee.peerId])

  const pinned = await chat(h, { ...policy, 'x-antseed-pin-peer': cheap.peerId })
  assert.equal(pinned.status, 403)
  assert.match(((await pinned.json()) as any).error.message, /no TEE/)

  const preview = await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, { headers: policy })
  const body = await preview.json() as { candidates: Array<{ peerId: string; eligible: boolean; reasons: string[] }> }
  const byId = new Map(body.candidates.map((candidate) => [candidate.peerId, candidate]))
  assert.equal(byId.get(tee.peerId)?.eligible, true)
  assert.deepEqual(byId.get(cheap.peerId)?.reasons, ['no TEE'])
  assert.deepEqual(checked, [tee.peerId])
  // The request goes out only on the connection the attestation was bound to.
  assert.equal(h.dispatched[0]?.channelBinding, 'c'.repeat(64))
})

test('requireTee checks a seller again after a reconnect instead of reusing the verdict for the old connection', async (t) => {
  const tee = makePeer('c', { input: 5, output: 5, trust: 50, capabilities: ['verifier.antseed-verifier'] })
  const h = await startHarness(t, [tee], { verifier: { require: false } })
  const checked = stubTeeAttestation(h, [tee.peerId])
  const policy = withPolicy({ requireTee: true })

  assert.equal((await chat(h, policy)).status, 200)
  h.binding.current = 'd'.repeat(64)
  assert.equal((await chat(h, policy)).status, 200)

  assert.deepEqual(checked, [tee.peerId, tee.peerId, tee.peerId])
  assert.deepEqual(h.dispatched.map((entry) => entry.channelBinding), ['c'.repeat(64), 'd'.repeat(64)])
})

test('requireTee refuses a seller that advertises TEE but whose attestation does not pass', async (t) => {
  const tee = makePeer('c', { input: 5, output: 5, trust: 50, capabilities: ['verifier.antseed-verifier'] })
  const h = await startHarness(t, [cheap, tee], { verifier: { require: false } })
  stubTeeAttestation(h, [])
  const policy = withPolicy({ requireTee: true })

  const automatic = await chat(h, policy)
  assert.notEqual(automatic.status, 200)
  const pinned = await chat(h, { ...policy, 'x-antseed-pin-peer': tee.peerId })
  assert.equal(pinned.status, 502)
  assert.match(await pinned.text(), /not an approved TEE seller build/)
  assert.deepEqual(h.dispatched, [])

  // Without requireTee the same seller still serves; the check is optional by default.
  assert.equal((await chat(h, { 'x-antseed-pin-peer': tee.peerId })).status, 200)
})

test('requireTee refuses every seller when this buyer has verification turned off', async (t) => {
  const tee = makePeer('c', { input: 5, output: 5, trust: 50, capabilities: ['verifier.antseed-verifier'] })
  const h = await startHarness(t, [tee])
  const pinned = await chat(h, { ...withPolicy({ requireTee: true }), 'x-antseed-pin-peer': tee.peerId })
  assert.equal(pinned.status, 502)
  assert.match(await pinned.text(), /verification, which is disabled on this buyer/)
  assert.deepEqual(h.dispatched, [])
})

test('x-antseed-require-tee enforces TEE on direct loopback requests, strips the header, binds channel, and ignores falsy values', async (t) => {
  const tee = makePeer('c', { input: 5, output: 5, trust: 50, capabilities: ['verifier.antseed-verifier'] })
  const h = await startHarness(t, [cheap, tee], { verifier: { require: false } }, false)
  const checked = stubTeeAttestation(h, [tee.peerId])

  // Truthy '1' on automatic routing picks only the TEE seller, binds channel, and strips header.
  const auto = await chat(h, { [ANTSEED_REQUIRE_TEE_HEADER]: '1' })
  assert.equal(auto.status, 200)
  assert.equal(h.dispatched[0]?.peerId, tee.peerId)
  assert.equal(h.dispatched[0]?.channelBinding, 'c'.repeat(64))
  assert.equal(h.dispatched[0]?.headers[ANTSEED_REQUIRE_TEE_HEADER], undefined)

  // Truthy 'true' and comma-joined '0, 1' on pinned TEE seller succeed, strip header, and re-check after reconnect.
  const pinnedTee = await chat(h, { [ANTSEED_REQUIRE_TEE_HEADER]: 'true', 'x-antseed-pin-peer': tee.peerId })
  assert.equal(pinnedTee.status, 200)
  assert.equal(h.dispatched[1]?.channelBinding, 'c'.repeat(64))
  assert.equal(h.dispatched[1]?.headers[ANTSEED_REQUIRE_TEE_HEADER], undefined)

  h.binding.current = 'd'.repeat(64)
  const afterReconnect = await chat(h, { [ANTSEED_REQUIRE_TEE_HEADER]: '0, 1', 'x-antseed-pin-peer': tee.peerId })
  assert.equal(afterReconnect.status, 200)
  assert.equal(h.dispatched[2]?.channelBinding, 'd'.repeat(64))
  assert.equal(h.dispatched[2]?.headers[ANTSEED_REQUIRE_TEE_HEADER], undefined)
  assert.equal(checked.length, 4)

  // Pinned non-TEE seller is refused before dispatch.
  const pinnedNonTee = await chat(h, { [ANTSEED_REQUIRE_TEE_HEADER]: '1', 'x-antseed-pin-peer': cheap.peerId })
  assert.equal(pinnedNonTee.status, 403)
  assert.match(((await pinnedNonTee.json()) as any).error.message, /no TEE/)
  assert.equal(h.dispatched.length, 3)

  // Falsy values do not enforce TEE and are still stripped before dispatch.
  for (const falsy of ['0', 'false']) {
    const res = await chat(h, { [ANTSEED_REQUIRE_TEE_HEADER]: falsy, 'x-antseed-pin-peer': cheap.peerId })
    assert.equal(res.status, 200)
    assert.equal(h.dispatched.at(-1)?.peerId, cheap.peerId)
    assert.equal(h.dispatched.at(-1)?.headers[ANTSEED_REQUIRE_TEE_HEADER], undefined)
  }
})

test('x-antseed-require-tee fails closed 502 on pinned TEE failure while requests without it keep existing behavior', async (t) => {
  const tee = makePeer('c', { input: 5, output: 5, trust: 50, capabilities: ['verifier.antseed-verifier'] })
  const h = await startHarness(t, [cheap, tee], { verifier: { require: false } }, false)
  stubTeeAttestation(h, [])

  const pinnedFail = await chat(h, { [ANTSEED_REQUIRE_TEE_HEADER]: '1', 'x-antseed-pin-peer': tee.peerId })
  assert.equal(pinnedFail.status, 502)
  assert.match(await pinnedFail.text(), /not an approved TEE seller build/)
  assert.deepEqual(h.dispatched, [])

  assert.equal((await chat(h, { 'x-antseed-pin-peer': tee.peerId })).status, 200)
  assert.equal(h.dispatched.length, 1)
})

test('x-antseed-require-tee narrows gateway policy without weakening it, keeps auth/invalid fail-closed, and never unlocks gateway-only flags', async (t) => {
  const tee = makePeer('c', { input: 5, output: 5, trust: 50, capabilities: ['verifier.antseed-verifier'] })
  const videoTee = makePeer('d', { input: 5, output: 5, trust: 90, capabilities: ['verifier.antseed-verifier'] })
  videoTee.providerServiceApiProtocols = { openai: { services: { 'video-model': ['venice-video'] } } }
  const h = await startHarness(t, [cheap, tee, videoTee], { verifier: { require: false } })
  stubTeeAttestation(h, [tee.peerId])

  // Loopback x-antseed-require-tee narrows an authenticated gateway policy (adds requireTee on top of blockedPeerIds).
  const narrowed = await chat(h, { ...withPolicy({ blockedPeerIds: [cheap.peerId] }), [ANTSEED_REQUIRE_TEE_HEADER]: '1' })
  assert.equal(narrowed.status, 200)
  assert.equal(h.dispatched[0]?.peerId, tee.peerId)
  assert.equal(h.dispatched[0]?.headers[ANTSEED_REQUIRE_TEE_HEADER], undefined)

  // Falsy header cannot weaken gateway requireTee: true.
  for (const falsy of ['0', 'false']) {
    const pinnedNonTee = await chat(h, { ...withPolicy({ requireTee: true }), [ANTSEED_REQUIRE_TEE_HEADER]: falsy, 'x-antseed-pin-peer': cheap.peerId })
    assert.equal(pinnedNonTee.status, 403)
  }

  // Invalid gateway auth (401) and malformed policy (400) still fail closed even when x-antseed-require-tee is set.
  const badAuth = await chat(h, { [GATEWAY_CONTROL_HEADER]: '0'.repeat(64), [ANTSEED_REQUIRE_TEE_HEADER]: '1' })
  assert.equal(badAuth.status, 401)
  const badPolicy = await chat(h, { [GATEWAY_CONTROL_HEADER]: SECRET, [ROUTING_POLICY_HEADER]: 'not-valid', [ANTSEED_REQUIRE_TEE_HEADER]: '1' })
  assert.equal(badPolicy.status, 400)

  // Direct loopback x-antseed-require-tee has fromGateway=false and must NOT unlock EXCLUDE_VIDEO_MODELS_HEADER.
  const modelsDirect = await fetch(`${h.url}/v1/models`, {
    headers: { [ANTSEED_REQUIRE_TEE_HEADER]: '1', [EXCLUDE_VIDEO_MODELS_HEADER]: '1' },
  })
  assert.equal(modelsDirect.status, 200)
  const directIds = ((await modelsDirect.json()) as { data: Array<{ id: string }> }).data.map((m) => m.id)
  assert.ok(directIds.includes('video-model'), 'direct loopback require-tee must not honor gateway-only exclude-video header')

  // Direct loopback x-antseed-require-tee must NOT unlock gateway-only 402 auto-retry on a raw seller 402.
  const tee2 = makePeer('e', { input: 10, output: 10, trust: 40, capabilities: ['verifier.antseed-verifier'] })
  const h402 = await startHarness(t, [tee, tee2], { verifier: { require: false } }, false)
  stubTeeAttestation(h402, [tee.peerId, tee2.peerId])
  h402.node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    h402.dispatched.push({ peerId: peer.peerId, headers: request.headers })
    return { requestId: request.requestId, statusCode: 402, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"error":"payment_required"}') }
  }
  const raw402 = await chat(h402, { [ANTSEED_REQUIRE_TEE_HEADER]: '1' })
  assert.equal(raw402.status, 402)
  assert.equal(h402.dispatched.length, 1, 'direct loopback require-tee must not enable gateway-only 402 fallback')
})

test('x-antseed-require-tee fails closed 403 on Origin-bearing or non-loopback requests unless gateway policy enforces requireTee', async (t) => {
  const tee = makePeer('c', { input: 5, output: 5, trust: 50, capabilities: ['verifier.antseed-verifier'] })
  const h = await startHarness(t, [cheap, tee], { verifier: { require: false } })
  stubTeeAttestation(h, [tee.peerId])

  // Loopback Origin header passes nonLocalRequestReason, then fails closed 403 require_tee_not_allowed.
  const withOrigin = await chat(h, { origin: 'http://localhost:3000', [ANTSEED_REQUIRE_TEE_HEADER]: '1', 'x-antseed-pin-peer': tee.peerId })
  assert.equal(withOrigin.status, 403)
  assert.equal(((await withOrigin.json()) as any).error.code, 'require_tee_not_allowed')
  assert.equal(h.dispatched.length, 0)

  // Non-loopback remoteAddress also fails closed and still strips the header.
  const remoteHeaders: Record<string, string> = { [ANTSEED_REQUIRE_TEE_HEADER]: '1' }
  const remoteResult = (h.proxy as any)._takeRequestPolicy(remoteHeaders, { headers: {}, socket: { remoteAddress: '192.168.1.50' } })
  assert.deepEqual(remoteResult, { kind: 'require_tee_forbidden' })
  assert.equal(remoteHeaders[ANTSEED_REQUIRE_TEE_HEADER], undefined)

  // Authenticated gateway policy already enforcing requireTee: true still succeeds even with Origin.
  const gatewayEnforced = await chat(h, {
    ...withPolicy({ requireTee: true }),
    origin: 'http://localhost:3000',
    [ANTSEED_REQUIRE_TEE_HEADER]: '1',
    'x-antseed-pin-peer': tee.peerId,
  })
  assert.equal(gatewayEnforced.status, 200)
  assert.equal(h.dispatched.length, 1)
  assert.equal(h.dispatched[0]?.headers[ANTSEED_REQUIRE_TEE_HEADER], undefined)
})

test('x-antseed-require-tee re-verifies via real TeeVerification cache on reconnect and fails closed 502 if re-check fails', async (t) => {
  const tee = makePeer('c', { input: 5, output: 5, trust: 50, capabilities: ['verifier.antseed-verifier'] })
  const h = await startHarness(t, [tee], { verifier: { require: false } }, false)
  const sellerConfig = {
    platform: 'dstack' as const,
    configJson: JSON.stringify({ providers: [{ plugin: 'openai', baseUrl: 'https://api.example.com' }] }),
  }

  let failNext = false
  let runs = 0
  ;(h.proxy as any)._runVerifier = async () => {
    runs += 1
    if (failNext) {
      return {
        ok: false,
        verified: false,
        sellerNodeVerified: false,
        sdk: 'antseed-verifier',
        reason: 'unapproved reconnect build',
      }
    }
    return {
      ok: true,
      verified: true,
      sellerNodeVerified: true,
      sdk: 'antseed-verifier',
      claims: [
        { claim: 'antseed-verifier:seller-node-tee-genuine', ok: true },
        { claim: 'antseed-verifier:seller-bound', ok: true },
      ],
      sellerConfig,
      channelBinding: h.binding.current ?? undefined,
    }
  }

  const first = await chat(h, { [ANTSEED_REQUIRE_TEE_HEADER]: '1', 'x-antseed-pin-peer': tee.peerId })
  assert.equal(first.status, 200)
  assert.equal(h.dispatched[0]?.channelBinding, 'c'.repeat(64))
  assert.equal(runs, 1)
  assert.equal('sellerConfig' in (h.proxy as any)._teeVerification.snapshot([tee]).evidence[0]!, false)
  assert.deepEqual((h.proxy as any)._teeVerification.snapshot([tee], { peerId: tee.peerId }).evidence[0]?.sellerConfig, sellerConfig)

  // Reconnect changes binding -> real TeeVerification forces a re-check and binds the new hash.
  h.binding.current = 'd'.repeat(64)
  const reconnected = await chat(h, { [ANTSEED_REQUIRE_TEE_HEADER]: '1', 'x-antseed-pin-peer': tee.peerId })
  assert.equal(reconnected.status, 200)
  assert.equal(h.dispatched[1]?.channelBinding, 'd'.repeat(64))
  assert.equal(runs, 2)

  // Reconnect where re-verification fails -> fails closed 502 and revokes cached snapshot sellerConfig.
  h.binding.current = 'e'.repeat(64)
  failNext = true
  const failed = await chat(h, { [ANTSEED_REQUIRE_TEE_HEADER]: '1', 'x-antseed-pin-peer': tee.peerId })
  assert.equal(failed.status, 502)
  assert.match(await failed.text(), /unapproved reconnect build/)
  assert.equal(h.dispatched.length, 2)
  assert.equal(runs, 3)
  const revoked = (h.proxy as any)._teeVerification.snapshot([tee], { peerId: tee.peerId }).evidence[0]!
  assert.equal(revoked.sellerNodeVerified, false)
  assert.equal('sellerConfig' in revoked, false)
})

test('restart is refused with restart_unsupported when the buyer is not supervised', async (t) => {
  const h = await startHarness(t, [cheap])
  const res = await fetch(`${h.url}/_antseed/restart`, { method: 'POST', headers: { [GATEWAY_CONTROL_HEADER]: SECRET } })
  assert.equal(res.status, 503)
  assert.equal(((await res.json()) as any).error, 'restart_unsupported')
})

test('a config reload keeps the startup min reputation, which the router plugin also enforces until restart', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-reload-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const configPath = join(dir, 'config.json')
  await writeFile(configPath, JSON.stringify({ buyer: { minPeerReputation: 10 } }))
  const previous = process.env['ANTSEED_BUYER_MIN_REPUTATION']
  process.env['ANTSEED_BUYER_MIN_REPUTATION'] = '65'
  t.after(() => {
    if (previous === undefined) delete process.env['ANTSEED_BUYER_MIN_REPUTATION']
    else process.env['ANTSEED_BUYER_MIN_REPUTATION'] = previous
  })
  const h = await startHarness(t, [cheap], { configPath, minPeerReputation: 65 })
  await (h.proxy as any)._reloadRoutingPreferences()
  assert.equal((h.proxy as any)._minPeerReputation, 65)
  delete process.env['ANTSEED_BUYER_MIN_REPUTATION']
  await (h.proxy as any)._reloadRoutingPreferences()
  assert.equal((h.proxy as any)._minPeerReputation, 65)
})

test('restart requires gateway auth, answers 202 and then runs the shutdown hook', async (t) => {
  let restarts = 0
  const h = await startHarness(t, [cheap], { onRestartRequested: () => { restarts += 1 }, minRestartIntervalMs: 0 })
  const denied = await fetch(`${h.url}/_antseed/restart`, { method: 'POST' })
  assert.equal(denied.status, 401)
  assert.equal(restarts, 0)
  const accepted = await fetch(`${h.url}/_antseed/restart`, { method: 'POST', headers: { [GATEWAY_CONTROL_HEADER]: SECRET } })
  assert.equal(accepted.status, 202)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(restarts, 1)
})

test('a restart is refused with 429 until the minimum interval since the buyer started has passed', async (t) => {
  let restarts = 0
  const h = await startHarness(t, [cheap], { onRestartRequested: () => { restarts += 1 } })
  const refused = await fetch(`${h.url}/_antseed/restart`, { method: 'POST', headers: { [GATEWAY_CONTROL_HEADER]: SECRET } })
  assert.equal(refused.status, 429)
  assert.equal(((await refused.json()) as any).error, 'restart_too_soon')
  assert.ok(Number(refused.headers.get('retry-after')) > 0)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(restarts, 0)
})

test('balances reads chain state per identity and caches it', async (t) => {
  let reads = 0
  const reader: BuyerBalanceReader = {
    getBuyerBalance: async () => { reads += 1; return { available: 1_500_000n, reserved: 250_000n } },
    getUSDCBalance: async () => 3_000_000n,
    getBuyerCreditLimit: async () => 10_000_000n,
    getOperator: async () => '0x0000000000000000000000000000000000000000',
  }
  const h = await startHarness(t, [cheap], { balanceReader: reader })
  const headers = { [GATEWAY_CONTROL_HEADER]: SECRET }
  assert.equal((await fetch(`${h.url}/_antseed/balances`)).status, 401)
  const res = await fetch(`${h.url}/_antseed/balances?identity=default`, { headers })
  assert.deepEqual(await res.json(), {
    address: '0x' + '1'.repeat(40),
    available: '1.500000',
    reserved: '0.250000',
    walletUsdc: '3.000000',
    creditLimit: '10.000000',
    operator: null,
  })
  await fetch(`${h.url}/_antseed/balances`, { headers })
  assert.equal(reads, 1)
})

test('peers endpoint exposes the extra picker fields', async (t) => {
  const peer = { ...cheap, maxConcurrency: 4, currentLoad: 1, onChainChannelCount: 7, onChainTotalVolumeUsdcMicros: 99, onChainLastSettledAtSec: 123, onChainSybilRisk: 0.1 }
  const h = await startHarness(t, [peer])
  const body = await (await fetch(`${h.url}/_antseed/peers`)).json() as { peers: Array<Record<string, unknown>> }
  assert.equal(body.peers[0]?.['maxConcurrency'], 4)
  assert.equal(body.peers[0]?.['currentLoad'], 1)
  assert.equal(body.peers[0]?.['onChainChannelCount'], 7)
  assert.equal(body.peers[0]?.['onChainTotalVolumeUsdcMicros'], 99)
  assert.equal(body.peers[0]?.['onChainLastSettledAtSec'], 123)
  assert.equal(body.peers[0]?.['onChainSybilRisk'], 0.1)
})

test('deposit watcher status and mode are addressable per identity', async (t) => {
  const h = await startHarness(t, [cheap])
  const modes: string[] = []
  const watcher = { status: () => ({ mode: 'idle' }), promote: () => modes.push('active'), demote: () => modes.push('background') }
  h.proxy.setDepositWatcher(watcher as any)
  ;(h.proxy as any)._buyerIdentities = { ensure: async (name: string) => name === 'team-a' }
  h.proxy.setIdentityDepositWatcher('team-a', { ...watcher, status: () => ({ mode: 'team' }) } as any)

  const status = await (await fetch(`${h.url}/_antseed/deposits/status?identity=team-a`)).json() as Record<string, unknown>
  assert.equal(status['watcher'], true)
  assert.deepEqual(status['status'], { mode: 'team' })
  const watch = await fetch(`${h.url}/_antseed/deposits/watch`, { method: 'POST', body: JSON.stringify({ mode: 'active', identity: 'team-a' }) })
  assert.equal(watch.status, 200)
  assert.deepEqual(modes, ['active'])

  h.proxy.setIdentityDepositWatcher('team-a', null)
  const missing = await (await fetch(`${h.url}/_antseed/deposits/status?identity=team-a`)).json() as Record<string, unknown>
  assert.equal(missing['watcher'], false)
  assert.equal(missing['reason'], 'identity-not-watched')
  assert.equal((await fetch(`${h.url}/_antseed/deposits/status?identity=nobody`)).status, 404)
})

test('paying as a non-default buyer identity requires the gateway control secret once one exists', async (t) => {
  const h = await startHarness(t, [cheap])
  ;(h.proxy as any)._buyerIdentities = { ensure: async (name: string) => name === 'team-a' }
  const identity = { [BUYER_IDENTITY_HEADER]: 'Team-A' }

  const refused = await chat(h, identity)
  assert.equal(refused.status, 401)
  assert.equal(((await refused.json()) as any).error.code, 'gateway_auth_required')
  assert.equal((await chat(h, { ...identity, [GATEWAY_CONTROL_HEADER]: 'wrong' })).status, 401)
  assert.equal(h.dispatched.length, 0)

  assert.equal((await chat(h, { ...identity, [GATEWAY_CONTROL_HEADER]: SECRET })).status, 200)
  assert.equal(h.dispatched[0]?.buyerIdentity, 'team-a')
  assert.equal(h.dispatched[0]?.headers[BUYER_IDENTITY_HEADER], undefined)

  // The default wallet needs no secret, named or not.
  assert.equal((await chat(h, { [BUYER_IDENTITY_HEADER]: 'default' })).status, 200)
  assert.equal((await chat(h)).status, 200)
  assert.equal(h.dispatched[2]?.buyerIdentity, undefined)

  const close = await fetch(`${h.url}/_antseed/channels/close`, { method: 'POST', body: JSON.stringify({ peerId: cheap.peerId, identity: 'team-a' }) })
  assert.equal(close.status, 401)
})

test('without a control secret a loopback caller may still pay as a non-default buyer identity', async (t) => {
  const h = await startHarness(t, [cheap], {}, false)
  ;(h.proxy as any)._buyerIdentities = { ensure: async (name: string) => name === 'team-a' }
  assert.equal((await chat(h, { [BUYER_IDENTITY_HEADER]: 'team-a' })).status, 200)
  assert.equal(h.dispatched[0]?.buyerIdentity, 'team-a')
})

test('verification snapshot accepts the gateway control secret', async (t) => {
  const h = await startHarness(t, [cheap])
  ;(h.proxy as any)._teeControl.ready = true
  assert.equal((await fetch(`${h.url}/_antseed/verification`)).status, 403)
  const res = await fetch(`${h.url}/_antseed/verification`, { headers: { [GATEWAY_CONTROL_HEADER]: SECRET } })
  assert.equal(res.status, 200)
})

// Requests without restrictions must route exactly as on a buyer without a
// gateway, down to the error message.
test('no policy, or one that changes nothing, routes like main; unknown models get the original error', async (t) => {
  const h = await startHarness(t, [cheap, pricey])
  const expected = { type: 'model_not_found', code: 'model_not_found', message: 'No policy-allowed peer currently serves model "qwen3-coder".', param: 'model' }
  for (const headers of [{}, { [GATEWAY_CONTROL_HEADER]: SECRET }, withPolicy({}), withPolicy({ sort: 'balanced', preferFreePeers: false, requireVerified: false, requireTee: false })]) {
    const res = await chat(h, headers, 'qwen3-coder')
    assert.equal(res.status, 404)
    assert.deepEqual(((await res.json()) as any).error, expected)
  }
  for (const headers of [{}, withPolicy({ sort: 'balanced', preferFreePeers: false })]) {
    assert.equal((await chat(h, headers)).status, 200)
  }
  // Both requests ranked the same way (balanced: higher trust first).
  assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [pricey.peerId, pricey.peerId])
})

// Right after start the first discovery sweep is still finding sellers: a
// model nobody serves yet is not "not found", only not found yet.
// The harness's _getPeers() and its peer cache hold the same list, as on a running buyer.
function startDiscovery(h: Harness, { startedAgoMs = 1_000, waitMs = 100, peers }: { startedAgoMs?: number; waitMs?: number; peers?: PeerInfo[] } = {}): void {
  if (peers) (h.proxy as any)._cachedPeers = peers
  ;(h.proxy as any)._startedAtMs = Date.now() - startedAgoMs
  ;(h.proxy as any)._initialDiscoveryPending = true
  ;(h.proxy as any)._initialDiscoveryWaitMs = waitMs
}

test('while the first discovery runs, a model nobody serves yet gets a retryable 503, not model_not_found', async (t) => {
  const h = await startHarness(t, [cheap, pricey])
  startDiscovery(h)
  const res = await chat(h, {}, 'qwen3-coder')
  assert.equal(res.status, 503)
  assert.equal(res.headers.get('retry-after'), '5')
  const error = ((await res.json()) as any).error
  assert.equal(error.code, 'discovery_in_progress')
  assert.equal(error.param, 'model')
  assert.match(error.message, /still discovering sellers \(no usable seller of "qwen3-coder" found yet\)\. Retry in a few seconds\./)
  // The same through a gateway policy.
  assert.equal((await chat(h, withPolicy({ sort: 'price' }), 'qwen3-coder')).status, 503)
  // Models already found route as usual.
  assert.equal((await chat(h)).status, 200)
  const status = await (await fetch(`${h.url}/_antseed/status`)).json() as any
  assert.equal(status.discovering, true)
})

test('while the first discovery runs, a request waits for a seller of its model to be found', async (t) => {
  const peers = [cheap]
  const h = await startHarness(t, peers)
  startDiscovery(h, { waitMs: 5_000, peers })
  const late = { ...makePeer('e', { input: 1, output: 1, trust: 90 }), providerServiceApiProtocols: { openai: { services: { 'qwen3-coder': ['openai-chat-completions' as const] } } } }
  setTimeout(() => peers.push(late), 300)
  const res = await chat(h, {}, 'qwen3-coder')
  assert.equal(res.status, 200)
  assert.equal(h.dispatched[0]?.peerId, late.peerId)
})

test('while the first discovery runs, a seller the routing policy cannot take yet is waited for, then 503', async (t) => {
  // Found, but below the buyer's minimum trust (its on-chain stats have not arrived yet).
  const lowTrust = { ...makePeer('f', { input: 1, output: 1, trust: 58 }) }
  const prefs = { preferFreePeers: false, maxInputUsdPerMillion: 25, minTrustScore: 60, allowedPeerIds: [], blockedPeerIds: [] }
  const h = await startHarness(t, [lowTrust], { routingPreferences: prefs })
  startDiscovery(h)
  const res = await chat(h)
  assert.equal(res.status, 503)
  assert.equal(((await res.json()) as any).error.code, 'discovery_in_progress')
  startDiscovery(h, { waitMs: 5_000, peers: [lowTrust] })
  setTimeout(() => { lowTrust.onChainReputationScore = 90 }, 300)
  assert.equal((await chat(h)).status, 200)
  assert.equal(h.dispatched[0]?.peerId, lowTrust.peerId)
})

test('while the first discovery runs with no sellers found at all, requests get the same 503', async (t) => {
  const h = await startHarness(t, [])
  startDiscovery(h)
  const res = await chat(h)
  assert.equal(res.status, 503)
  assert.equal(((await res.json()) as any).error.code, 'discovery_in_progress')
})

test('once the first discovery ends, or after two minutes, unknown models get model_not_found again', async (t) => {
  const h = await startHarness(t, [cheap])
  startDiscovery(h)
  ;(h.proxy as any)._initialDiscoveryPending = false
  assert.equal((await chat(h, {}, 'qwen3-coder')).status, 404)
  startDiscovery(h, { startedAgoMs: 121_000 })
  const res = await chat(h, {}, 'qwen3-coder')
  assert.equal(res.status, 404)
  assert.equal(((await res.json()) as any).error.code, 'model_not_found')
})

test('a model no known seller lists gets 404 at once; a refresh already running is waited for', async (t) => {
  const h = await startHarness(t, [cheap])
  delete (h.proxy as any)._getPeers
  let finishRefresh = (_peers: PeerInfo[]) => {}
  ;(h.proxy as any)._refreshPeersNow = () =>
    (h.proxy as any)._peerRefreshPromise ??= new Promise<PeerInfo[]>((resolve) => { finishRefresh = resolve })
  assert.equal((await chat(h, {}, 'qwen3-coder')).status, 404)
  assert.ok((h.proxy as any)._peerRefreshPromise)
  const joined = chat(h, {}, 'qwen3-coder')
  setTimeout(() => finishRefresh([{ ...cheap, providerServiceApiProtocols: { openai: { services: { 'qwen3-coder': ['openai-chat-completions'] } } } }]), 50)
  assert.equal((await joined).status, 200)
})

test('a stale peer cache, a listed model no route fits, or required parameters still wait for a refresh', async (t) => {
  const services = { openai: { services: { 'qwen3-coder': ['openai-chat-completions' as const] } } }
  const seller = { ...makePeer('e', { input: 1, output: 1, trust: 90 }), providerServiceApiProtocols: services }
  const failing = { ...seller, providerServiceHealth: { openai: { services: { 'qwen3-coder': { status: 'failing' as const } } } } }
  const noProtocol = { ...cheap, providers: ['custom'], providerPricing: { custom: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { 'qwen3-coder': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } } }, providerServiceApiProtocols: undefined }
  for (const [cached, updatedAtMs, headers, status] of [
    [cheap, 1, {}, 200],
    [failing, Date.now(), {}, 200],
    [noProtocol, Date.now(), {}, 200],
    [cheap, Date.now(), { [REQUIRED_PARAMETERS_HEADER]: 'tools' }, 422],
  ] as const) {
    const h = await startHarness(t, [cached])
    delete (h.proxy as any)._getPeers
    ;(h.proxy as any)._cacheLastUpdatedAtMs = updatedAtMs
    let refreshed = false
    ;(h.proxy as any)._refreshPeersNow = async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
      refreshed = true
      return [seller]
    }
    const { status: answered } = await chat(h, headers, 'qwen3-coder')
    assert.deepEqual([answered, refreshed], [status, true])
  }
})

test('while the first discovery runs, a request starts no lookup and keeps to the wait budget with an empty cache', async (t) => {
  // No _getPeers() override: a lookup would be the node's discoverPeers(),
  // which hangs for 30 s. The request reads the sweep's cache instead.
  const dataDir = await mkdtemp(join(tmpdir(), 'antseed-discovery-'))
  let lookups = 0
  const node = {
    router: { allowsPeerForPolicy: () => true, onResult: () => {} },
    buyerIdentities: () => [],
    discoverPeers: async () => {
      lookups += 1
      await new Promise((resolve) => setTimeout(resolve, 30_000).unref())
      return []
    },
  }
  const proxy = new BuyerProxy({ port: 0, dataDir, node: node as any })
  ;(proxy as any)._mergeStateFile = async () => {}
  const server = (proxy as any)._server
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(dataDir, { recursive: true, force: true })
  })
  const { port } = server.address() as AddressInfo
  ;(proxy as any)._startedAtMs = Date.now()
  ;(proxy as any)._initialDiscoveryPending = true
  ;(proxy as any)._initialDiscoveryWaitMs = 300
  const started = Date.now()
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-5', messages: [] }),
  })
  const elapsed = Date.now() - started
  assert.equal(res.status, 503)
  assert.equal(((await res.json()) as any).error.code, 'discovery_in_progress')
  assert.equal(lookups, 0)
  // The 300 ms wait, with room for a slow machine; far below the 30 s lookup.
  assert.ok(elapsed >= 250 && elapsed < 3_000, `took ${elapsed} ms`)
})

test('while the first discovery runs, a seller the sweep finds releases the request even if a foreground lookup would hang', async (t) => {
  // Sellers are cached, but none serves the model yet: after startup this forces a refresh.
  const peers = [cheap]
  const h = await startHarness(t, peers)
  startDiscovery(h, { waitMs: 5_000, peers })
  let refreshes = 0
  const cachedPeers = (h.proxy as any)._getPeers.bind(h.proxy)
  ;(h.proxy as any)._getPeers = async (options?: { forceRefresh?: boolean }) => {
    if (!options?.forceRefresh) return cachedPeers(options)
    refreshes += 1
    return new Promise<PeerInfo[]>(() => {})
  }
  const late = { ...makePeer('g', { input: 1, output: 1, trust: 90 }), providerServiceApiProtocols: { openai: { services: { 'qwen3-coder': ['openai-chat-completions' as const] } } } }
  setTimeout(() => peers.push(late), 300)
  const started = Date.now()
  const res = await chat(h, {}, 'qwen3-coder')
  assert.equal(res.status, 200)
  assert.equal(h.dispatched[0]?.peerId, late.peerId)
  assert.equal(refreshes, 0)
  assert.ok(Date.now() - started < 3_000)
})

test('while the first discovery runs, finding an unrelated seller does not restart the wait budget', async (t) => {
  // The cache starts empty, and late in the budget the sweep finds a seller of a different model.
  const peers: PeerInfo[] = []
  const h = await startHarness(t, peers)
  startDiscovery(h, { waitMs: 1_000, peers })
  setTimeout(() => peers.push(cheap), 800)
  const started = Date.now()
  const res = await chat(h, {}, 'qwen3-coder')
  const elapsed = Date.now() - started
  assert.equal(res.status, 503)
  assert.equal(((await res.json()) as any).error.code, 'discovery_in_progress')
  // One 1 s budget for both waits, not 0.8 s and then a fresh 1 s.
  assert.ok(elapsed >= 900 && elapsed < 1_600, `took ${elapsed} ms`)
})

test('the discovery wait ends as soon as the client goes away', async (t) => {
  const h = await startHarness(t, [])
  startDiscovery(h, { waitMs: 10_000, peers: [] })
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 100)
  const started = Date.now()
  await (h.proxy as any)._waitForInitialDiscovery(() => false, controller.signal)
  assert.ok(Date.now() - started < 1_000)
})

/** A proxy started for real (`start()`, unlike `startHarness`) on a node with no router and no buyers. */
async function startDiscoveryHarness(t: TestContext, node: object) {
  const dataDir = await mkdtemp(join(tmpdir(), 'antseed-discovery-'))
  const base = { router: null, buyerIdentities: () => [], startBackgroundPeerDiscoverySweep: () => {} }
  // Assigned onto `node` so a test can change it later.
  const proxy = new BuyerProxy({ port: 0, dataDir, node: Object.assign(node, base) as any, backgroundRefreshIntervalMs: 60_000 })
  t.after(async () => {
    await proxy.stop()
    await rm(dataDir, { recursive: true, force: true })
  })
  await proxy.start()
  const { port } = (proxy as any)._server.address() as AddressInfo
  const url = `http://127.0.0.1:${port}`
  const readStatus = async () => (await (await fetch(`${url}/_antseed/status`)).json()) as any
  return { url, readStatus }
}

test('start() reports discovery until the node\'s first sweep ends', async (t) => {
  let finishSweep!: () => void
  const sweep = new Promise<PeerInfo[]>((resolve) => { finishSweep = () => resolve([]) })
  const { readStatus } = await startDiscoveryHarness(t, { peerDiscoverySweep: sweep })
  assert.equal((await readStatus()).discovering, true)
  finishSweep()
  await sweep
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal((await readStatus()).discovering, false)
})

test('with no seller found and signed metadata dropped for its timestamp, the no-seller error hints at the clock', async (t) => {
  const node = { peerDiscoverySweep: null, discoveryClockSkewSuspected: true, discoverPeers: async () => [] }
  const { url } = await startDiscoveryHarness(t, node)
  const ask = () => fetch(`${url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }),
  })

  const res = await ask()
  assert.equal(res.status, 502)
  assert.match(await res.text(), /No sellers available on the network\. Is a seeder running\? .*check that system time is synchronized\./)

  node.discoveryClockSkewSuspected = false
  const plain = await ask()
  assert.equal(plain.status, 502)
  assert.equal(await plain.text(), 'No sellers available on the network. Is a seeder running?')
})

test('the buyer\'s own limits are judged once, by its router, not again by a gateway policy', async (t) => {
  // The router plugin (fake: allows everyone) is where buyer.minPeerReputation
  // is enforced; a gateway policy must not re-apply it with other inputs.
  const h = await startHarness(t, [cheap, pricey], { minPeerReputation: 80 })
  assert.equal((await chat(h, withPolicy({ sort: 'price' }))).status, 200)
  assert.equal(h.dispatched[0]?.peerId, cheap.peerId)
  // Explicit gateway restrictions still apply.
  assert.equal((await chat(h, withPolicy({ sort: 'price', minReputation: 80 }))).status, 200)
  assert.equal(h.dispatched[1]?.peerId, pricey.peerId)
})

// The buyer's routing preferences are the top level of the policy chain for
// automatic routing: a gateway policy narrows them and never loosens them.
// Pins are judged by the gateway policy and the hard limits only, as without
// a gateway.
const prefs60 = { preferFreePeers: false, maxInputUsdPerMillion: 25, minTrustScore: 60, allowedPeerIds: [], blockedPeerIds: [] }
const trust58 = makePeer('d', { input: 1, output: 1, trust: 58 })

test('a pin through a gateway default with an unrelated model route ignores the buyer trust preference', async (t) => {
  const h = await startHarness(t, [trust58, pricey], { routingPreferences: prefs60 })
  const policy = withPolicy({ modelRoutes: { 'other-model': { peerIds: [pricey.peerId] } } })
  const res = await chat(h, policy, `${trust58.peerId}@gpt-5`)
  assert.equal(res.status, 200)
  assert.equal(h.dispatched[0]?.peerId, trust58.peerId)
  // The same pin without a gateway behaves as before (pins never checked preferences).
  assert.equal((await chat(h, {}, `${trust58.peerId}@gpt-5`)).status, 200)
})

test('a gateway policy cannot loosen the buyer trust minimum or its block list', async (t) => {
  const h = await startHarness(t, [trust58, cheap, pricey], { routingPreferences: { ...prefs60, blockedPeerIds: [pricey.peerId] } })
  // A lower gateway minimum changes nothing: the buyer's 60 still holds, and so does its block list.
  assert.equal((await chat(h, withPolicy({ minTrustScore: 5, sort: 'price' }))).status, 200)
  assert.equal(h.dispatched[0]?.peerId, cheap.peerId)

  const preview = await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, { headers: withPolicy({ minTrustScore: 5 }) })
  const body = await preview.json() as { candidates: Array<{ peerId: string; eligible: boolean; reasons: string[] }>; buyer: RoutingPolicy }
  const byId = new Map(body.candidates.map((candidate) => [candidate.peerId, candidate]))
  assert.deepEqual(byId.get(trust58.peerId)?.reasons, ['buyer config: trust 58 below 60'])
  assert.deepEqual(byId.get(pricey.peerId)?.reasons, ['buyer config: blocked'])
  assert.equal(byId.get(cheap.peerId)?.eligible, true)
  assert.deepEqual(body.buyer, { blockedPeerIds: [pricey.peerId.toLowerCase()], minTrustScore: 60 })

  // A stricter gateway minimum narrows further, reported at the gateway level.
  const stricter = await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, { headers: withPolicy({ minTrustScore: 75 }) })
  const stricterBody = await stricter.json() as { candidates: Array<{ peerId: string; reasons: string[] }> }
  const cheapVerdict = stricterBody.candidates.find((candidate) => candidate.peerId === cheap.peerId)
  assert.deepEqual(cheapVerdict?.reasons, ['trust 70 below 75'])
})

test('hard buyer limits still apply to pins under a gateway policy and are named in the reason', async (t) => {
  const h = await startHarness(t, [cheap, pricey], { minPeerReputation: 80, routingPreferences: prefs60 })
  const res = await chat(h, { ...withPolicy({ minTrustScore: 5 }), 'x-antseed-pin-peer': cheap.peerId })
  assert.equal(res.status, 403)
  const error = ((await res.json()) as any).error
  assert.equal(error.code, 'peer_not_allowed')
  assert.match(error.message, /buyer config: reputation 70 below 80/)
  assert.equal((await chat(h, { ...withPolicy({ minTrustScore: 5 }), 'x-antseed-pin-peer': pricey.peerId })).status, 200)

  const preview = await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, { headers: withPolicy({}) })
  assert.deepEqual(((await preview.json()) as any).buyer, { minReputation: 80, minTrustScore: 60 })
})

test('router-enforced buyer limits are labelled in the preview', async (t) => {
  const h = await startHarness(t, [cheap, pricey])
  h.node.router = {
    allowsPeerForPolicy: (_req: SerializedHttpRequest, peer: PeerInfo) => peer.peerId !== cheap.peerId,
    explainPolicyRejection: () => 'reputation 30 below buyer minimum 40',
    onResult: () => {},
  }
  const preview = await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, { headers: withPolicy({ sort: 'price' }) })
  const body = await preview.json() as { candidates: Array<{ peerId: string; reasons: string[] }> }
  const byId = new Map(body.candidates.map((candidate) => [candidate.peerId, candidate]))
  assert.deepEqual(byId.get(cheap.peerId)?.reasons, ['buyer config: reputation 30 below 40'])
})

test('under a gateway policy the buyer trust minimum still excludes, and its free-first still ranks', async (t) => {
  const lowTrustFree = makePeer('e', { input: 0, output: 0, trust: 20 })
  const free = makePeer('f', { input: 0, output: 0, trust: 65 })
  const h = await startHarness(t, [cheap, lowTrustFree], { routingPreferences: { ...prefs60, preferFreePeers: true } })
  await chat(h, withPolicy({ minTrustScore: 5 }))
  assert.equal(h.dispatched[0]?.peerId, cheap.peerId)

  const h2 = await startHarness(t, [cheap, free, lowTrustFree], { routingPreferences: { ...prefs60, preferFreePeers: true } })
  await chat(h2, withPolicy({ sort: 'trust' }))
  assert.equal(h2.dispatched[0]?.peerId, free.peerId)
  // `preferFreePeers: false` means "not set" in a policy, so the buyer's
  // free-first stays on; a gateway can turn it on, not off.
  const h3 = await startHarness(t, [cheap, free, lowTrustFree], { routingPreferences: { ...prefs60, preferFreePeers: true } })
  await chat(h3, withPolicy({ sort: 'trust', preferFreePeers: false }))
  assert.equal(h3.dispatched[0]?.peerId, free.peerId)
})

test('the attributed-spend feed is readable only with the gateway control secret', async (t) => {
  const h = await startHarness(t, [cheap])
  assert.equal((await fetch(`${h.url}/_antseed/attributed-spend?after=0`)).status, 401)
  assert.equal((await fetch(`${h.url}/_antseed/attributed-spend?after=0`, { headers: { [GATEWAY_CONTROL_HEADER]: 'wrong' } })).status, 401)
  const res = await fetch(`${h.url}/_antseed/attributed-spend?after=0`, { headers: { [GATEWAY_CONTROL_HEADER]: SECRET } })
  assert.equal(res.status, 200)
  assert.equal(((await res.json()) as any).ok, true)
})

test('without a control secret the attributed-spend feed stays readable and unacknowledged', async (t) => {
  const h = await startHarness(t, [cheap], {}, false)
  const res = await fetch(`${h.url}/_antseed/attributed-spend?after=0`, { headers: { [GATEWAY_CONTROL_HEADER]: 'from-another-data-dir' } })
  assert.equal(res.status, 200)
  assert.equal(((await res.json()) as any).ok, true)
})

/** The buyer's record of a seller on a model. */
function sellerStats(proxy: BuyerProxy, peerId: string, model: string) {
  return proxy['_sellerHealth'].stats(peerId, proxy['_healthServiceKey'](model), proxy['_now']())
}

test('latency and throughput are measured per seller and model', async (t) => {
  const h = await startHarness(t, [cheap])
  const proxy = h.proxy as any
  proxy._recordSellerSuccess(cheap.peerId, 'gpt-5', { firstTokenMs: 100, streamMs: 1000, outputTokens: 50, streamed: true })
  proxy._recordSellerSuccess(cheap.peerId, 'GPT-5', { firstTokenMs: 200, streamMs: 1000, outputTokens: 100, streamed: true })
  proxy._recordSellerSuccess(cheap.peerId, 'big-model', { firstTokenMs: 5000, streamMs: 1000, outputTokens: 5, streamed: true })
  const gpt5 = sellerStats(h.proxy, cheap.peerId, 'gpt-5')
  const bigModel = sellerStats(h.proxy, cheap.peerId, 'big-model')
  assert.equal(gpt5?.firstTokenMs ?? null, 130)
  assert.equal(gpt5?.tokensPerSecond ?? null, 65)
  assert.equal(bigModel?.firstTokenMs ?? null, 5000)
  assert.equal(bigModel?.tokensPerSecond ?? null, null, 'too few tokens to measure speed')
  assert.equal(sellerStats(h.proxy, cheap.peerId, 'other')?.firstTokenMs ?? null, null)
})

test('a streamed answer records time to first frame and tokens per second; a non-streamed one only an estimate of when it started', async (t) => {
  const h = await startHarness(t, [cheap])
  const proxy = h.proxy as any
  const sse = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":40,"total_tokens":50}}\n\ndata: [DONE]\n\n'
  proxy._node.sendRequestStream = async (_peer: PeerInfo, request: SerializedHttpRequest, callbacks: any) => {
    await new Promise((resolve) => setTimeout(resolve, 50))
    callbacks.onResponseStart({ requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array() }, { streaming: true })
    await new Promise((resolve) => setTimeout(resolve, 200))
    callbacks.onResponseChunk({ requestId: request.requestId, data: Buffer.from(sse), done: true })
    return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: Buffer.from(sse) }
  }
  const streamed = await fetch(`${h.url}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-5', messages: [], stream: true }),
  })
  assert.equal(streamed.status, 200)
  await streamed.text()
  const stats1 = sellerStats(h.proxy, cheap.peerId, 'gpt-5')
  const latency = stats1?.firstTokenMs ?? null
  const throughput = stats1?.tokensPerSecond ?? null
  assert.ok(latency !== null && latency >= 45 && latency < 200, `time to first frame, not the whole answer (${latency})`)
  assert.ok(throughput !== null && throughput > 100 && throughput <= 205, `40 tokens over ~200ms (${throughput})`)

  const h2 = await startHarness(t, [cheap])
  assert.equal((await chat(h2)).status, 200)
  const stats2 = sellerStats(h2.proxy, cheap.peerId, 'gpt-5')
  assert.notEqual(stats2?.firstTokenMs ?? null, null)
  assert.equal(stats2?.tokensPerSecond ?? null, null)
})

test('gateway-policy automatic routing falls back to a free seller when a paid one cannot be funded, and remembers only the seller that answered', async (t) => {
  const paid = makePeer('a', { input: 1, output: 1, trust: 95 })
  const free = makePeer('e', { input: 0, output: 0, trust: 70 })
  const other = makePeer('b', { input: 2, output: 2, trust: 90 })
  const h = await startHarness(t, [paid, other, free])
  h.node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    h.dispatched.push({ peerId: peer.peerId, headers: request.headers })
    if (peer.peerId === free.peerId) {
      return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{}') }
    }
    return {
      requestId: request.requestId, statusCode: 402,
      headers: { 'content-type': 'application/json', 'x-antseed-fault-attribution': 'buyer' },
      body: Buffer.from('{"error":"payment_required","code":"insufficient_deposits"}'),
    }
  }
  const gatewayPolicy = withPolicy({ sort: 'trust' })
  const res = await chat(h, { ...gatewayPolicy, 'x-antseed-chat-session-id': 'thread-1' })
  assert.equal(res.status, 200)
  // The paid seller refused; the other paid one is skipped; the free one answered.
  assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [paid.peerId, free.peerId])
  const conversation = (h.proxy as any)._conversations.get('antseed-chat:thread-1')
  assert.match(conversation?.pinnedModel ?? '', new RegExp(`^${free.peerId}@`))

  // With no free seller left, the buyer's 402 reaches the client and no route is remembered.
  const h2 = await startHarness(t, [paid])
  h2.node.sendRequest = h.node.sendRequest
  const refused = await chat(h2, { ...gatewayPolicy, 'x-antseed-chat-session-id': 'thread-2' })
  assert.equal(refused.status, 402)
  assert.equal((h2.proxy as any)._conversations.get('antseed-chat:thread-2')?.pinnedModel ?? null, null)
})

test('gateway-policy automatic routing without deposits also tries a paid seller whose model has a free allowance', async (t) => {
  const paid = makePeer('a', { input: 1, output: 1, trust: 95 })
  const plain = makePeer('b', { input: 2, output: 2, trust: 90 })
  const allowance = makePeer('e', {
    input: 3,
    output: 3,
    trust: 70,
    capabilities: encodeFreeTierCapabilities(
      { base: { maxRequestsPerAddress: 5, maxRequestsPerIp: null, windowMs: 86_400_000, stakersOnly: true }, stakeTiers: [{ minPower: 1_000_000, multiplier: 1 }] },
      'gpt-5',
    ),
  })
  const h = await startHarness(t, [paid, plain, allowance])
  h.node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    h.dispatched.push({ peerId: peer.peerId, headers: request.headers })
    if (peer.peerId === allowance.peerId) {
      return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json', 'x-antseed-free-tier': 'covered' }, body: Buffer.from('{}') }
    }
    return {
      requestId: request.requestId, statusCode: 402,
      headers: { 'content-type': 'application/json', 'x-antseed-fault-attribution': 'buyer' },
      body: Buffer.from('{"error":"payment_required","code":"insufficient_deposits"}'),
    }
  }
  const res = await chat(h, withPolicy({ sort: 'trust' }))
  assert.equal(res.status, 200)
  // The paid seller refused; the other one without an allowance is skipped.
  assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [paid.peerId, allowance.peerId])
})

// The buyer's own 402: it holds no deposits to pay this seller.
const unfunded402 = (request: SerializedHttpRequest) => ({
  requestId: request.requestId, statusCode: 402,
  headers: { 'content-type': 'application/json', 'x-antseed-fault-attribution': 'buyer' },
  body: Buffer.from('{"error":"payment_required","code":"insufficient_deposits"}'),
})

/** A buyer with no deposits: paid sellers refuse with the buyer's 402, free ones answer. */
function unfundedNode(h: Harness, free: Set<string>): void {
  const answer = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    h.dispatched.push({ peerId: peer.peerId, headers: request.headers })
    if (!free.has(peer.peerId)) return unfunded402(request)
    return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"choices":[{"message":{"role":"assistant","content":"ok"}}]}') }
  }
  h.node.sendRequest = answer
  // A 402 or a whole answer arrives without streaming frames, as it does from a seller.
  h.node.sendRequestStream = answer
}

/** The free seller has been slow lately and the paid one fast, so expected cost ranks the paid seller first for a long answer. */
function makeSlow(h: Harness, slow: PeerInfo, fast: PeerInfo): void {
  for (let i = 0; i < 3; i += 1) {
    ;(h.proxy as any)._recordSellerSuccess(slow.peerId, 'gpt-5', { firstTokenMs: 20_000, streamMs: 200_000, outputTokens: 1_000, streamed: true })
    ;(h.proxy as any)._recordSellerSuccess(fast.peerId, 'gpt-5', { firstTokenMs: 500, streamMs: 5_000, outputTokens: 1_000, streamed: true })
  }
}

function longChat(h: Harness, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}, model = 'gpt-5'): Promise<Response> {
  return fetch(`${h.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ model, max_tokens: 8192, messages: [{ role: 'user', content: 'hi' }], ...extra }),
  })
}

test('without a gateway policy, automatic routing without deposits falls back to a free seller after a paid one refuses', async (t) => {
  const paid = makePeer('a', { input: 1, output: 1, trust: 95 })
  const free = makePeer('e', { input: 0, output: 0, trust: 70 })
  const other = makePeer('b', { input: 2, output: 2, trust: 90 })
  for (const stream of [false, true]) {
    const h = await startHarness(t, [paid, other, free], { routingPreferences: prefs60 })
    makeSlow(h, free, paid)
    unfundedNode(h, new Set([free.peerId]))
    const res = await longChat(h, { stream }, { 'x-antseed-chat-session-id': `thread-${stream}` })
    assert.equal(res.status, 200, `stream=${stream}`)
    await res.text()
    // The paid seller ranked first and refused; the other paid one is skipped; the free one answered.
    assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [paid.peerId, free.peerId], `stream=${stream}`)
    const served = decodeServedSelection(res.headers.get(ROUTE_SELECTION_HEADER) ?? undefined)
    assert.equal(served?.channel, 'free')
    assert.equal(served?.pick, 'failover')
    const conversation = (h.proxy as any)._conversations.get(`antseed-chat:thread-${stream}`)
    assert.match(conversation?.pinnedModel ?? '', new RegExp(`^${free.peerId}@`))
  }
})

test('without deposits and with only paid sellers, the first seller\'s 402 reaches the client as before', async (t) => {
  const paid = makePeer('a', { input: 1, output: 1, trust: 95 })
  const other = makePeer('b', { input: 2, output: 2, trust: 90 })
  for (const routingPreferences of [undefined, prefs60]) {
    const h = await startHarness(t, [paid, other], routingPreferences ? { routingPreferences } : {})
    unfundedNode(h, new Set())
    const res = await longChat(h)
    assert.equal(res.status, 402)
    const body = await res.json() as { error: { code: string } }
    assert.equal(body.error.code, 'antseed_buyer_fault')
    assert.equal(res.headers.get('x-antseed-peer-id'), paid.peerId)
    assert.equal(h.dispatched.length, 1)
  }
})

test('a funded buyer keeps the expected-cost order: the faster paid seller serves, the slow free one is not tried', async (t) => {
  const paid = makePeer('a', { input: 1, output: 1, trust: 95 })
  const free = makePeer('e', { input: 0, output: 0, trust: 70 })
  const h = await startHarness(t, [paid, free], { routingPreferences: prefs60 })
  makeSlow(h, free, paid)
  // Funded: every seller answers.
  unfundedNode(h, new Set([paid.peerId, free.peerId]))
  const res = await longChat(h)
  assert.equal(res.status, 200)
  assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [paid.peerId])
})

test('a pinned paid seller keeps its 402 without deposits, even with a free seller available', async (t) => {
  const paid = makePeer('a', { input: 1, output: 1, trust: 95 })
  const free = makePeer('e', { input: 0, output: 0, trust: 70 })
  const h = await startHarness(t, [paid, free], { routingPreferences: prefs60 })
  unfundedNode(h, new Set([free.peerId]))
  const byModel = await longChat(h, {}, {}, `${paid.peerId}@gpt-5`)
  assert.equal(byModel.status, 402)
  const byHeader = await longChat(h, {}, { 'x-antseed-pin-peer': paid.peerId })
  assert.equal(byHeader.status, 402)
  assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [paid.peerId, paid.peerId])
})

test('without a gateway policy the buyer\'s preferFreePeers puts free sellers first', async (t) => {
  const paid = makePeer('a', { input: 1, output: 1, trust: 95 })
  const free = makePeer('e', { input: 0, output: 0, trust: 70 })
  const h = await startHarness(t, [paid, free], { routingPreferences: { ...prefs60, preferFreePeers: true } })
  makeSlow(h, free, paid)
  unfundedNode(h, new Set([paid.peerId, free.peerId]))
  assert.equal((await longChat(h)).status, 200)
  assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [free.peerId])
})

test('a conversation with no session id returns to its seller only where the buyer spreads: not past a free seller under free-first, or an explicit sort', async (t) => {
  const first = makePeer('a', { input: 5, output: 5, trust: 90 })
  const cheaper = makePeer('b', { input: 1, output: 1, trust: 95 })
  const free = makePeer('e', { input: 0, output: 0, trust: 95 })
  const freeFirst = { routingPreferences: { ...prefs60, preferFreePeers: true } }
  const cases: Array<{ name: string; newcomer: PeerInfo; next: PeerInfo; extra?: Partial<BuyerProxyConfig>; headers?: Record<string, string> }> = [
    { name: 'the buyer\'s own order', newcomer: cheaper, next: first },
    { name: 'a balanced policy', newcomer: cheaper, next: first, headers: withPolicy({ sort: 'balanced' }) },
    { name: 'the buyer\'s free-first, a free newcomer', newcomer: free, next: free, extra: freeFirst },
    { name: 'the buyer\'s free-first, a paid newcomer', newcomer: cheaper, next: first, extra: freeFirst },
    { name: 'a free-first policy', newcomer: free, next: free, headers: withPolicy({ preferFreePeers: true }) },
    { name: 'sort by price', newcomer: cheaper, next: cheaper, headers: withPolicy({ sort: 'price' }) },
    { name: 'sort by trust', newcomer: cheaper, next: cheaper, headers: withPolicy({ sort: 'trust' }) },
    { name: 'a named chat under free-first, as before', newcomer: free, next: first, extra: freeFirst, headers: { 'x-session-id': 'chat-1' } },
  ]
  for (const { name, newcomer, next, extra, headers } of cases) {
    const peers = [first]
    const h = await startHarness(t, peers, { routingPreferences: prefs60, ...extra })
    const node = h.node
    const dispatch = node.sendRequest
    node.sendRequest = async (...args: Parameters<SendRequest>) => ({ ...await dispatch(...args), body: Buffer.from('{"choices":[{"message":{"role":"assistant","content":"Done."},"finish_reason":"stop"}]}') })
    const send = (messages: unknown[]) => fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ model: 'gpt-5', messages }),
    })
    const opening = { role: 'user', content: 'Refactor the payment service.' }
    await send([opening])
    peers.push(newcomer)
    await send([opening, { role: 'assistant', content: 'Done.' }, { role: 'user', content: 'Now the tests.' }])
    assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [first.peerId, next.peerId], name)
  }
})

/** A seller of `models`: provider → model → its price and protocol. */
function sellerOf(seed: string, providers: Record<string, Record<string, { usd: number; protocol?: ServiceApiProtocol }>>): PeerInfo {
  const byProvider = <T>(read: (model: { usd: number; protocol?: ServiceApiProtocol }) => T) => Object.entries(providers)
    .map(([provider, models]) => [provider, Object.fromEntries(Object.entries(models).map(([id, model]) => [id, read(model)]))] as const)
  return {
    ...makePeer(seed, { input: 50, output: 50, trust: 90 }),
    providers: Object.keys(providers),
    providerPricing: Object.fromEntries(byProvider(({ usd }) => ({ inputUsdPerMillion: usd, outputUsdPerMillion: usd }))
      .map(([provider, services]) => [provider, { defaults: { inputUsdPerMillion: 50, outputUsdPerMillion: 50 }, services }])),
    providerServiceApiProtocols: Object.fromEntries(byProvider(({ protocol }) => [protocol ?? 'openai-responses']).map(([provider, services]) => [provider, { services }])),
  }
}

const upstreamOf = (peerId: string, provider: string | undefined) => `${peerId[0]}/${provider}`

/** Each seller's provider stores the responses it gives, and refuses the id of any other; the returned function sends a Responses request. */
function storeResponses(h: Harness): (body: Record<string, unknown>, headers?: Record<string, string>, path?: string) => Promise<Response> {
  const node = h.node
  const dispatch = node.sendRequest
  const storedBy = new Map<string, string>()
  node.sendRequest = async (peer, request, options) => {
    const sent = await dispatch(peer, request, options)
    const upstream = upstreamOf(peer.peerId, request.headers['x-antseed-provider'])
    const { previous_response_id: named } = JSON.parse(Buffer.from(request.body).toString()) as { previous_response_id?: string | null }
    if (named && storedBy.get(named) !== upstream) {
      return { ...sent, statusCode: 400, body: Buffer.from('{"error":{"type":"invalid_request_error","code":"previous_response_not_found","param":"previous_response_id","message":"unknown id"}}') }
    }
    const id = `resp_${storedBy.size + 1}`
    storedBy.set(id, upstream)
    return { ...sent, body: Buffer.from(JSON.stringify({
      id, object: 'response', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }],
      choices: [{ message: { role: 'assistant', content: 'Done.' }, finish_reason: 'stop' }],
    })) }
  }
  return (body, headers = {}, path = '/v1/responses') => fetch(`${h.url}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ model: 'gpt-5', ...body }),
  })
}

const servedBy = (h: Harness): string[] => h.dispatched.map((entry) => upstreamOf(entry.peerId, entry.headers['x-antseed-provider']))

const sentBody = (entry: Harness['dispatched'][number] | undefined) => JSON.parse(Buffer.from(entry!.body!).toString()) as Record<string, unknown>

test('a request that continues a stored response goes only to a seller that takes its id, or is refused', async (t) => {
  const chatOnly = { usd: 1, protocol: 'openai-chat-completions' as const }
  const storing = sellerOf('a', { openai: { 'gpt-5': { usd: 1 }, 'kimi-k3': chatOnly } })
  const native = sellerOf('b', { openai: { 'gpt-5': { usd: 9 }, 'kimi-k3': { usd: 9 } } })
  const peers = [storing, native]
  const h = await startHarness(t, peers, { routingPreferences: prefs60 })
  const send = storeResponses(h)
  await send({ input: 'Refactor the payment service.' })
  assert.equal(h.dispatched[0]?.peerId, storing.peerId)

  // On this model the cheapest seller speaks Chat Completions only. An id this buyer doesn't know goes to a seller that may.
  const chained = { model: 'kimi-k3', input: 'again', previous_response_id: 'resp_unknown' }
  await send(chained)
  assert.deepEqual([h.dispatched[1]?.peerId, sentBody(h.dispatched[1])['previous_response_id']], [native.peerId, 'resp_unknown'])
  // So for a client that names its session, and for a stored conversation.
  await send({ ...chained, prompt_cache_key: 'chat-1' })
  await send({ model: 'kimi-k3', input: 'again', conversation: 'conv_1' })
  assert.deepEqual(h.dispatched.slice(2).map((entry) => entry.peerId), [native.peerId, native.peerId])
  // A request that carries its whole conversation is still translated.
  await send({ model: 'kimi-k3', input: 'again', previous_response_id: null })
  assert.equal(h.dispatched[4]?.peerId, storing.peerId)

  // No other seller, a pinned one, or a policy that leaves out the native one: nothing is bought.
  const refused = async (response: Response, param = 'previous_response_id') => {
    assert.equal(response.status, 400)
    const { error } = await response.json() as { error: Record<string, unknown> }
    assert.deepEqual([error['type'], error['code'], error['param']], ['invalid_request_error', 'unsupported_parameter', param])
    assert.equal(h.dispatched.length, 5)
  }
  // An id it does know goes to no other seller than the one that stored it.
  await refused(await send({ ...chained, previous_response_id: 'resp_1' }))
  await refused(await send({ ...chained, previous_response_id: 'resp_1' }, { 'x-antseed-pin-peer': storing.peerId }))
  await refused(await send(chained, { 'x-antseed-pin-peer': storing.peerId }))
  await refused(await send(chained, withPolicy({ blockedPeerIds: [native.peerId] })))
  peers.pop()
  await refused(await send(chained))
  await refused(await send({ model: 'kimi-k3', input: 'again', conversation: { id: 'conv_1' } }), 'conversation')
})

test('a stored response is never translated away on any path the Responses API is taken on', async (t) => {
  const chatOnly = sellerOf('a', { openai: { 'gpt-5': { usd: 1, protocol: 'openai-chat-completions' } } })
  const native = sellerOf('b', { openai: { 'gpt-5': { usd: 9 } } })
  const peers = [chatOnly]
  const h = await startHarness(t, peers, { routingPreferences: prefs60 })
  const send = storeResponses(h)
  const requests = ['/v1/responses', '/v1/Responses', '/v1/responses/', '/v1/responses/compact', '/v1/RESPONSES/compact?x=1'].flatMap((path) =>
    [{ previous_response_id: 'resp_1' }, { conversation: { id: 'conv_1' } }].map((field) => ({ path, field })))
  for (const { path, field } of requests) {
    for (const headers of [{}, { 'x-antseed-pin-peer': chatOnly.peerId }, { session_id: 'chat-1' }] as Array<Record<string, string>>) {
      const response = await send({ input: 'again', ...field }, headers, path)
      const { error } = await response.json() as { error?: Record<string, unknown> }
      assert.deepEqual([response.status, error?.['code'], error?.['param']], [400, 'unsupported_parameter', Object.keys(field)[0]], `${path} ${JSON.stringify(headers)}`)
    }
  }
  assert.equal(h.dispatched.length, 0)
  peers.push(native)
  for (const { path, field } of requests) {
    await send({ input: 'again', ...field }, {}, path)
    const sent = h.dispatched.at(-1)
    assert.deepEqual([sent?.peerId, sentBody(sent)[Object.keys(field)[0]!]], [native.peerId, Object.values(field)[0]], path)
  }
})

/** A turn that `openai` of seller a answered, continued once that seller also has `other`; returns the provider that then took it. */
async function continuedOn(t: TestContext, { usd = 1, extra, headers, between }: {
  usd?: number; extra?: Partial<BuyerProxyConfig>; headers?: Record<string, string>
  between?: (h: Harness, send: ReturnType<typeof storeResponses>, both: PeerInfo) => Promise<void>
}): Promise<string | undefined> {
  const holding = { openai: { 'gpt-5': { usd: 5 } } }
  const peers = [sellerOf('a', holding)]
  const h = await startHarness(t, peers, { routingPreferences: prefs60, ...extra })
  const send = storeResponses(h)
  const opening = { role: 'user', content: 'Refactor the payment service.' }
  await send({ input: [opening] })
  peers[0] = sellerOf('a', { ...holding, other: { 'gpt-5': { usd } } })
  await between?.(h, send, peers[0])
  await send({ input: [opening, { role: 'assistant', content: 'Done.' }, { role: 'user', content: 'Go on.' }] }, headers)
  return h.dispatched.at(-1)?.headers['x-antseed-provider']
}

test('a seller pin leaves the order of that seller\'s providers to a price sort and to free-first', async (t) => {
  for (const headers of [{}, { 'x-antseed-pin-peer': 'a'.repeat(40) }] as Array<Record<string, string>>) {
    const on = (policy: RoutingPolicy | null, usd?: number, extra?: Partial<BuyerProxyConfig>) =>
      continuedOn(t, { usd, extra, headers: { ...headers, ...(policy ? withPolicy(policy) : {}) } })
    assert.deepEqual({
      noOrder: await on(null),
      price: await on({ sort: 'price' }),
      priceDearer: await on({ sort: 'price' }, 8),
      freeFirst: await on({ preferFreePeers: true }, 0),
      freeFirstPaid: await on({ preferFreePeers: true }),
      ownFreeFirst: await on(null, 0, { routingPreferences: { ...prefs60, preferFreePeers: true } }),
    }, { noOrder: 'openai', price: 'other', priceDearer: 'openai', freeFirst: 'other', freeFirstPaid: 'openai', ownFreeFirst: 'other' }, JSON.stringify(headers))
  }
})

/** Makes seller a's `provider` ask this buyer to retry in two minutes. */
async function askToRetryLater(h: Harness, send: ReturnType<typeof storeResponses>, provider: string): Promise<void> {
  const node = h.node
  const answer = node.sendRequest
  node.sendRequest = async (...args: Parameters<SendRequest>) => ({ ...await answer(...args), statusCode: 429,
    headers: { 'content-type': 'application/json', 'retry-after': '120' }, body: Buffer.from('{"error":{"code":"rate_limited","message":"retry later"}}') })
  await send({ input: 'Something else.' }, { 'x-antseed-provider': provider })
  node.sendRequest = answer
}

test('a provider that asked to retry later does not take a turn back while its seller has a ready one', async (t) => {
  for (const headers of [{}, { 'x-antseed-pin-peer': 'a'.repeat(40) }] as Array<Record<string, string>>) {
    for (const [limited, next] of [['openai', 'other'], ['other', 'openai'], [null, 'openai']] as const) {
      const between = async (h: Harness, send: ReturnType<typeof storeResponses>): Promise<void> => {
        if (limited) await askToRetryLater(h, send, limited)
      }
      assert.equal(await continuedOn(t, { headers, between }), next, `${limited} limited, ${JSON.stringify(headers)}`)
    }
  }
})

test('a conversation goes back to the provider that answered it, also when its seller gets a cheaper one', async (t) => {
  const pin = { 'x-antseed-pin-peer': 'a'.repeat(40) }
  const freeFirst = { routingPreferences: { ...prefs60, preferFreePeers: true } }
  const cases: Array<{ name: string; next: string; usd?: number; extra?: Partial<BuyerProxyConfig>; headers?: Record<string, string> }> = [
    { name: 'the buyer\'s own order', next: 'openai' },
    { name: 'a balanced policy', next: 'openai', headers: withPolicy({ sort: 'balanced' }) },
    { name: 'a pinned seller', next: 'openai', headers: pin },
    { name: 'sort by price', next: 'other', headers: withPolicy({ sort: 'price' }) },
    { name: 'free-first, a free newcomer', next: 'other', usd: 0, extra: freeFirst },
    { name: 'free-first, a paid newcomer', next: 'openai', extra: freeFirst },
    { name: 'a price cap below it', next: 'other', headers: withPolicy({ maxInputUsdPerMillion: 3 }) },
    { name: 'a price cap below it, pinned', next: 'other', headers: { ...pin, ...withPolicy({ maxInputUsdPerMillion: 3 }) } },
    { name: 'a provider the client names', next: 'other', headers: { 'x-antseed-provider': 'other' } },
  ]
  for (const { name, next, ...rest } of cases) assert.equal(await continuedOn(t, rest), next, name)
})

/** Seller a's `openai` stores `resp_1`; `change` then changes who is on the network. */
async function storedOnA(t: TestContext, change: (peers: PeerInfo[]) => void, extra: Partial<BuyerProxyConfig> = {}) {
  const peers = [sellerOf('a', { openai: { 'gpt-5': { usd: 5 } } })]
  const h = await startHarness(t, peers, { routingPreferences: prefs60, ...extra })
  const send = storeResponses(h)
  assert.equal((await send({ input: 'Refactor the payment service.' })).status, 200)
  change(peers)
  const goOn = (headers?: Record<string, string>, path?: string, body: Record<string, unknown> = {}) => send({ input: 'Go on.', previous_response_id: 'resp_1', ...body }, headers, path)
  return { h, send, goOn }
}

test('a known stored response goes only to the seller and provider that stored it, whatever would go first', async (t) => {
  const pin = { 'x-antseed-pin-peer': 'a'.repeat(40) }
  const modes: Array<{ name: string; extra?: Partial<BuyerProxyConfig>; headers?: Record<string, string>; path?: string; limited?: boolean }> = [
    { name: 'the buyer\'s own order' },
    { name: 'sort by price', headers: withPolicy({ sort: 'price' }) },
    { name: 'sort by trust', headers: withPolicy({ sort: 'trust' }) },
    { name: 'a free-first policy', headers: withPolicy({ preferFreePeers: true }) },
    { name: 'the buyer\'s free-first', extra: { routingPreferences: { ...prefs60, preferFreePeers: true } } },
    { name: 'a route chain that starts elsewhere', headers: withPolicy({ modelRoutes: { 'gpt-5': { peerIds: ['b'.repeat(40)] } } }) },
    { name: 'a seller to prefer', headers: { 'x-antseed-prefer-peer': 'b'.repeat(40) } },
    { name: 'a named chat', headers: { 'x-session-id': 'chat-1' } },
    { name: 'its provider asked to retry later', limited: true },
    { name: 'pinned', headers: pin },
    { name: 'pinned, sort by price', headers: { ...pin, ...withPolicy({ sort: 'price' }) } },
    { name: 'pinned, free-first', headers: { ...pin, ...withPolicy({ preferFreePeers: true }) } },
    { name: 'pinned, its provider asked to retry later', headers: pin, limited: true },
    { name: 'another spelling of the path', path: '/v1/Responses' },
    { name: 'a compaction', path: '/v1/responses/compact' },
  ]
  for (const usd of [1, 0]) {
    for (const { name, extra, headers, path, limited } of modes) {
      const { h, send, goOn } = await storedOnA(t, (peers) => {
        peers[0] = sellerOf('a', { openai: { 'gpt-5': { usd: 5 } }, other: { 'gpt-5': { usd } } })
        peers.push({ ...sellerOf('b', { openai: { 'gpt-5': { usd } } }), onChainReputationScore: 99 })
      }, extra)
      if (limited) await askToRetryLater(h, send, 'openai')
      const before = h.dispatched.length
      const response = await goOn(headers, path)
      assert.deepEqual([response.status, servedBy(h).slice(before)], [200, ['a/openai']], `${name}, $${usd}`)
      assert.equal(sentBody(h.dispatched.at(-1))['previous_response_id'], 'resp_1')
    }
  }
})

test('a known stored response whose seller can\'t take it is refused, and no other seller is asked', async (t) => {
  const pin = { 'x-antseed-pin-peer': 'a'.repeat(40) }
  const other = { other: { 'gpt-5': { usd: 1 } } }
  const elsewhere = sellerOf('b', { openai: { 'gpt-5': { usd: 1 }, 'kimi-k3': { usd: 1 } } })
  const joined = (peers: PeerInfo[]) => { peers.push(elsewhere) }
  const offline = (peers: PeerInfo[]) => { peers[0] = elsewhere }
  const dropped = (peers: PeerInfo[]) => { peers[0] = sellerOf('a', other); peers.push(elsewhere) }
  const twoProviders = (peers: PeerInfo[]) => { peers[0] = sellerOf('a', { openai: { 'gpt-5': { usd: 5 } }, ...other }); peers.push(elsewhere) }
  const translating = (peers: PeerInfo[]) => { peers[0] = sellerOf('a', { openai: { 'gpt-5': { usd: 5, protocol: 'openai-chat-completions' } }, ...other }); peers.push(elsewhere) }
  const gone = [400, 'previous_response_not_found'] as const
  const cases: Array<{ name: string; change: (peers: PeerInfo[]) => void; headers?: Record<string, string>; body?: Record<string, unknown>; answer: readonly [number, string]; says?: RegExp }> = [
    { name: 'offline', change: offline, answer: gone, says: /offline.*whole conversation/ },
    { name: 'its provider is gone', change: dropped, answer: gone },
    { name: 'its provider is gone, pinned', change: dropped, headers: pin, answer: gone },
    { name: 'it does not serve the model', change: joined, body: { model: 'kimi-k3' }, answer: gone },
    { name: 'only by translation', change: translating, answer: [400, 'unsupported_parameter'] },
    { name: 'only by translation, pinned', change: translating, headers: pin, answer: [400, 'unsupported_parameter'] },
    { name: 'blocked by policy', change: joined, headers: withPolicy({ blockedPeerIds: ['a'.repeat(40)] }), answer: gone, says: /blocked/ },
    { name: 'blocked by policy, pinned', change: joined, headers: { ...pin, ...withPolicy({ blockedPeerIds: ['a'.repeat(40)] }) }, answer: [403, 'peer_not_allowed'] },
    { name: 'over the price cap', change: twoProviders, headers: withPolicy({ maxInputUsdPerMillion: 3 }), answer: gone },
    { name: 'over the price cap, pinned', change: twoProviders, headers: { ...pin, ...withPolicy({ maxInputUsdPerMillion: 3 }) }, answer: [403, 'peer_not_allowed'] },
    { name: 'without a required parameter', change: joined, headers: { [REQUIRED_PARAMETERS_HEADER]: 'seed' }, answer: gone, says: /seed/ },
    { name: 'another seller is pinned', change: joined, headers: { 'x-antseed-pin-peer': 'b'.repeat(40) }, answer: gone, says: /pinned to another seller/ },
    { name: 'another provider is named', change: twoProviders, headers: { 'x-antseed-provider': 'other' }, answer: gone, says: /names another provider/ },
  ]
  for (const { name, change, headers, body, answer, says } of cases) {
    const { h, goOn } = await storedOnA(t, change)
    const response = await goOn(headers, undefined, body)
    const { error } = await response.json() as { error: { code: string; message: string } }
    assert.deepEqual([response.status, error.code], answer, name)
    if (says) assert.match(error.message, says, name)
    assert.equal(h.dispatched.length, 1, name)
  }
  // Nor when the seller itself fails: the client gets its answer.
  for (const statusCode of [404, 429, 500, 503]) {
    const { h, goOn } = await storedOnA(t, joined)
    const node = h.node
    const answer = node.sendRequest
    node.sendRequest = async (...args: Parameters<SendRequest>) => ({ ...await answer(...args), statusCode, headers: { 'content-type': 'application/json', 'retry-after': '120' }, body: Buffer.from('{"error":{"message":"no"}}') })
    assert.equal((await goOn()).status, statusCode)
    assert.deepEqual(new Set(servedBy(h)), new Set(['a/openai']), `${statusCode}`)
  }
  // A seller that must be verified and is not gets nothing either.
  const { h, goOn } = await storedOnA(t, joined)
  ;(h.proxy as any)._verifyPeer = async () => ({ ok: false, verified: false, reason: 'no attestation' })
  assert.equal((await goOn(withPolicy({ requireTee: true }))).status >= 400, true)
  assert.equal(h.dispatched.length, 1)
})

test('a pinned seller is held to the buyer\'s price cap on the provider that is sent the request', async (t) => {
  const pin = { 'x-antseed-pin-peer': 'a'.repeat(40) }
  const dear = { openai: { 'gpt-5': { usd: 8 } } }
  const cheap = { other: { 'gpt-5': { usd: 1 } } }
  // The router alone would price the first provider a seller lists.
  for (const [first, providers] of Object.entries({ cheap: { ...cheap, ...dear }, dear: { ...dear, ...cheap } })) {
    const { h, send, goOn } = await storedOnA(t, (peers) => { peers[0] = sellerOf('a', providers) })
    h.node.router = await localPlugin.createRouter({ ANTSEED_MAX_PRICING_JSON: JSON.stringify({ defaults: { inputUsdPerMillion: 6, outputUsdPerMillion: 6 } }) })
    // Only the provider that doesn't hold the response is within the cap.
    const refused = await goOn(pin)
    assert.deepEqual([refused.status, servedBy(h)], [502, ['a/openai']], `${first} first`)
    assert.match(await refused.text(), /outside your buyer routing policy/)
    assert.deepEqual([(await goOn()).status, servedBy(h)], [400, ['a/openai']], `${first} first, unpinned`)
    // A turn any provider can take goes to the one within it.
    await send({ input: 'Something else.' }, pin)
    assert.deepEqual(servedBy(h), ['a/openai', 'a/other'], `${first} first`)
  }
})

const MODEL_NOT_FOUND = '{"error":{"type":"invalid_request_error","code":"model_not_found","message":"The model gpt-5 does not exist"}}'

test('a stored response whose seller no longer serves the model is not found, so the client sends its whole conversation', async (t) => {
  const pin = { 'x-antseed-pin-peer': 'a'.repeat(40) }
  const invalid = '{"error":{"type":"invalid_request_error","code":"invalid_request","message":"no"}}'
  const cases: Array<{ name: string; statusCode: number; body: string; headers?: Record<string, string>; answer: [number, string] }> = [
    { name: 'not in its catalog', statusCode: 400, body: MODEL_NOT_FOUND, answer: [400, 'previous_response_not_found'] },
    { name: 'not at its upstream', statusCode: 404, body: MODEL_NOT_FOUND, answer: [400, 'previous_response_not_found'] },
    { name: 'in a named chat', statusCode: 404, body: MODEL_NOT_FOUND, headers: { 'x-session-id': 'chat-1' }, answer: [400, 'previous_response_not_found'] },
    // A pin names the seller, so its own answer says what is wrong. So does any other error.
    { name: 'pinned', statusCode: 404, body: MODEL_NOT_FOUND, headers: pin, answer: [404, 'model_not_found'] },
    { name: 'another refusal', statusCode: 400, body: invalid, answer: [400, 'invalid_request'] },
    { name: 'a failure', statusCode: 500, body: invalid, answer: [500, 'invalid_request'] },
  ]
  for (const { name, statusCode, body, headers, answer } of cases) {
    const { h, send, goOn } = await storedOnA(t, (peers) => { peers.push(sellerOf('b', { openai: { 'gpt-5': { usd: 1 } } })) })
    const seller = h.node.sendRequest
    h.node.sendRequest = async (peer, request, options) => {
      const sent = await seller(peer, request, options)
      return peer.peerId === 'a'.repeat(40) ? { ...sent, statusCode, body: Buffer.from(body) } : sent
    }
    const response = await goOn(headers)
    assert.deepEqual([response.status, ((await response.json()) as { error: { code: string } }).error.code], answer, name)
    assert.deepEqual(new Set(servedBy(h)), new Set(['a/openai']), name)
    if (answer[1] !== 'previous_response_not_found') continue
    // The whole conversation can go to any seller.
    assert.equal((await send({ input: 'Refactor the payment service. Go on.' }, headers)).status, 200, name)
    assert.equal(servedBy(h).at(-1), 'b/openai', name)
  }
})

/** Seller a's `openai` answered; the next turn is then refused there with `refuse`, while a's cheaper `other` and the sellers `more` can take it. */
async function refusedByHolder(t: TestContext, refuse: () => { statusCode: number; headers?: Record<string, string>; body?: string }, { headers, more = [], stored = false, otherFails = false, otherUsd = 4, capabilities }: {
  headers?: Record<string, string>; more?: PeerInfo[]; stored?: boolean; otherFails?: boolean; otherUsd?: number; capabilities?: string[]
} = {}) {
  const { h, send, goOn } = await storedOnA(t, (peers) => {
    peers[0] = { ...sellerOf('a', { openai: { 'gpt-5': { usd: 5 } }, other: { 'gpt-5': { usd: otherUsd } } }), ...(capabilities ? { capabilities } : {}) }
    peers.push(...more)
  })
  const node = h.node
  const answer = node.sendRequest
  const requestIds: string[] = []
  node.sendRequest = async (peer, request, options) => {
    const sent = await answer(peer, request, options)
    requestIds.push(request.requestId)
    if (upstreamOf(peer.peerId, request.headers['x-antseed-provider']) !== 'a/openai' && !otherFails) return sent
    const { statusCode, headers: replyHeaders, body } = refuse()
    return { ...sent, statusCode, headers: { 'content-type': 'application/json', ...replyHeaders }, body: Buffer.from(body ?? '{"error":{"message":"no"}}') }
  }
  const response = stored
    ? await goOn(headers)
    : await send({ input: [{ role: 'user', content: 'Refactor the payment service.' }, { role: 'assistant', content: 'Done.' }, { role: 'user', content: 'Go on.' }] }, headers)
  return { h, send, response, asked: servedBy(h).slice(1), requestIds, failures: sellerStats(h.proxy, 'a'.repeat(40), 'gpt-5')?.failures ?? 0 }
}

test('when the provider that answered before refuses a turn, its seller\'s usual provider takes it', async (t) => {
  const rateLimited = { statusCode: 429, headers: { 'retry-after': '120' } }
  const noModel = { statusCode: 404, body: MODEL_NOT_FOUND }
  for (const headers of [{}, { 'x-antseed-pin-peer': 'a'.repeat(40) }] as Array<Record<string, string>>) {
    const name = JSON.stringify(headers)
    for (const refusal of [{ statusCode: 503 }, { statusCode: 401 }, rateLimited, noModel]) {
      const { h, send, response, asked, requestIds, failures } = await refusedByHolder(t, () => refusal, { headers })
      assert.deepEqual([response.status, asked], [200, ['a/openai', 'a/other']], `${refusal.statusCode}, ${name}`)
      assert.equal(new Set(requestIds).size, 2, 'each provider is asked under its own request id')
      assert.equal(failures, 0, 'the seller served the turn')
      // The conversation goes on with the provider that answered last.
      await send({ input: [{ role: 'user', content: 'Refactor the payment service.' }, { role: 'assistant', content: 'Done.' }, { role: 'user', content: 'Go on.' }, { role: 'assistant', content: 'Done.' }, { role: 'user', content: 'And now?' }] }, headers)
      assert.equal(servedBy(h).at(-1), 'a/other', name)
    }
    // Both refuse: the client gets the last answer, and both count.
    const both = await refusedByHolder(t, () => ({ statusCode: 503 }), { headers, otherFails: true })
    assert.deepEqual([both.response.status, both.asked], [503, ['a/openai', 'a/other']], name)
    assert.equal(both.failures > 1, true, `${both.failures} failures, ${name}`)
    const neither = await refusedByHolder(t, () => noModel, { headers, otherFails: true })
    assert.deepEqual([neither.response.status, neither.asked], [404, ['a/openai', 'a/other']], name)
  }
  // The seller's usual provider keeps its place in the usual order.
  const dearer = sellerOf('b', { openai: { 'gpt-5': { usd: 9 } } })
  assert.deepEqual((await refusedByHolder(t, () => ({ statusCode: 503 }), { more: [dearer] })).asked, ['a/openai', 'a/other'])
  const cheaper = sellerOf('b', { openai: { 'gpt-5': { usd: 1 } } })
  assert.deepEqual((await refusedByHolder(t, () => ({ statusCode: 503 }), { more: [cheaper] })).asked, ['a/openai', 'b/openai'])
})

test('a seller\'s other provider is not asked after a failure that may have cost something, or for a stored response', async (t) => {
  const dropped = () => { throw new Error('connection lost') }
  const empty = () => ({ statusCode: 200, body: JSON.stringify({ id: 'resp_9', object: 'response', status: 'completed', output: [] }) })
  const other = sellerOf('b', { openai: { 'gpt-5': { usd: 9 } } })
  for (const headers of [{}, { 'x-antseed-pin-peer': 'a'.repeat(40) }] as Array<Record<string, string>>) {
    const pinned = 'x-antseed-pin-peer' in headers
    for (const [name, refuse] of Object.entries({ dropped, empty, timeout: () => ({ statusCode: 504 }), 'client error': () => ({ statusCode: 400 }) })) {
      assert.deepEqual((await refusedByHolder(t, refuse, { headers })).asked, ['a/openai'], `${name}, ${JSON.stringify(headers)}`)
      // Another seller is asked as before.
      const { asked } = await refusedByHolder(t, refuse, { headers, more: [other] })
      assert.deepEqual(asked, pinned ? ['a/openai'] : ['a/openai', 'b/openai'], `${name}, another seller, ${JSON.stringify(headers)}`)
    }
    for (const statusCode of [503, 401, 404]) {
      const { response, asked } = await refusedByHolder(t, () => ({ statusCode, ...(statusCode === 404 ? { body: MODEL_NOT_FOUND } : {}) }), { headers, more: [other], stored: true })
      // Without the model there, only the whole conversation goes on: 400 `previous_response_not_found`.
      assert.deepEqual([response.status, asked], [statusCode === 404 && !pinned ? 400 : statusCode, ['a/openai']], `stored, ${statusCode}, ${JSON.stringify(headers)}`)
    }
  }
})

test('a buyer without deposits is served by its seller\'s usual provider when that one needs none', async (t) => {
  const buyers402 = { statusCode: 402, headers: { 'x-antseed-fault-attribution': 'buyer' }, body: '{"error":"payment_required","code":"insufficient_deposits"}' }
  const sellers402 = { statusCode: 402, body: '{"error":"payment_required"}' }
  const allowance = encodeFreeTierCapabilities(
    { base: { maxRequestsPerAddress: 5, maxRequestsPerIp: null, windowMs: 86_400_000, stakersOnly: true }, stakeTiers: [{ minPower: 1_000_000, multiplier: 1 }] },
    'gpt-5',
  )
  const cases: Array<{ name: string; refusal?: typeof buyers402 | typeof sellers402; more: NonNullable<Parameters<typeof refusedByHolder>[2]>; next: boolean | 'unpinned' }> = [
    { name: 'a free one', more: { otherUsd: 0 }, next: true },
    // It may be used up: a pinned seller could then charge for it, on a channel another request opened.
    { name: 'one with a free allowance', more: { capabilities: allowance }, next: 'unpinned' },
    { name: 'one that is paid', more: {}, next: false },
    { name: 'the seller\'s own 402', refusal: sellers402, more: { otherUsd: 0 }, next: false },
    { name: 'a stored response', more: { otherUsd: 0, stored: true }, next: false },
  ]
  for (const pin of [{ 'x-antseed-pin-peer': 'a'.repeat(40) }, {}] as Array<Record<string, string>>) {
    for (const { name, refusal = buyers402, more, next: when } of cases) {
      const next = when === 'unpinned' ? !('x-antseed-pin-peer' in pin) : when
      const { response, asked, requestIds } = await refusedByHolder(t, () => refusal, { headers: pin, ...more })
      assert.deepEqual([response.status, asked], next ? [200, ['a/openai', 'a/other']] : [402, ['a/openai']], `${name}, ${JSON.stringify(pin)}`)
      assert.equal(new Set(requestIds).size, asked.length, name)
    }
  }
})

test('a named chat\'s stored response is remembered too, and goes on only with the seller that has it', async (t) => {
  for (const chat of [{ session_id: 'chat-1' }, { 'x-session-id': 'chat-1' }] as Array<Record<string, string>>) {
    const name = JSON.stringify(chat)
    const peers = [sellerOf('a', { openai: { 'gpt-5': { usd: 5 } } })]
    const h = await startHarness(t, peers, { routingPreferences: prefs60 })
    const send = storeResponses(h)
    await send({ input: 'Refactor the payment service.' }, chat)
    peers.push({ ...sellerOf('b', { openai: { 'gpt-5': { usd: 1 } } }), onChainReputationScore: 99 })
    // Also from outside the chat, whose own preference for its seller doesn't count there.
    for (const from of [{}, chat]) {
      const sent = h.dispatched.length
      const goOn = await send({ input: 'Go on.', previous_response_id: 'resp_1' }, { ...from, ...withPolicy({ sort: 'price' }) })
      assert.deepEqual([goOn.status, servedBy(h).slice(sent)], [200, ['a/openai']], `${name}, from ${JSON.stringify(from)}`)
    }
  }
})

/** Sellers a and b, who both call every response they give `resp_1`; `ask` returns the providers asked, or the code of the refusal. */
async function sameIds(t: TestContext) {
  const one = { openai: { 'gpt-5': { usd: 1 } } }
  const h = await startHarness(t, [sellerOf('a', one), sellerOf('b', one)], { routingPreferences: prefs60 })
  const dispatch = h.node.sendRequest
  h.node.sendRequest = async (...args) => ({ ...await dispatch(...args), body: Buffer.from(JSON.stringify({
    id: 'resp_1', object: 'response', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }],
  })) })
  const ask = async (body: Record<string, unknown>, headers: Record<string, string>, seed?: string) => {
    const sent = h.dispatched.length
    const response = await fetch(`${h.url}/v1/responses`, { method: 'POST',
      headers: { 'content-type': 'application/json', ...headers, ...(seed ? { 'x-antseed-pin-peer': seed.repeat(40) } : {}) }, body: JSON.stringify({ model: 'gpt-5', ...body }) })
    return response.status === 200 ? servedBy(h).slice(sent).join() : ((await response.json()) as { error: { code: string } }).error.code
  }
  return { h, ask }
}

test('a response id that a plain call and a named chat both got goes on at the seller of each', async (t) => {
  for (const chat of [{ session_id: 'chat-1' }, { 'x-session-id': 'chat-1' }] as Array<Record<string, string>>) {
    const name = JSON.stringify(chat)
    const { ask } = await sameIds(t)
    const next = { input: 'Go on.', previous_response_id: 'resp_1' }

    await ask({ input: 'Refactor the payment service.' }, {}, 'a')
    // Not stored: only the seller of the plain call has it.
    await ask({ input: 'Write the release notes.', store: false }, chat, 'b')
    assert.equal(await ask(next, chat, 'b'), 'previous_response_not_found', name)

    await ask({ input: 'Write the release notes.' }, chat, 'b')
    assert.equal(await ask({ ...next, store: false }, chat, 'b'), 'b/openai', name)
    // Unpinned, the chat's own seller tells which one is meant. Without a chat nothing does.
    assert.equal(await ask({ ...next, store: false }, chat), 'b/openai', name)
    assert.equal(await ask(next, {}), 'previous_response_not_found', name)
    assert.equal(await ask(next, {}, 'a'), 'a/openai', name)
  }
})

test('a response id several chats got goes on only in the chat that got it, whichever seller answered it last', async (t) => {
  const goOn = { input: 'Go on.', previous_response_id: 'resp_1', store: false }
  const side = { input: 'A side task.', store: false }

  // Subagents of one parent chat: each has its own responses.
  const subagent = (id: string) => ({ 'x-session-id': id, 'x-parent-session-id': 'parent' })
  // Whatever they are called: only a key the buyer made itself is no name.
  for (const [one, two, three] of [['one', 'two', 'three'], ['synthetic-one', 'synthetic-two', 'synthetic-three']] as const) {
    const { ask: siblings } = await sameIds(t)
    await siblings({ input: 'Task one.' }, subagent(one), 'a')
    await siblings({ input: 'Task two.' }, subagent(two), 'b')
    await siblings(side, subagent(one), 'b')
    assert.equal(await siblings(goOn, subagent(one)), 'a/openai', one)
    assert.equal(await siblings(goOn, subagent(two)), 'b/openai', two)
    assert.equal(await siblings(goOn, subagent(three)), 'previous_response_not_found', three)
  }

  // A chat that got neither: its last answer says nothing about whose response is meant.
  const { ask: elsewhere } = await sameIds(t)
  await elsewhere({ input: 'Task one.' }, {}, 'a')
  await elsewhere({ input: 'Task two.' }, { 'x-session-id': 'two' }, 'b')
  await elsewhere(side, { 'x-session-id': 'three' }, 'b')
  assert.equal(await elsewhere(goOn, { 'x-session-id': 'three' }), 'previous_response_not_found')
  assert.equal(await elsewhere(goOn, { 'x-session-id': 'three' }, 'a'), 'a/openai')

  // Nor does a key made from the opening messages: a continuation opens with its next message.
  const cursor = { originator: 'some-tool' }
  const { ask: unnamed } = await sameIds(t)
  const asks = (content: string) => ({ input: [{ role: 'user', content }] })
  await unnamed(asks('Go on.'), cursor, 'a')
  await unnamed(asks('Another chat.'), cursor, 'b')
  assert.equal(await unnamed({ ...goOn, ...asks('Go on.') }, cursor), 'previous_response_not_found')
})

test('the route a chat or the buyer is set to does not tell whose response an id means', async (t) => {
  const goOn = { model: 'antseed', input: 'Go on.', previous_response_id: 'resp_1', store: false }
  const at = (seed: string) => `${seed.repeat(40)}@gpt-5`
  const refused = 'previous_response_not_found'

  // Subagents share their parent's route: the one whose seller was set last.
  const subagent = (id: string) => ({ 'x-session-id': id, 'x-parent-session-id': 'main' })
  const { h, ask } = await sameIds(t)
  await ask({ model: at('a'), input: 'Task one.' }, subagent('job-1'))
  await ask({ model: at('b'), input: 'Task two.' }, subagent('job-2'))
  await ask({ model: at('b'), input: 'A side task.', store: false }, subagent('job-3'))
  const sent = h.dispatched.length
  // The first one's seller is not the one its chat is set to, and the third one got no response.
  assert.equal(await ask(goOn, subagent('job-1')), refused)
  assert.equal(await ask(goOn, subagent('job-3')), refused)
  assert.equal(h.dispatched.length, sent)
  assert.equal(await ask(goOn, subagent('job-2')), 'b/openai')
  assert.equal(await ask({ ...goOn, model: 'gpt-5' }, subagent('job-1')), 'a/openai')
  await ask({ model: at('a'), input: 'Another side task.', store: false }, subagent('job-1'))
  assert.equal(await ask(goOn, subagent('job-1')), 'a/openai')
  assert.equal(await ask(goOn, subagent('job-2')), refused)

  // Nor does the buyer's default route, for a client that names no session.
  const anonymous = await sameIds(t)
  await anonymous.ask({ input: 'Task one.' }, {}, 'a')
  const setDefault = (seed: string) => { (anonymous.h.proxy as any)._defaultRoutedModel = at(seed) }
  setDefault('a')
  assert.equal(await anonymous.ask(goOn, {}), 'a/openai')
  await anonymous.ask({ input: 'Task two.' }, {}, 'b')
  for (const seed of ['a', 'b']) {
    setDefault(seed)
    assert.equal(await anonymous.ask(goOn, {}), refused, seed)
    // The request itself may still say it.
    assert.equal(await anonymous.ask({ ...goOn, model: at('a') }, {}), 'a/openai', seed)
  }
})

test('the seller of a stored response is remembered when it streams the answer as one JSON body', async (t) => {
  const answer = { id: 'resp_1', object: 'response', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }] }
  const [json, sse] = [JSON.stringify(answer), `data: ${JSON.stringify({ type: 'response.completed', response: answer })}\n\n`]
  for (const { name, contentType, body, split = 0 } of [
    { name: 'JSON', contentType: 'application/json', body: json },
    { name: 'JSON in two parts', contentType: 'application/json', body: json, split: 20 },
    { name: 'JSON of no type', contentType: undefined, body: json },
    { name: 'events', contentType: 'text/event-stream', body: sse },
  ]) {
    const peers = [sellerOf('a', { openai: { 'gpt-5': { usd: 5 } } })]
    const h = await startHarness(t, peers, { routingPreferences: prefs60 })
    const send = storeResponses(h)
    h.node.sendRequestStream = async (peer, request, callbacks) => {
      h.dispatched.push({ peerId: peer.peerId, headers: request.headers, body: request.body })
      const headers: Record<string, string> = contentType ? { 'content-type': contentType } : {}
      const [start, rest] = [Buffer.from(body.slice(0, split)), Buffer.from(body.slice(split))]
      const stream = callbacks as unknown as RequestStreamCallbacks
      stream.onResponseStart!({ requestId: request.requestId, statusCode: 200, headers, body: start }, { streaming: true })
      stream.onResponseChunk!({ requestId: request.requestId, data: rest, done: false })
      stream.onResponseChunk!({ requestId: request.requestId, data: new Uint8Array(0), done: true })
      return { requestId: request.requestId, statusCode: 200, headers, body: rest }
    }
    const streamed = await send({ input: 'Refactor the payment service.', stream: true }, { 'x-session-id': 'chat-1' })
    assert.deepEqual([streamed.status, (await streamed.text()).includes('resp_1')], [200, true], name)
    peers.push(sellerOf('b', { openai: { 'gpt-5': { usd: 1 } } }))
    await send({ input: 'Go on.', previous_response_id: 'resp_1' }, withPolicy({ sort: 'price' }))
    assert.deepEqual(servedBy(h), ['a/openai', 'a/openai'], name)
  }
})

const PINNED_TURN = { input: [{ role: 'user', content: 'Refactor the payment service.' }, { role: 'assistant', content: 'Done.' }, { role: 'user', content: 'Go on.' }] }
const BUYERS_402 = { statusCode: 402, headers: { 'content-type': 'application/json', 'x-antseed-fault-attribution': 'buyer' }, body: Buffer.from('{"error":"payment_required","code":"insufficient_deposits"}') }

test('a pinned seller\'s provider with a free allowance is not asked for a buyer that could not pay, so nothing is signed for it', async (t) => {
  const allowance = encodeFreeTierCapabilities(
    { base: { maxRequestsPerAddress: 5, maxRequestsPerIp: null, windowMs: 86_400_000, stakersOnly: true }, stakeTiers: [{ minPower: 1_000_000, multiplier: 1 }] },
    'gpt-5',
  )
  const { h, send } = await storedOnA(t, (peers) => {
    peers[0] = { ...sellerOf('a', { openai: { 'gpt-5': { usd: 5 } }, other: { 'gpt-5': { usd: 4 } } }), capabilities: allowance }
  })
  // The buyer's real payment manager: what it signs is what the seller could collect.
  const dataDir = await mkdtemp(join(tmpdir(), 'antseed-free-fallback-'))
  const store = new ChannelStore(dataDir)
  t.after(async () => { store.close(); await rm(dataDir, { recursive: true, force: true }) })
  const wallet = Wallet.createRandom()
  const manager = new BuyerPaymentManager({ peerId: wallet.address.slice(2).toLowerCase() as PeerInfo['peerId'], wallet: new Wallet(wallet.privateKey) }, {
    rpcUrl: 'http://127.0.0.1:1', depositsContractAddress: `0x${'d'.repeat(40)}`, channelsContractAddress: `0x${'c'.repeat(40)}`,
    usdcAddress: `0x${'e'.repeat(40)}`, identityRegistryAddress: `0x${'f'.repeat(40)}`, chainId: 31_337,
    defaultAuthDurationSecs: 3_600, maxPerRequestUsdc: 500_000n, maxReserveAmountUsdc: 1_000_000n, dataDir,
  }, store)
  manager.getBalance = async () => ({ available: 10_000_000n, reserved: 0n })
  manager.setChannelDepositReader(async () => 1_000_000n)
  const signed: string[] = []
  const mux = { sendSpendingAuth: (auth: { cumulativeAmount: string }) => { signed.push(auth.cumulativeAmount) } } as unknown as Parameters<typeof manager.authorizeSpending>[1]
  const answer = h.node.sendRequest
  let channelId: string | null = null
  h.node.sendRequest = async (peer, request, options) => {
    const sent = await answer(peer, request, options)
    if (!channelId) {
      // Right after this refusal another request opens a channel to the seller.
      channelId = await manager.authorizeSpending(peer.peerId, mux, 10_000n, 1_000_000n, { inputUsdPerMillion: 4, outputUsdPerMillion: 4 })
      await manager.handleAuthAck(peer.peerId, { channelId })
      signed.length = 0
      return { ...sent, ...BUYERS_402 }
    }
    // The allowance is used up: the seller serves the request on that channel and bills it, without a 402.
    manager.beginPaidRequest(peer.peerId)
    manager.recordDeliveredResponse(peer.peerId, request.requestId, { costUsdc: 200n })
    manager.endPaidRequest(peer.peerId, request.requestId)
    await manager.handleNeedAuth(peer.peerId, {
      channelId, requestId: request.requestId, lastRequestCost: '200', inputTokens: '30', outputTokens: '20',
      requiredCumulativeAmount: '200', currentAcceptedCumulative: '0', deposit: '1000000',
    }, mux)
    return sent
  }
  const pin = { 'x-antseed-pin-peer': 'a'.repeat(40) }
  const refused = await send(PINNED_TURN, pin)
  assert.deepEqual([refused.status, signed, servedBy(h).slice(1)], [402, [], ['a/openai']])
  assert.match(await refused.text(), /insufficient_deposits/)
  // The client's next request is an ordinary paid one.
  assert.deepEqual([(await send(PINNED_TURN, pin)).status, signed], [200, ['200']])
})

test('when a pinned seller\'s free provider asks for a payment too, the client gets the buyer\'s first 402', async (t) => {
  // How the buyer refuses to pay for what is announced as free, in its own shape and in the client's.
  const refusals = {
    flat: { error: 'payment_negotiation_failed', reason: 'price_mismatch', message: 'Nothing was paid.' },
    shaped: { error: { type: 'payment_negotiation_failed', code: 'payment_negotiation_failed', message: 'Nothing was paid.' } },
  }
  for (const stream of [false, true]) {
    for (const [name, refusal] of Object.entries({ ...refusals, asked: null })) {
      const { h, send } = await storedOnA(t, (peers) => {
        peers[0] = sellerOf('a', { openai: { 'gpt-5': { usd: 5 } }, other: { 'gpt-5': { usd: 0 } } })
      })
      const answer = h.node.sendRequest
      let negotiated = 0
      h.node.sendRequest = async (peer, request, options) => {
        const sent = await answer(peer, request, options)
        if (request.headers['x-antseed-provider'] === 'openai') return { ...sent, ...BUYERS_402 }
        if (refusal) return { ...sent, statusCode: 409, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(refusal)) }
        options?.onPaymentWait?.()
        negotiated += 1
        return sent
      }
      h.node.sendRequestStream = (peer, request, _callbacks, options) => h.node.sendRequest(peer, request, options)
      const response = await send({ ...PINNED_TURN, stream }, { 'x-antseed-pin-peer': 'a'.repeat(40) })
      const label = `${name}, stream ${stream}`
      assert.deepEqual([response.status, servedBy(h).slice(1), negotiated], [402, ['a/openai', 'a/other'], 0], label)
      assert.match(await response.text(), /insufficient_deposits/, label)
      assert.equal(sellerStats(h.proxy, 'a'.repeat(40), 'gpt-5')?.failures ?? 0, 0, label)
    }
  }
})

test('a chat is kept under its gateway key only when the gateway says so, and no seller sees which', async (t) => {
  const h = await startHarness(t, [cheap])
  const ids = () => ((h.proxy as any)._conversations.list() as Array<{ id: string; sessionKey: string }>)
  const send = async (scope: string) => {
    assert.equal((await chat(h, { 'x-session-id': 'chat-1', 'user-agent': 'tool/1', [GATEWAY_KEY_SCOPE_HEADER]: scope })).status, 200)
    assert.equal(h.dispatched.at(-1)!.headers[GATEWAY_KEY_SCOPE_HEADER], undefined)
    assert.equal(h.dispatched.at(-1)!.headers['session_id'], 'chat-1')
  }
  // One the gateway didn't make is refused, not ignored: that would mix the chats of two keys.
  for (const forged of ['key-1', encodeKeyScope('0'.repeat(64), 'key-1'), `${encodeKeyScope(SECRET, 'key-1')}.extra`, '']) {
    const refused = await chat(h, { 'x-session-id': 'chat-1', 'user-agent': 'tool/1', [GATEWAY_KEY_SCOPE_HEADER]: forged })
    assert.deepEqual([refused.status, ((await refused.json()) as { error: { code: string } }).error.code], [401, 'gateway_auth_invalid'], forged)
  }
  assert.equal(h.dispatched.length, 0)
  assert.equal((await chat(h, { 'x-session-id': 'chat-1', 'user-agent': 'tool/1' })).status, 200)
  assert.deepEqual(ids().map(({ id }) => id), ['tool:chat-1'])
  for (const key of ['key-1', 'key-2', 'key-1']) await send(encodeKeyScope(SECRET, key))
  assert.equal(new Set(ids().map(({ id }) => id)).size, 3)
  assert.deepEqual(ids().map(({ sessionKey }) => sessionKey), ['chat-1', 'chat-1', 'chat-1'])
})

test('two gateway keys and a direct call that open alike and get the same answer each go on at their own seller', async (t) => {
  const one = { openai: { 'gpt-5': { usd: 1 } } }
  const h = await startHarness(t, ['a', 'b', 'c'].map((seed) => sellerOf(seed, one)), { routingPreferences: prefs60 })
  const send = storeResponses(h)
  const callers: Array<[seed: string, headers: Record<string, string>]> = [
    ['a', ofKey('key-1')],
    ['b', ofKey('key-2')],
    ['c', {}],
  ]
  for (const [seed, headers] of callers) await send({ input: PINNED_TURN.input.slice(0, 1) }, { ...headers, 'x-antseed-pin-peer': seed.repeat(40) })
  for (const [, headers] of callers) await send(PINNED_TURN, headers)
  assert.deepEqual(servedBy(h), ['a', 'b', 'c', 'a', 'b', 'c'].map((seed) => `${seed}/openai`))
  const sessions = h.dispatched.map((entry) => entry.headers['session_id'])
  assert.equal(new Set(sessions.slice(0, 3)).size, 3)
  assert.deepEqual(sessions.slice(3), sessions.slice(0, 3), 'each keeps its session')
})

const ofKey = (key: string): Record<string, string> => ({ [GATEWAY_KEY_SCOPE_HEADER]: encodeKeyScope(SECRET, key) })

test('a restarted buyer still knows which key got a stored response, and from whom', async (t) => {
  for (const crashed of [false, true]) {
    const peers = ['a', 'b'].map((seed) => sellerOf(seed, { openai: { 'gpt-5': { usd: seed === 'a' ? 5 : 1 } } }))
    const before = await startHarness(t, peers, { routingPreferences: prefs60 })
    const pin = { 'x-antseed-pin-peer': 'a'.repeat(40) }
    assert.equal((await storeResponses(before)({ input: 'Refactor the payment service.' }, { ...ofKey('key-1'), ...pin })).status, 200)
    if (!crashed) await before.proxy.stop()

    const after = await startHarness(t, peers, { routingPreferences: prefs60, dataDir: (before.proxy as any)._stateDir })
    const goOn = async (headers: Record<string, string>) => {
      const sent = after.dispatched.length
      const response = await fetch(`${after.url}/v1/responses`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ model: 'gpt-5', input: 'Go on.', previous_response_id: 'resp_1' }),
      })
      return response.status === 200 ? servedBy(after).slice(sent) : ((await response.json()) as { error: { code: string } }).error.code
    }
    for (const headers of [{}, pin]) {
      assert.deepEqual(await goOn({ ...ofKey('key-1'), ...headers }), ['a/openai'], `crashed ${crashed}, ${JSON.stringify(headers)}`)
      assert.equal(await goOn({ ...ofKey('key-2'), ...headers }), 'previous_response_not_found')
    }
  }
})

test('a stored response whose record is damaged is not found for its key, and no seller is asked', async (t) => {
  const peers = [sellerOf('a', { openai: { 'gpt-5': { usd: 1 } } })]
  for (const owners of ['{}', '[{}]', '{']) {
    for (const pin of [{}, { 'x-antseed-pin-peer': 'a'.repeat(40) }] as Array<Record<string, string>>) {
      const before = await startHarness(t, peers, { routingPreferences: prefs60 })
      assert.equal((await storeResponses(before)({ input: 'Refactor the payment service.' }, ofKey('key-1'))).status, 200)
      await before.proxy.stop()
      const dataDir = (before.proxy as any)._stateDir as string
      const file = new Database(join(dataDir, STORED_RESPONSES_DB_FILE))
      assert.equal(file.prepare('UPDATE stored_responses SET owners = ?').run(owners).changes, 1)
      file.close()

      const after = await startHarness(t, peers, { routingPreferences: prefs60, dataDir })
      const response = await fetch(`${after.url}/v1/responses`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...ofKey('key-1'), ...pin }, body: JSON.stringify({ model: 'gpt-5', input: 'Go on.', previous_response_id: 'resp_1' }),
      })
      const text = await response.text()
      assert.deepEqual([response.status, after.dispatched.length], [400, 0], `${owners} ${JSON.stringify(pin)}: ${text}`)
      const { error } = JSON.parse(text) as { error: Record<string, unknown> }
      assert.deepEqual([error['code'], error['param']], ['previous_response_not_found', 'previous_response_id'])
    }
  }
})

test('a container that an earlier call names is never asked for with a gateway key, and one a tool makes is', async (t) => {
  const seller = sellerOf('a', { openai: { 'gpt-5': { usd: 5 } } })
  const h = await startHarness(t, [seller], { routingPreferences: prefs60 })
  const send = storeResponses(h)
  const call = { type: 'code_interpreter_call', id: 'ci_1', status: 'completed', code: 'print(1)', outputs: null }
  const ask = (item?: object) => ({ input: [{ role: 'user', content: 'Count.' }, ...(item ? [item] : []), { role: 'user', content: 'Again.' }], tools: [{ type: 'code_interpreter', container: { type: 'auto' } }] })
  for (const named of [{ ...call, container_id: 'cntr_1' }, { ...call, container_id: 'cntr_1', container: { type: 'auto' } }]) {
    for (const headers of [{}, { 'x-antseed-pin-peer': seller.peerId }, { session_id: 'chat-1' }] as Array<Record<string, string>>) {
      const before = h.dispatched.length
      const refused = await send(ask(named), { ...headers, ...ofKey('key-1') })
      const { error } = await refused.json() as { error?: Record<string, unknown> }
      assert.deepEqual([refused.status, error?.['code'], error?.['param'], h.dispatched.length], [400, 'unsupported_parameter', 'input', before], JSON.stringify(headers))
      // A direct call has no key to keep apart.
      const direct = await send(ask(named), headers)
      await direct.text()
      assert.deepEqual([direct.status, h.dispatched.length], [200, before + 1], JSON.stringify(headers))
    }
  }
  for (const item of [undefined, call]) {
    const before = h.dispatched.length
    const sent = await send(ask(item), ofKey('key-1'))
    await sent.text()
    assert.deepEqual([sent.status, h.dispatched.length], [200, before + 1])
  }
})

test('a history whose own tools and search results have a field called container_id goes out with a gateway key, and one that names a container does not', async (t) => {
  const h = await startHarness(t, [sellerOf('a', { openai: { 'gpt-5': { usd: 5 } } })], { routingPreferences: prefs60 })
  const send = storeResponses(h)
  const found = (tool: object) => ({ type: 'tool_search_output', call_id: 'call_1', status: 'completed', tools: [tool] })
  const searched = (more: object) => ({ type: 'file_search_call', id: 'fs_1', status: 'completed', queries: ['title'], results: [{ file_id: 'file-1', filename: 'a.txt', score: 1, text: 'Title', ...more }] })
  const parameters = { type: 'object', properties: { container_id: { type: 'string' } }, examples: [{ container_id: 'box-1' }] }
  const environment = { type: 'container_reference', container_id: 'cntr_1' }
  const cases: Array<[name: string, item: object, goesOut: boolean]> = [
    ['a header of an MCP tool', found({ type: 'mcp', server_label: 'files', server_url: 'https://example.com/mcp', headers: { container_id: 'mine' } }), true],
    ['an example of a function', found({ type: 'function', name: 'move', parameters }), true],
    ['an attribute of a search result', searched({ attributes: { container_id: 'warehouse-4' } }), true],
    ['a shell that was found', found({ type: 'shell', environment }), false],
    ['a code interpreter that was found', found({ type: 'code_interpreter', container: 'cntr_1' }), false],
    ['a shell among found tools', found({ type: 'namespace', name: 'box', tools: [{ type: 'function', name: 'move', parameters }, { type: 'shell', environment }] }), false],
    ['a file search that was found', found({ type: 'file_search', vector_store_ids: ['vs_1'] }), false],
    ['a code interpreter call', { type: 'code_interpreter_call', id: 'ci_1', status: 'completed', code: 'print(1)', outputs: null, container_id: 'cntr_1' }, false],
    ['a shell call', { type: 'shell_call', call_id: 'call_1', status: 'completed', action: { commands: ['ls'] }, environment }, false],
    ['a container beside the attributes', searched({ attributes: {}, source: { container_id: 'cntr_1' } }), false],
  ]
  for (const [name, item, goesOut] of cases) {
    const before = h.dispatched.length
    const response = await send({ input: [{ role: 'user', content: 'Count.' }, item, { role: 'user', content: 'Again.' }] }, ofKey('key-1'))
    const { error } = await response.json() as { error?: Record<string, unknown> }
    assert.deepEqual([response.status, error?.['code'], error?.['param'], h.dispatched.length - before], goesOut ? [200, undefined, undefined, 1] : [400, 'unsupported_parameter', 'input', 0], name)
  }
})

test('a stream that comes whole names a stored response only when it ended well', async (t) => {
  const output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }]
  const response = { id: 'resp_1', object: 'response', status: 'completed', store: true, output }
  const started = { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } }
  const text = { type: 'response.output_text.delta', delta: 'Done.' }
  const completed = { type: 'response.completed', response }
  const failure = { type: 'error', error: { type: 'server_error', message: 'upstream failed' } }
  const events = (...list: object[]) => ({ type: 'text/event-stream', body: list.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') })
  const cases: Array<[name: string, reply: { type: string; body: string }, stored: boolean]> = [
    ['completed', events(started, text, completed), true],
    ['incomplete', events(started, text, { type: 'response.incomplete', response: { ...response, status: 'incomplete' } }), true],
    ['an error after some text', events(started, text, failure), false],
    ['no last event', events(started, text), false],
    ['an error after its last event', events(started, text, completed, failure), false],
    ['one JSON object', { type: 'application/json', body: JSON.stringify(response) }, true],
  ]
  for (const [name, reply, stored] of cases) {
    for (const stream of [false, true]) {
      for (const pin of [{ 'x-antseed-pin-peer': 'a'.repeat(40) }, {}] as Array<Record<string, string>>) {
        const h = await startHarness(t, [sellerOf('a', { openai: { 'gpt-5': { usd: 1 } } })], { routingPreferences: prefs60 })
        const answer = h.node.sendRequest
        h.node.sendRequest = async (...args) => ({ ...await answer(...args), headers: { 'content-type': reply.type }, body: Buffer.from(reply.body) })
        // Asked for as a stream too, a seller may send its reply in one piece.
        h.node.sendRequestStream = (peer, request) => h.node.sendRequest(peer, request)
        const send = (body: Record<string, unknown>) => fetch(`${h.url}/v1/responses`, {
          method: 'POST', headers: { 'content-type': 'application/json', ...ofKey('key-1'), ...pin }, body: JSON.stringify({ model: 'gpt-5', ...body }),
        })
        const label = `${name}, stream ${stream}, ${JSON.stringify(pin)}`
        const first = await send({ input: 'Remember this.', stream })
        assert.deepEqual([first.status, await first.text()], [200, reply.body], label)
        const next = await send({ input: 'Go on.', previous_response_id: 'resp_1' })
        const nextBody = await next.text()
        assert.deepEqual([next.status, h.dispatched.length], stored ? [200, 2] : [400, 1], `${label}: ${nextBody}`)
        if (!stored) assert.match(nextBody, /"previous_response_not_found"/, label)
      }
    }
  }
})

test('a stored response with nothing in it goes on for the key that got it, and still counts as no answer', async (t) => {
  const response = { id: 'resp_1', object: 'response', status: 'completed', store: true, output: [] }
  for (const stream of [false, true]) {
    for (const pin of [{ 'x-antseed-pin-peer': 'a'.repeat(40) }, {}] as Array<Record<string, string>>) {
      const h = await startHarness(t, [sellerOf('a', { openai: { 'gpt-5': { usd: 1 } } })], { routingPreferences: prefs60 })
      const answer = h.node.sendRequest
      h.node.sendRequest = async (...args) => ({ ...await answer(...args), body: Buffer.from(JSON.stringify(response)) })
      h.node.sendRequestStream = async (peer, request, callbacks) => {
        const sent = await answer(peer, request)
        const start = { ...sent, headers: { 'content-type': 'text/event-stream' }, body: Buffer.from(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response })}\n\n`) }
        callbacks.onResponseStart!(start, { streaming: true })
        callbacks.onResponseChunk!({ requestId: request.requestId, data: new Uint8Array(0), done: true })
        return start
      }
      const send = (key: string, body: Record<string, unknown>) => fetch(`${h.url}/v1/responses`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...ofKey(key), ...pin }, body: JSON.stringify({ model: 'gpt-5', ...body }),
      })
      const name = `stream ${stream}, ${JSON.stringify(pin)}`
      const first = await send('key-1', { input: 'Remember this.', stream })
      assert.deepEqual([first.status, (await first.text()).includes('resp_1')], [200, true], name)
      // As before, it counts against a seller the buyer picked itself.
      if (!('x-antseed-pin-peer' in pin)) assert.equal(sellerStats(h.proxy, 'a'.repeat(40), 'gpt-5')?.successes ?? 0, 0, name)
      const goOn = { input: 'Go on.', previous_response_id: 'resp_1' }
      const refused = await send('key-2', goOn)
      assert.deepEqual([refused.status, ((await refused.json()) as { error: { code: string } }).error.code, h.dispatched.length], [400, 'previous_response_not_found', 1], name)
      assert.deepEqual([(await send('key-1', goOn)).status, h.dispatched.length], [200, 2], name)
    }
  }
})

test('a stored response longer than 4 MiB, sent as one JSON body, goes on for the key that got it', async (t) => {
  const image = { type: 'image_generation_call', id: 'ig_1', status: 'completed', store: false, result: 'A'.repeat(5 * 1024 * 1024) }
  const message = { type: 'message', id: 'resp_of_no_one', role: 'assistant', content: [{ type: 'output_text', text: 'Done: "id":"resp_of_no_one"}]' }] }
  const output = [image, message]
  const response = { id: 'resp_1', object: 'response', status: 'completed', store: true, output }
  const replies: Array<[name: string, body: string, continued: boolean]> = [
    ['id first', JSON.stringify(response), true],
    ['id last', JSON.stringify({ output, object: 'response', store: true, id: 'resp_1' }), true],
    ['storage not said', JSON.stringify({ output, id: 'resp_1' }), true],
    ['not stored', JSON.stringify({ ...response, store: false }), false],
    ['not stored, said last', JSON.stringify({ id: 'resp_1', output, store: false }), false],
    ['no response', JSON.stringify({ id: 'resp_1', data: output }), false],
    ['cut off', JSON.stringify(response).slice(0, -1), false],
    ['brackets that don\'t match', JSON.stringify(response).replace(/\}\]\}$/, ']]}'), false],
  ]
  for (const [name, body, continued] of replies) {
    // A streamed request can be answered with one JSON body too.
    for (const stream of [false, true]) {
      const h = await startHarness(t, [sellerOf('a', { openai: { 'gpt-5': { usd: 1 } } })], { routingPreferences: prefs60 })
      const answer = h.node.sendRequest
      h.node.sendRequest = async (...args) => ({ ...await answer(...args), body: Buffer.from(body) })
      h.node.sendRequestStream = async (peer, request, callbacks) => {
        const sent = await answer(peer, request)
        const start = { ...sent, headers: { 'content-type': 'application/json' }, body: Buffer.from(body) }
        callbacks.onResponseStart!(start, { streaming: true })
        callbacks.onResponseChunk!({ requestId: request.requestId, data: new Uint8Array(0), done: true })
        return { ...start, body: Buffer.alloc(0) }
      }
      const send = async (key: string, fields: Record<string, unknown>) => {
        const res = await fetch(`${h.url}/v1/responses`, {
          method: 'POST', headers: { 'content-type': 'application/json', ...ofKey(key) }, body: JSON.stringify({ model: 'gpt-5', ...fields }),
        })
        const text = await res.text()
        return res.status === 200 ? text.length : (JSON.parse(text) as { error: { code: string } }).error.code
      }
      const label = `${name}, stream ${stream}`
      assert.equal(await send('key-1', { input: 'Draw the logo.', stream }), body.length, label)
      const goOn = { input: 'Go on.', previous_response_id: 'resp_1' }
      assert.equal(await send('key-1', goOn), continued ? body.length : 'previous_response_not_found', label)
      assert.equal(await send('key-2', goOn), 'previous_response_not_found', label)
      assert.equal(await send('key-1', { ...goOn, previous_response_id: 'resp_of_no_one' }), 'previous_response_not_found', label)
    }
  }
})

/** Seller a, dearer than b, streams `events` and keeps the connection open until `finish`; `next` returns who a key's next turn went to, or the code of the refusal. */
async function openStream(t: TestContext, events: string[], { headers = {} as Record<string, string>, peers = [sellerOf('a', { openai: { 'gpt-5': { usd: 5 } } })], statusCode = 200 } = {}) {
  let finish = (): void => {}
  const finished = new Promise<void>((resolve) => { finish = resolve })
  // Before the harness closes its server, which waits for the stream.
  t.after(() => finish())
  const h = await startHarness(t, peers, { routingPreferences: prefs60 })
  h.node.sendRequestStream = async (peer, request, callbacks) => {
    h.dispatched.push({ peerId: peer.peerId, headers: request.headers, body: request.body })
    const start = { requestId: request.requestId, statusCode, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array(0) }
    callbacks.onResponseStart!(start, { streaming: true })
    for (const event of events) callbacks.onResponseChunk!({ requestId: request.requestId, data: Buffer.from(event), done: false })
    await finished
    callbacks.onResponseChunk!({ requestId: request.requestId, data: new Uint8Array(0), done: true })
    return { ...start, body: Buffer.from(events.join('')) }
  }
  const send = (key: string, body: Record<string, unknown>, more: Record<string, string> = {}) => fetch(`${h.url}/v1/responses`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...ofKey(key), ...more }, body: JSON.stringify({ model: 'gpt-5', ...body }),
  })
  const reader = (await send('key-1', { input: 'Draft the notes.', stream: true }, headers)).body!.getReader()
  for (let left = Buffer.byteLength(events.join('')); left > 0;) left -= (await reader.read()).value!.length
  // A cheaper seller, which a free choice would now pick.
  peers.push(sellerOf('b', { openai: { 'gpt-5': { usd: 1 } } }))
  const next = async (key: string) => {
    const sent = h.dispatched.length
    const response = await send(key, { input: 'Go on.', previous_response_id: 'resp_1' })
    const text = await response.text()
    return response.status === 200 ? servedBy(h).slice(sent).join() : (JSON.parse(text) as { error: { code: string } }).error.code
  }
  const end = async () => {
    finish()
    while (!(await reader.read()).done);
  }
  return { h, next, end }
}

const eventOf = (type: string, response: Record<string, unknown>, named = true) => `${named ? `event: ${type}\n` : ''}data: ${JSON.stringify({ type, response: { id: 'resp_1', object: 'response', ...response } })}\n\n`
const UNKNOWN_RESPONSE = 'previous_response_not_found'

test('a streamed response can be continued as soon as the client sees it end, before the seller closes the stream', async (t) => {
  const created = eventOf('response.created', { status: 'in_progress', output: [] })
  const failure = 'event: error\ndata: {"type":"error","error":{"message":"boom"}}\n\n'
  const cases: Array<[name: string, events: string[], continued: boolean]> = [
    ['completed', [created, eventOf('response.completed', { output: [] })], true],
    ['completed, in one part', [created + eventOf('response.completed', { output: [] })], true],
    ['completed, in small parts', [created, ...eventOf('response.completed', { output: [] }).split(/(?<=,|\n)/)], true],
    ['incomplete', [created, eventOf('response.incomplete', { output: [] })], true],
    ['not stored', [created, eventOf('response.completed', { output: [], store: false })], false],
    ['not ended', [created], false],
    ['failed', [created, eventOf('response.failed', { output: [] })], false],
    ['ended after an error', [created, failure, eventOf('response.completed', { output: [] })], false],
  ]
  for (const [name, events, continued] of cases) {
    for (const pin of [{}, { 'x-antseed-pin-peer': 'a'.repeat(40) }] as Array<Record<string, string>>) {
      const label = `${name}, ${JSON.stringify(pin)}`
      const { h, next, end } = await openStream(t, events, { headers: pin })
      const record = t.mock.method((h.proxy as any)._storedResponses, 'record')
      assert.equal(await next('key-2'), UNKNOWN_RESPONSE, label)
      assert.equal(await next('key-1'), continued ? 'a/openai' : UNKNOWN_RESPONSE, label)
      assert.equal(await next('key-2'), UNKNOWN_RESPONSE, label)
      await end()
      // What was remembered early is not written again.
      if (continued) assert.equal(record.mock.calls.filter((call: { arguments: unknown[] }) => call.arguments[2] === 'resp_1').length, 0, label)
    }
  }
})

test('the provider that stored a response is known before its stream closes, and a refused stream stores none', async (t) => {
  const events = [eventOf('response.created', { output: [] }), eventOf('response.completed', { output: [] })]
  const both = { openai: { 'gpt-5': { usd: 5 } }, other: { 'gpt-5': { usd: 1 } } }
  for (const pin of [{}, { 'x-antseed-pin-peer': 'a'.repeat(40) }] as Array<Record<string, string>>) {
    const { next, end } = await openStream(t, events, { peers: [sellerOf('a', both)], headers: { 'x-antseed-provider': 'openai', ...pin } })
    assert.equal(await next('key-1'), 'a/openai', JSON.stringify(pin))
    await end()
  }
  const { next, end } = await openStream(t, events, { statusCode: 400, headers: { 'x-antseed-pin-peer': 'a'.repeat(40) } })
  assert.equal(await next('key-1'), UNKNOWN_RESPONSE)
  await end()
  assert.equal(await next('key-1'), UNKNOWN_RESPONSE)
})

test('a streamed response whose last event is longer than 4 MiB goes on for the key that got it', async (t) => {
  const image = { type: 'image_generation_call', id: 'ig_1', status: 'completed', store: false, result: 'A'.repeat(5 * 1024 * 1024) }
  const output = [image, { type: 'message', id: 'resp_of_no_one', role: 'assistant', content: [{ type: 'output_text', text: '"store":false}]}' }] }]
  for (const named of [true, false]) {
    const created = eventOf('response.created', { status: 'in_progress', output: [] }, named)
    const long = eventOf('response.completed', { output, store: true }, named)
    const cases: Array<[name: string, end: string, continued: boolean]> = [
      ['stored', long, true],
      ['storage not said', eventOf('response.completed', { output }, named), true],
      ['incomplete', eventOf('response.incomplete', { output, store: true }, named), true],
      ['not stored', eventOf('response.completed', { output, store: false }, named), false],
      ['stored, then not', long.replace(/"store":true\}\}/, '"store":true,"store":false}}'), false],
      ['cut off', long.replace(/\}\n\n$/, '\n\n'), false],
      ['brackets that don\'t match', long.replace('}],"store"', '}},"store"'), false],
      ['no response in it', long.replace('"response":{', '"other":{'), false],
    ]
    for (const [name, last, continued] of cases) {
      const label = `${name}, ${named ? 'named' : 'unnamed'}`
      assert.ok(last !== long || name === 'stored', label)
      const { next, end } = await openStream(t, [created, last])
      const expected = continued ? 'a/openai' : UNKNOWN_RESPONSE
      assert.equal(await next('key-1'), expected, `${label}, before the stream closes`)
      await end()
      assert.equal(await next('key-1'), expected, label)
      assert.equal(await next('key-2'), UNKNOWN_RESPONSE, label)
    }
  }
})

test('a failure longer than 4 MiB in a stream leaves no response to continue', async (t) => {
  const output = [{ type: 'image_generation_call', id: 'ig_1', status: 'completed', result: 'A'.repeat(4 * 1024 * 1024 + 1) }]
  const response = { id: 'resp_1', object: 'response' }
  const frame = (event: Record<string, unknown>) => `data: ${JSON.stringify(event)}\n\n`
  const completed = eventOf('response.completed', { output: [] })
  const cases: Array<[name: string, events: string[], continued: boolean]> = [
    ['a failed response', [frame({ type: 'response.failed', response: { ...response, output } }), completed], false],
    ['a named failed response', [eventOf('response.failed', { output }), completed], false],
    ['an error', [frame({ type: 'error', message: 'boom', output }), completed], false],
    ['an error of no type', [frame({ output, error: { message: 'boom' } }), completed], false],
    ['a completed response with an error', [frame({ type: 'response.completed', response: { ...response, output }, error: { message: 'boom' } })], false],
    ['no failure', [frame({ type: 'response.completed', response: { ...response, error: null, output }, error: null })], true],
  ]
  const record = t.mock.method(StoredResponses.prototype, 'record')
  const written = () => record.mock.calls.filter((call) => call.arguments[2] === 'resp_1').length
  for (const [name, events, continued] of cases) {
    // In one part, and each event in its own.
    for (const parts of [[events.join('')], events]) {
      const before = written()
      const { next, end } = await openStream(t, parts)
      const label = `${name}, ${parts.length} part(s)`
      assert.equal(written() - before, continued ? 1 : 0, label)
      const expected = continued ? 'a/openai' : UNKNOWN_RESPONSE
      assert.equal(await next('key-1'), expected, `${label}, before the stream closes`)
      await end()
      assert.equal(await next('key-1'), expected, label)
      if (!continued) assert.equal(written(), before, label)
    }
  }
})

test('a response its stream first says is not stored has none to continue, also when that event is longer than 4 MiB', async (t) => {
  for (const padding of [4 * 1024 * 1024 + 1_024, 0]) {
    for (const [store, continued] of [[false, false], [true, true]] as const) {
      const events = [eventOf('response.created', { store, output: [], instructions: 'A'.repeat(padding) }), eventOf('response.completed', { output: [] })]
      const { next, end } = await openStream(t, events)
      const label = `store ${store}, ${padding} more`
      const expected = continued ? 'a/openai' : UNKNOWN_RESPONSE
      assert.equal(await next('key-1'), expected, `${label}, before the stream closes`)
      await end()
      assert.equal(await next('key-1'), expected, label)
    }
  }
})

test('a response that fails after its end, or ends with an error, has none to continue, however the stream is cut into parts', async (t) => {
  const completed = eventOf('response.completed', { output: [], error: null })
  const boom = { code: 'server_error', message: 'boom' }
  const cases: Array<[name: string, events: string[], continued: boolean]> = [
    ['an error after the end', [completed, 'event: error\ndata: {"type":"error","message":"boom"}\n\n'], false],
    ['an unnamed error after the end', [completed, 'data: {"type":"error","message":"boom"}\n\n'], false],
    ['a failed response after the end', [completed, eventOf('response.failed', { output: [], error: boom })], false],
    ['an end with an error', [eventOf('response.completed', { output: [], error: boom })], false],
    ['an end that takes back the storage', [completed, eventOf('response.completed', { output: [], store: false })], false],
    ['nothing after the end', [completed, ': bye\n\n'], true],
  ]
  for (const [name, events, continued] of cases) {
    for (const parts of [[events.join('')], events, events.join('').split(/(?<=,|\n)/)]) {
      for (const pin of [{}, { 'x-antseed-pin-peer': 'a'.repeat(40) }] as Array<Record<string, string>>) {
        const label = `${name}, ${parts.length} part(s), ${JSON.stringify(pin)}`
        const { next, end } = await openStream(t, parts, { headers: pin })
        const expected = continued ? 'a/openai' : UNKNOWN_RESPONSE
        assert.equal(await next('key-1'), expected, `${label}, before the stream closes`)
        await end()
        assert.equal(await next('key-1'), expected, label)
      }
    }
  }
  // An error with no blank line after it is only known once the stream closes.
  const { next, end } = await openStream(t, [completed, 'data: {"type":"error","message":"boom"}\n'])
  await end()
  assert.equal(await next('key-1'), UNKNOWN_RESPONSE)
})

test('a stored response id that several providers gave goes to the one the request names, and to none when it names no single one', async (t) => {
  const both = { openai: { 'gpt-5': { usd: 5 } }, other: { 'gpt-5': { usd: 1 } } }
  const h = await startHarness(t, [sellerOf('a', both), sellerOf('b', both)], { routingPreferences: prefs60 })
  const node = h.node
  const dispatch = node.sendRequest
  // Every upstream numbers its own responses.
  node.sendRequest = async (peer, request, options) => {
    const { previous_response_id: named } = JSON.parse(Buffer.from(request.body).toString()) as { previous_response_id?: string }
    return { ...await dispatch(peer, request, options), body: Buffer.from(JSON.stringify({
      id: named ? 'resp_2' : 'resp_1', object: 'response', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }],
    })) }
  }
  const on = (seed: string | null, provider?: string): Record<string, string> => ({ ...(seed ? { 'x-antseed-pin-peer': seed.repeat(40) } : {}), ...(provider ? { 'x-antseed-provider': provider } : {}) })
  const send = (body: Record<string, unknown>, headers: Record<string, string>) => fetch(`${h.url}/v1/responses`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ model: 'gpt-5', ...body }),
  })
  const goOn = async (headers: Record<string, string>) => {
    const sent = h.dispatched.length
    const response = await send({ input: 'Go on.', previous_response_id: 'resp_1' }, headers)
    if (response.status === 200) return servedBy(h).slice(sent)
    const { error } = await response.json() as { error: { code: string; message: string } }
    assert.equal(h.dispatched.length, sent, 'nobody is asked')
    return `${response.status} ${error.code}: ${/^Several providers/.test(error.message) ? 'several' : /pinned to another seller|names another provider/.exec(error.message)?.[0]}`
  }
  const several = '400 previous_response_not_found: several'

  await send({ input: 'Refactor the payment service.' }, on('a', 'openai'))
  await send({ input: 'Write the release notes.' }, on('b', 'openai'))
  assert.deepEqual(await goOn(on('a')), ['a/openai'])
  assert.deepEqual(await goOn(on('b')), ['b/openai'])
  assert.equal(await goOn({}), several)
  assert.equal(await goOn(on(null, 'openai')), several)
  assert.equal(await goOn(on('c')), '400 previous_response_not_found: pinned to another seller')
  assert.equal(await goOn(on('a', 'other')), '400 previous_response_not_found: names another provider')

  // Two providers of one seller: its pin alone doesn't tell them apart.
  await send({ input: 'Fix the tests.' }, on('a', 'other'))
  assert.equal(await goOn(on('a')), several)
  assert.deepEqual(await goOn(on('a', 'openai')), ['a/openai'])
  assert.deepEqual(await goOn(on('a', 'other')), ['a/other'])
  assert.deepEqual(await goOn(on(null, 'other')), ['a/other'])
  assert.deepEqual(await goOn(on('b')), ['b/openai'])
})

test('the seller of a known stored response is looked up by its id when the peer list misses it', async (t) => {
  const holder = sellerOf('a', { openai: { 'gpt-5': { usd: 5 } }, other: { 'gpt-5': { usd: 1 } } })
  const elsewhere = sellerOf('b', { openai: { 'gpt-5': { usd: 1 } } })
  const unrelated = sellerOf('b', { openai: { 'kimi-k3': { usd: 1 } } })
  const cases: Array<{ name: string; list: PeerInfo[]; found: PeerInfo | null; headers?: Record<string, string>; status?: number }> = [
    { name: 'another seller of the model', list: [elsewhere], found: holder },
    { name: 'no other seller of the model', list: [unrelated], found: holder },
    { name: 'an empty list', list: [], found: holder },
    { name: 'under a policy that allows it', list: [elsewhere], found: holder, headers: withPolicy({ sort: 'price' }) },
    { name: 'under a policy that blocks it', list: [elsewhere], found: holder, headers: withPolicy({ blockedPeerIds: [holder.peerId] }), status: 400 },
    { name: 'without its provider', list: [elsewhere], found: sellerOf('a', { other: { 'gpt-5': { usd: 1 } } }), status: 400 },
    { name: 'on Chat Completions only', list: [elsewhere], found: sellerOf('a', { openai: { 'gpt-5': { usd: 5, protocol: 'openai-chat-completions' } } }), status: 400 },
    { name: 'not found', list: [elsewhere], found: null, status: 400 },
  ]
  for (const { name, list, found, headers, status = 200 } of cases) {
    const { h, goOn } = await storedOnA(t, (peers) => { peers.splice(0, peers.length, ...list) })
    const lookedUp: string[] = []
    h.node.findPeer = async (peerId: string) => { lookedUp.push(peerId); return found && { ...found } }
    assert.equal((await goOn(headers)).status, status, name)
    assert.deepEqual(lookedUp, [holder.peerId], name)
    assert.deepEqual(servedBy(h).slice(1), status === 200 ? ['a/openai'] : [], name)
  }
  // Nobody else is looked up.
  const { h, send } = await storedOnA(t, (peers) => { peers.splice(0, 1, elsewhere) })
  h.node.findPeer = async () => assert.fail('not a stored response')
  assert.equal((await send({ input: 'Hi' })).status, 200)
})

test('model_not_found moves to the next seller with or without a gateway policy', async (t) => {
  const stale = makePeer('a', { input: 1, output: 1, trust: 95 })
  const serving = makePeer('b', { input: 2, output: 2, trust: 90 })
  const h = await startHarness(t, [stale, serving])
  ;(h.proxy as any)._refreshPeersNow = async () => {}
  h.node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    h.dispatched.push({ peerId: peer.peerId, headers: request.headers })
    const notServed = peer.peerId === stale.peerId
    return {
      requestId: request.requestId,
      statusCode: notServed ? 400 : 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify(notServed
        ? { error: { message: 'Service "gpt-5" is not served by this peer.', type: 'invalid_request_error', code: 'model_not_found' } }
        : {})),
    }
  }
  const viaGateway = await chat(h, withPolicy({ sort: 'trust' }))
  assert.equal(viaGateway.status, 200)
  assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [stale.peerId, serving.peerId])

  h.dispatched.length = 0
  const plain = await chat(h)
  assert.equal(plain.status, 200)
  assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [stale.peerId, serving.peerId])
})

test('a seller that answers with an error does not become the chat\'s route', async (t) => {
  const h = await startHarness(t, [cheap])
  h.node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    h.dispatched.push({ peerId: peer.peerId, headers: request.headers })
    return {
      requestId: request.requestId, statusCode: 400,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{"error":{"message":"bad request","type":"invalid_request_error"}}'),
    }
  }
  const res = await chat(h, { 'x-antseed-chat-session-id': 'thread-err' })
  assert.equal(res.status, 400)
  assert.equal((h.proxy as any)._conversations.get('antseed-chat:thread-err')?.pinnedModel ?? null, null)
})

function makeRoutingPeer(seed: string, rankingPriceUsd = 0.001, tokenPriceUsd = 0): PeerInfo {
  const unitModel = { version: 1 as const, components: [{ unit: 'completed_requests' as const, priceUsd: rankingPriceUsd }] }
  return {
    peerId: seed.repeat(40) as PeerInfo['peerId'],
    lastSeen: Date.now(),
    providers: ['alpha'],
    onChainReputationScore: 90,
    providerPricing: { alpha: { defaults: { inputUsdPerMillion: tokenPriceUsd, outputUsdPerMillion: tokenPriceUsd } } },
    providerServiceApiProtocols: { alpha: { services: { 'alpha-route': ['irp-suggest'] } } },
    providerServiceUnitBillingModels: { alpha: { services: { 'alpha-route': { 'irp-suggest': unitModel } } } },
    metadata: {
      peerId: seed.repeat(40), version: 12, timestamp: Date.now(), signature: '', region: 'test',
      providers: [{ provider: 'alpha', services: ['alpha-route'], maxConcurrency: 1, currentLoad: 0,
        defaultPricing: { inputUsdPerMillion: tokenPriceUsd, outputUsdPerMillion: tokenPriceUsd },
        serviceApiProtocols: { 'alpha-route': ['irp-suggest'] },
        serviceUnitBillingModels: { 'alpha-route': { 'irp-suggest': unitModel } },
      }],
    } as unknown as NonNullable<PeerInfo['metadata']>,
  }
}

function routerClient(recommend: PeerInfo, contexts: Array<{ options?: Record<string, unknown>; candidates: Array<{ peerId?: string }> }> = []) {
  return {
    listModels: async () => [{ id: 'gpt-5' }],
    async selectRoute(_request: SerializedHttpRequest, _peers: PeerInfo[], context: any) {
      // Mirror ModelRoutingClient's exact (peerId, provider, serviceId) target check.
      const peer = _peers.find((candidate) => candidate.peerId === context.routingService.peerId)
      const provider = peer?.metadata?.providers?.find(
        (entry) => entry.provider === context.routingService.provider && entry.services.includes(context.routingService.serviceId),
      )
      if (!peer || !provider) throw new Error('Selected routing service is not advertised by the selected peer')
      contexts.push(context)
      // Pay for the ranking through the buyer's send path, as the real client does.
      await context.sendRequest(peer,
        { requestId: `rank-${contexts.length}`, method: 'POST', path: '/v1/routing/rank', headers: {}, body: new Uint8Array() })
      const routes = [{ serviceId: 'gpt-5', peerId: recommend.peerId, provider: 'openai' }]
      assert.equal(context.acceptRecommendations(routes), true)
      return routes
    },
  }
}

test('a pinned routing service ranks only the sellers the key policy allows and is paid by the key identity', async (t) => {
  const router = makeRoutingPeer('d')
  const contexts: Array<{ options?: Record<string, unknown>; candidates: Array<{ peerId?: string }> }> = []
  const h = await startHarness(t, [cheap, pricey, router], { modelRoutingClient: routerClient(cheap, contexts) as any })
  ;(h.proxy as any)._buyerIdentities = { ensure: async (name: string) => name === 'team-a' }
  const res = await fetch(`${h.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...withPolicy({ blockedPeerIds: [pricey.peerId] }), [BUYER_IDENTITY_HEADER]: 'team-a' },
    body: JSON.stringify({ model: `${router.peerId}@alpha-route`, messages: [{ role: 'user', content: 'Hello' }], routing: { cost_quality_tradeoff: 8 } }),
  })
  assert.equal(res.status, 200, await res.text())
  assert.equal(contexts.length, 1)
  assert.equal(contexts[0]!.options?.cost_quality_tradeoff, 8)
  assert.deepEqual(contexts[0]!.candidates.map((candidate) => candidate.peerId), [cheap.peerId])
  assert.deepEqual(h.dispatched.map((entry) => [entry.peerId, entry.buyerIdentity]), [[router.peerId, 'team-a'], [cheap.peerId, 'team-a']])
})

test('under requireTee a routing service gets the conversation only after its own TEE check passes, on the attested connection', async (t) => {
  const router = { ...makeRoutingPeer('d'), capabilities: ['verifier.antseed-verifier'] }
  const tee = makePeer('c', { input: 5, output: 5, trust: 50, capabilities: ['verifier.antseed-verifier'] })
  const contexts: Array<{ options?: Record<string, unknown>; candidates: Array<{ peerId?: string }> }> = []
  const h = await startHarness(t, [tee, router], { modelRoutingClient: routerClient(tee, contexts) as any, verifier: { require: false } })
  const policy = withPolicy({ requireTee: true })

  stubTeeAttestation(h, [tee.peerId])
  const refused = await chat(h, policy, `${router.peerId}@alpha-route`)
  assert.equal(refused.status, 502)
  assert.match(await refused.text(), /Routing service failed its TEE check/)
  assert.equal(contexts.length, 0)
  assert.equal(h.dispatched.length, 0)

  stubTeeAttestation(h, [tee.peerId, router.peerId])
  assert.equal((await chat(h, policy, `${router.peerId}@alpha-route`)).status, 200)
  assert.deepEqual(h.dispatched.map((entry) => [entry.peerId, entry.channelBinding]), [[router.peerId, 'c'.repeat(64)], [tee.peerId, 'c'.repeat(64)]])
})

test('a pinned routing service the key policy blocks is refused before any ranking is bought', async (t) => {
  const router = makeRoutingPeer('d')
  const contexts: Array<{ options?: Record<string, unknown>; candidates: Array<{ peerId?: string }> }> = []
  const h = await startHarness(t, [cheap, router], { modelRoutingClient: routerClient(cheap, contexts) as any })
  const res = await chat(h, withPolicy({ blockedPeerIds: [router.peerId] }), `${router.peerId}@alpha-route`)
  assert.equal(res.status, 403)
  assert.equal(((await res.json()) as any).error.code, 'peer_not_allowed')
  assert.equal(contexts.length, 0)
  assert.equal(h.dispatched.length, 0)
})

test('a pinned routing service is held to the key policy\'s seller rules and model allow list, but not its token price caps', async (t) => {
  const router = makeRoutingPeer('d')
  const contexts: Array<{ options?: Record<string, unknown>; candidates: Array<{ peerId?: string }> }> = []
  const h = await startHarness(t, [cheap, router], { modelRoutingClient: routerClient(cheap, contexts) as any })
  const model = `${router.peerId}@alpha-route`

  const lowTrust = await chat(h, withPolicy({ minReputation: 95 }), model)
  assert.equal(lowTrust.status, 403)
  const lowTrustError = ((await lowTrust.json()) as any).error
  assert.equal(lowTrustError.code, 'peer_not_allowed')
  assert.match(lowTrustError.message, /reputation 90 below 95/)

  const notAllowed = await chat(h, withPolicy({ allowedModels: ['gpt-5'] }), model)
  assert.equal(notAllowed.status, 403)
  assert.equal(((await notAllowed.json()) as any).error.code, 'model_not_allowed')
  assert.equal(contexts.length, 0)
  assert.equal(h.dispatched.length, 0)

  const tee = await chat(h, withPolicy({ requireTee: true }), model)
  assert.equal(tee.status, 403)
  assert.match(((await tee.json()) as any).error.message, /no TEE/)
  assert.equal(contexts.length, 0)

  const capped = await chat(h, withPolicy({ maxInputUsdPerMillion: 5, maxOutputUsdPerMillion: 5 }), model)
  assert.equal(capped.status, 200, await capped.text())
  assert.equal(contexts.length, 1)
})

test('under free-only price caps a paid routing service is refused before any ranking is bought; a free one still ranks', async (t) => {
  const free = makePeer('e', { input: 0, output: 0, trust: 70 })
  const paidRouter = makeRoutingPeer('d')
  const tokenPricedRouter = makeRoutingPeer('b', 0, 2)
  const freeRouter = makeRoutingPeer('c', 0)
  const contexts: Array<{ options?: Record<string, unknown>; candidates: Array<{ peerId?: string }> }> = []
  const h = await startHarness(t, [free, cheap, paidRouter, tokenPricedRouter, freeRouter], { modelRoutingClient: routerClient(free, contexts) as any })

  for (const router of [paidRouter, tokenPricedRouter]) {
    const refused = await chat(h, withPolicy(FREE_ONLY_PRICE_CAPS), `${router.peerId}@alpha-route`)
    assert.equal(refused.status, 403)
    const error = ((await refused.json()) as any).error
    assert.equal(error.code, 'peer_not_allowed')
    assert.match(error.message, /ranking/)
  }
  assert.equal(contexts.length, 0)
  assert.equal(h.dispatched.length, 0)

  // Saved default router ("model": "antseed") is also refused when paid or unknown, and ranks when free.
  const saveRoute = (routerPeer: PeerInfo, provider = 'alpha') => fetch(`${h.url}/_antseed/route`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ router: { service: { peerId: routerPeer.peerId, provider, serviceId: 'alpha-route' } } }),
  })
  assert.equal((await saveRoute(paidRouter)).status, 200)
  const savedPaid = await chat(h, withPolicy(FREE_ONLY_PRICE_CAPS), 'antseed')
  assert.equal(savedPaid.status, 403)
  assert.equal(((await savedPaid.json()) as any).error.code, 'peer_not_allowed')
  assert.equal(contexts.length, 0)

  const unknownRouter = makeRoutingPeer('9', 0)
  assert.equal((await saveRoute(unknownRouter)).status, 200)
  const savedUnknown = await chat(h, withPolicy(FREE_ONLY_PRICE_CAPS), 'antseed')
  assert.equal(savedUnknown.status, 403)
  assert.match(((await savedUnknown.json()) as any).error.message, /ranking price unknown/)
  assert.equal(contexts.length, 0)

  // A routing service the policy cannot pay is not listed either.
  const routers = await fetch(`${h.url}/v1/models?type=router`, { headers: withPolicy({ ...FREE_ONLY_PRICE_CAPS, allowedModels: ['alpha-route', 'gpt-5'] }) })
  const listed = ((await routers.json()) as any).data as Array<{ peers: Array<{ peerId: string }> }>
  assert.deepEqual(listed.flatMap((entry) => entry.peers.map((peer) => peer.peerId)), [freeRouter.peerId])

  assert.equal((await saveRoute(freeRouter)).status, 200)
  const savedFree = await chat(h, withPolicy(FREE_ONLY_PRICE_CAPS), 'antseed')
  assert.equal(savedFree.status, 200, await savedFree.text())
  const ranked = await chat(h, withPolicy(FREE_ONLY_PRICE_CAPS), `${freeRouter.peerId}@alpha-route`)
  assert.equal(ranked.status, 200, await ranked.text())
  assert.equal(contexts.length, 2)
  assert.deepEqual(contexts[0]!.candidates.map((candidate) => candidate.peerId), [free.peerId])
  assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [freeRouter.peerId, free.peerId, freeRouter.peerId, free.peerId])
})

/** A seller of the image service `img-model` at `perImage` USD per image and `perMillionTokens` USD per million tokens. */
function makeImagePeer(seed: string, perImage: number, perMillionTokens: number, extraComponents: UnitBillingComponentV1[] = []): PeerInfo {
  return {
    peerId: seed.repeat(40) as PeerInfo['peerId'],
    lastSeen: Date.now(),
    providers: ['openai'],
    onChainReputationScore: 80,
    displayName: `Test image seller ${seed}`,
    providerPricing: { openai: { defaults: { inputUsdPerMillion: perMillionTokens, outputUsdPerMillion: perMillionTokens } } },
    providerServiceApiProtocols: { openai: { services: { 'img-model': ['openai-images'] } } },
    providerServiceUnitBillingModels: { openai: { services: { 'img-model': {
      'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: perImage }, ...extraComponents] },
    } } } },
  }
}

function draw(h: Harness, headers: Record<string, string> = {}, model = 'img-model'): Promise<Response> {
  return fetch(`${h.url}/v1/images/generations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ model, prompt: 'An ant' }),
  })
}

test('under free-only price caps paid sellers are refused on every path and free ones serve', async (t) => {
  const freeText = makePeer('e', { input: 0, output: 0, trust: 60 })
  const paidText = makePeer('a', { input: 1, output: 1, trust: 95 })
  const policy = withPolicy(FREE_ONLY_PRICE_CAPS)

  // Text: automatic routing skips the more trusted paid seller; pinning it is refused.
  const text = await startHarness(t, [paidText, freeText])
  assert.equal((await chat(text, withPolicy({ ...FREE_ONLY_PRICE_CAPS, sort: 'trust' }))).status, 200)
  const pinnedText = await chat(text, { ...policy, 'x-antseed-pin-peer': paidText.peerId })
  assert.equal(pinnedText.status, 403)
  assert.equal(((await pinnedText.json()) as any).error.code, 'peer_not_allowed')
  assert.equal((await chat(text, policy, `${paidText.peerId}@gpt-5`)).status, 403)
  assert.equal((await chat(text, policy, `${freeText.peerId}@gpt-5`)).status, 200)
  assert.deepEqual(text.dispatched.map((entry) => entry.peerId), [freeText.peerId, freeText.peerId])

  // Images: a seller is free only when its image price, any other unit component, and its tokens all cost nothing (known $0).
  const paidImage = makeImagePeer('a', 0.04, 0)
  const tokenBilled = makeImagePeer('b', 0, 5)
  const extraUnitBilled = makeImagePeer('c', 0, 0, [{ unit: 'input_characters', priceUsd: 0.02 }])
  const unknownTokenImage: PeerInfo = {
    ...makeImagePeer('d', 0, 0),
    providerPricing: undefined,
  }
  const freeImage = makeImagePeer('e', 0, 0)
  const images = await startHarness(t, [paidImage, tokenBilled, extraUnitBilled, unknownTokenImage, freeImage])
  assert.equal((await draw(images, withPolicy({ ...FREE_ONLY_PRICE_CAPS, sort: 'trust' }))).status, 200)
  for (const seller of [paidImage, tokenBilled, extraUnitBilled, unknownTokenImage]) {
    const pinned = await draw(images, { ...policy, 'x-antseed-pin-peer': seller.peerId })
    assert.equal(pinned.status, 403, `pinned ${seller.displayName}`)
    assert.equal(((await pinned.json()) as any).error.code, 'peer_not_allowed')
  }
  assert.equal((await draw(images, policy, `${freeImage.peerId}@img-model`)).status, 200)
  assert.deepEqual(images.dispatched.map((entry) => entry.peerId), [freeImage.peerId, freeImage.peerId])

  // Multi-protocol service at $0 chat tokens with a paid speech unit model:
  // paid speech is refused while free chat (direct AND router discovery + ranking) succeeds in BOTH protocol announcement orders.
  for (const protocols of [
    ['openai-chat-completions', 'openai-audio-speech'] as const,
    ['openai-audio-speech', 'openai-chat-completions'] as const,
  ]) {
    const multiProtoPaid: PeerInfo = {
      peerId: '7'.repeat(40) as PeerInfo['peerId'],
      lastSeen: Date.now(),
      providers: ['openai'],
      onChainReputationScore: 95,
      displayName: 'Test multi-protocol paid',
      providerPricing: { openai: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } },
      providerServiceApiProtocols: { openai: { services: { 'tts-model': [...protocols] } } },
      providerServiceUnitBillingModels: { openai: { services: { 'tts-model': {
        'openai-audio-speech': { version: 1, components: [{ unit: 'input_characters', priceUsd: 0.00003 }] },
      } } } },
    }
    const freeRouter = makeRoutingPeer('c', 0)
    const rankedCandidates: string[][] = []
    const multi = await startHarness(t, [multiProtoPaid, freeRouter], {
      modelRoutingClient: {
        listModels: async () => [{ id: 'tts-model' }],
        async selectRoute(_request: SerializedHttpRequest, _peers: PeerInfo[], context: any) {
          rankedCandidates.push(context.candidates.map((candidate: { serviceId: string }) => candidate.serviceId))
          await context.sendRequest(
            freeRouter,
            { requestId: `rank-multi-${rankedCandidates.length}`, method: 'POST', path: '/v1/routing/rank', headers: {}, body: new Uint8Array() },
          )
          const routes = [{ serviceId: 'tts-model', peerId: multiProtoPaid.peerId, provider: 'openai' }]
          assert.equal(context.acceptRecommendations(routes), true)
          return routes
        },
      } as any,
    })
    assert.equal((await speak(multi, { ...policy, 'x-antseed-pin-peer': multiProtoPaid.peerId })).status, 403, protocols.join(','))
    assert.equal((await speak(multi, policy)).status, 502, protocols.join(','))
    assert.equal((await chat(multi, { ...policy, 'x-antseed-pin-peer': multiProtoPaid.peerId }, 'tts-model')).status, 200, protocols.join(','))
    assert.equal((await chat(multi, policy, 'tts-model')).status, 200, protocols.join(','))
    assert.deepEqual(multi.dispatched.map((entry) => entry.peerId), [multiProtoPaid.peerId, multiProtoPaid.peerId])
    // A service with free chat and paid speech must never appear in the free-only speech catalog,
    // and its /v1/models entry must advertise only its free chat protocol (never paid speech).
    const speechCatalog = await fetch(`${multi.url}/v1/models?type=speech`, { headers: policy })
    assert.equal(speechCatalog.status, 200)
    assert.deepEqual(((await speechCatalog.json()) as { data: unknown[] }).data, [], protocols.join(','))
    const allCatalog = await fetch(`${multi.url}/v1/models`, { headers: policy })
    assert.equal(allCatalog.status, 200)
    const listedModels = ((await allCatalog.json()) as { data: Array<{ id: string; type: string; supported_protocols: string[] }> }).data
    assert.equal(listedModels.length, 1, protocols.join(','))
    assert.equal(listedModels[0]!.id, 'tts-model', protocols.join(','))
    assert.equal(listedModels[0]!.type, 'text', protocols.join(','))
    assert.deepEqual(listedModels[0]!.supported_protocols, ['openai-chat-completions'], protocols.join(','))
    // Router discovery AND ranking agree in BOTH protocol orders.
    const routerCatalog = await fetch(`${multi.url}/v1/models?type=router`, { headers: policy })
    assert.equal(routerCatalog.status, 200)
    const routerPeers = ((await routerCatalog.json()) as { data: Array<{ peers: Array<{ models: string[] | null }> }> }).data[0]!.peers
    assert.deepEqual(routerPeers[0]!.models, ['tts-model'], protocols.join(','))
    const routedChat = await chat(multi, policy, `${freeRouter.peerId}@alpha-route`)
    assert.equal(routedChat.status, 200, `${protocols.join(',')}: ${await routedChat.text()}`)
    assert.deepEqual(rankedCandidates, [['tts-model']], protocols.join(','))
  }

  // Speech: verified zero-cost speech (with $0 unit model OR omitted unit model + $0 tokens) serves;
  // paid speech or speech with non-zero token pricing is refused.
  const paidSpeech = makeSpeechPeer('a', 0.00003, 95)
  const tokenPricedSpeech: PeerInfo = {
    ...makeSpeechPeer('b', 0, 90),
    providerPricing: { openai: { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 5 } } },
  }
  const omittedUnitSpeech: PeerInfo = {
    ...makeSpeechPeer('f', 0, 50),
    providerServiceUnitBillingModels: undefined,
  }
  const speech = await startHarness(t, [paidSpeech, tokenPricedSpeech, freeSpeech, omittedUnitSpeech])
  assert.equal((await speak(speech, withPolicy({ ...FREE_ONLY_PRICE_CAPS, sort: 'trust' }))).status, 200)
  for (const seller of [paidSpeech, tokenPricedSpeech]) {
    const pinned = await speak(speech, { ...policy, 'x-antseed-pin-peer': seller.peerId })
    assert.equal(pinned.status, 403, `pinned ${seller.displayName}`)
    assert.equal(((await pinned.json()) as any).error.code, 'peer_not_allowed')
  }
  assert.equal((await speak(speech, { ...policy, 'x-antseed-pin-peer': freeSpeech.peerId })).status, 200)
  assert.equal((await speak(speech, { ...policy, 'x-antseed-pin-peer': omittedUnitSpeech.peerId })).status, 200)
  assert.deepEqual(speech.dispatched.map((entry) => entry.peerId), [freeSpeech.peerId, freeSpeech.peerId, omittedUnitSpeech.peerId])
})

test('under free-only price caps a paid alias cannot slip through via a failing free alias, multipart edit, or service-only JSON', async (t) => {
  const policy = withPolicy(FREE_ONLY_PRICE_CAPS)

  // Pinned healthy paid alias alongside a failing free canonical alias on the same provider.
  const mixedHealthPeer: PeerInfo = {
    peerId: '6'.repeat(40) as PeerInfo['peerId'],
    lastSeen: Date.now(),
    providers: ['openai'],
    onChainReputationScore: 90,
    providerPricing: {
      openai: {
        defaults: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 },
        services: {
          'gpt-5': { inputUsdPerMillion: 2, outputUsdPerMillion: 4 },
          'openai/gpt-5': { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
        },
      },
    },
    providerServiceApiProtocols: {
      openai: { services: { 'gpt-5': ['openai-chat-completions'], 'openai/gpt-5': ['openai-chat-completions'] } },
    },
    providerServiceHealth: {
      openai: { services: { 'openai/gpt-5': { status: 'failing', reason: 'timeout' } } },
    },
  }
  const hPinned = await startHarness(t, [mixedHealthPeer])
  const pinnedRefused = await chat(hPinned, policy, `${mixedHealthPeer.peerId}@gpt-5`)
  assert.equal(pinnedRefused.status, 403)
  assert.equal(((await pinnedRefused.json()) as any).error.code, 'peer_not_allowed')
  assert.equal(hPinned.dispatched.length, 0)

  // Multipart image edit & service-only JSON naming a paid alias while a free canonical alias exists on the same provider:
  // the selected free alias must be serialized into both body formats (preserving binary files byte-for-byte),
  // while a seller with only a paid alias is still refused without dispatching.
  const aliasImagePeer: PeerInfo = {
    peerId: '5'.repeat(40) as PeerInfo['peerId'],
    lastSeen: Date.now(),
    providers: ['openai'],
    onChainReputationScore: 90,
    providerPricing: { openai: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } },
    providerServiceApiProtocols: {
      openai: { services: { 'img-model': ['openai-images'], 'openai/img-model': ['openai-images'] } },
    },
    providerServiceCapabilities: {
      openai: {
        services: {
          'img-model': { supportedParameters: ['image'] },
          'openai/img-model': { supportedParameters: ['image'] },
        },
      },
    },
    providerServiceUnitBillingModels: {
      openai: {
        services: {
          'img-model': { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0.04 }] } },
          'openai/img-model': { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0 }] } },
        },
      },
    },
  }
  const hAlias = await startHarness(t, [aliasImagePeer])
  const boundary = '----antseed-edit'
  const binaryPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0xfe])
  const multipartBody = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\n`
      + 'Content-Disposition: form-data; name="model"\r\n\r\n'
      + 'img-model\r\n'
      + `--${boundary}\r\n`
      + 'Content-Disposition: form-data; name="image"; filename="ant.png"\r\n'
      + 'Content-Type: image/png\r\n\r\n',
      'utf8',
    ),
    binaryPng,
    Buffer.from(
      `\r\n--${boundary}\r\n`
      + 'Content-Disposition: form-data; name="prompt"\r\n\r\n'
      + `An ant\r\n--${boundary}--\r\n`,
      'utf8',
    ),
  ])
  const editAuto = await fetch(`${hAlias.url}/v1/images/edits`, {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, ...policy },
    body: multipartBody,
  })
  assert.equal(editAuto.status, 200, await editAuto.text())
  const editPinned = await fetch(`${hAlias.url}/v1/images/edits`, {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, ...policy, 'x-antseed-pin-peer': aliasImagePeer.peerId },
    body: multipartBody,
  })
  assert.equal(editPinned.status, 200, await editPinned.text())

  const serviceOnlyAuto = await fetch(`${hAlias.url}/v1/images/generations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...policy },
    body: JSON.stringify({ service: 'img-model', prompt: 'An ant' }),
  })
  assert.equal(serviceOnlyAuto.status, 200, await serviceOnlyAuto.text())
  const serviceOnlyPinned = await fetch(`${hAlias.url}/v1/images/generations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...policy, 'x-antseed-pin-peer': aliasImagePeer.peerId },
    body: JSON.stringify({ service: 'img-model', prompt: 'An ant' }),
  })
  assert.equal(serviceOnlyPinned.status, 200, await serviceOnlyPinned.text())
  assert.equal(hAlias.dispatched.length, 4)
  for (const entry of hAlias.dispatched) {
    assert.equal(entry.headers['x-antseed-service'], 'openai/img-model')
  }
  for (const multipartDispatch of hAlias.dispatched.slice(0, 2)) {
    const buf = Buffer.from(multipartDispatch.body!)
    assert.ok(buf.includes(Buffer.from('openai/img-model', 'utf8')), 'free alias must be serialized into multipart body')
    assert.ok(buf.includes(binaryPng), 'binary file part must remain intact byte-for-byte')
  }
  for (const jsonDispatch of hAlias.dispatched.slice(2)) {
    assert.deepEqual(JSON.parse(Buffer.from(jsonDispatch.body!).toString('utf8')), { service: 'openai/img-model', prompt: 'An ant' })
  }

  // When no free alias exists on the peer, multipart edit and service-only JSON are still refused with 0 dispatches.
  const paidOnlyImagePeer: PeerInfo = {
    ...makeImagePeer('9', 0.04, 0),
    providerServiceCapabilities: { openai: { services: { 'img-model': { supportedParameters: ['image'] } } } },
  }
  const hPaidOnly = await startHarness(t, [paidOnlyImagePeer])
  assert.equal((await fetch(`${hPaidOnly.url}/v1/images/edits`, {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, ...policy, 'x-antseed-pin-peer': paidOnlyImagePeer.peerId },
    body: multipartBody,
  })).status, 403)
  assert.equal((await fetch(`${hPaidOnly.url}/v1/images/generations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...policy, 'x-antseed-pin-peer': paidOnlyImagePeer.peerId },
    body: JSON.stringify({ service: 'img-model', prompt: 'An ant' }),
  })).status, 403)
  assert.equal(hPaidOnly.dispatched.length, 0)
})

test('under free-only price caps required parameters are checked before choosing a seller\'s free provider', async (t) => {
  const policy = withPolicy(FREE_ONLY_PRICE_CAPS)
  // Both providers on the only free seller offer img-model at $0, but only the
  // second supports image edits (`image` required parameter).
  const dualFreeImagePeer: PeerInfo = {
    peerId: '8'.repeat(40) as PeerInfo['peerId'],
    lastSeen: Date.now(),
    providers: ['alpha-gen', 'beta-edit'],
    onChainReputationScore: 90,
    providerPricing: {
      'alpha-gen': { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
      'beta-edit': { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
    },
    providerServiceApiProtocols: {
      'alpha-gen': { services: { 'img-model': ['openai-images'] } },
      'beta-edit': { services: { 'img-model': ['openai-images'] } },
    },
    providerServiceCapabilities: {
      'alpha-gen': { services: { 'img-model': { supportedParameters: ['size'] } } },
      'beta-edit': { services: { 'img-model': { supportedParameters: ['image', 'size'] } } },
    },
    providerServiceUnitBillingModels: {
      'alpha-gen': { services: { 'img-model': { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0 }] } } } },
      'beta-edit': { services: { 'img-model': { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0 }] } } } },
    },
  }
  const h = await startHarness(t, [dualFreeImagePeer])
  const boundary = '----antseed-edit-cap'
  const body = [
    `--${boundary}`,
    'Content-Disposition: form-data; name="model"',
    '',
    'img-model',
    `--${boundary}`,
    'Content-Disposition: form-data; name="prompt"',
    '',
    'Edit this',
    `--${boundary}--`,
    '',
  ].join('\r\n')
  const res = await fetch(`${h.url}/v1/images/edits`, {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, ...policy },
    body,
  })
  assert.equal(res.status, 200, await res.text())
  assert.deepEqual(h.dispatched.map((entry) => entry.headers['x-antseed-provider']), ['beta-edit'])

  // Same provider announcing two free aliases with different supportedParameters:
  // the exact alias capabilities must be checked so a generation-only alias cannot hide an edit-capable alias.
  for (const [firstAlias, secondAlias, editAlias] of [
    ['a/img-model', 'b/img-model', 'b/img-model'] as const,
    ['a/img-model', 'b/img-model', 'a/img-model'] as const,
  ]) {
    const dualAliasPeer: PeerInfo = {
      peerId: '7'.repeat(40) as PeerInfo['peerId'],
      lastSeen: Date.now(),
      providers: ['openai'],
      onChainReputationScore: 90,
      providerPricing: { openai: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } },
      providerServiceApiProtocols: {
        openai: { services: { [firstAlias]: ['openai-images'], [secondAlias]: ['openai-images'] } },
      },
      providerServiceCapabilities: {
        openai: {
          services: {
            [firstAlias]: { supportedParameters: firstAlias === editAlias ? ['image', 'size'] : ['size'] },
            [secondAlias]: { supportedParameters: secondAlias === editAlias ? ['image', 'size'] : ['size'] },
          },
        },
      },
      providerServiceUnitBillingModels: {
        openai: {
          services: {
            [firstAlias]: { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0 }] } },
            [secondAlias]: { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0 }] } },
          },
        },
      },
    }
    const hAliases = await startHarness(t, [dualAliasPeer])
    const editRes = await fetch(`${hAliases.url}/v1/images/edits`, {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, ...policy },
      body,
    })
    assert.equal(editRes.status, 200, `${editAlias}: ${await editRes.text()}`)
    assert.deepEqual(hAliases.dispatched.map((entry) => entry.headers['x-antseed-service']), [editAlias])
  }
})

test('free-only discovery removes excluded video peers before grouping and drops paid image quotes for excluded protocols', async (t) => {
  const policy = withPolicy(FREE_ONLY_PRICE_CAPS)
  // Shared canonical model served as free text by one seller and free video by another:
  // under x-antseed-exclude-video-models=1 the video seller and protocol are stripped before grouping.
  const freeTextPeer: PeerInfo = {
    ...makePeer('e', { input: 0, output: 0, trust: 80 }),
    providerServiceApiProtocols: { openai: { services: { 'shared-model': ['openai-chat-completions'] } } },
  }
  const freeVideoPeer: PeerInfo = {
    peerId: '6'.repeat(40) as PeerInfo['peerId'],
    lastSeen: Date.now(),
    providers: ['venice'],
    onChainReputationScore: 90,
    providerPricing: { venice: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } },
    providerServiceApiProtocols: { venice: { services: { 'shared-model': ['venice-video'] } } },
    providerServiceUnitBillingModels: {
      venice: { services: { 'shared-model': { 'venice-video': { version: 1, components: [{ unit: 'video_generations', priceUsd: 0 }] } } } },
    },
  }
  // Mixed service with free chat, paid openai-images, and image output capability:
  // narrowing drops openai-images and must NOT carry the excluded paid per-image quote into /v1/models.
  const chatWithImageCapPeer: PeerInfo = {
    peerId: '5'.repeat(40) as PeerInfo['peerId'],
    lastSeen: Date.now(),
    providers: ['openai'],
    onChainReputationScore: 85,
    providerPricing: { openai: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } },
    providerServiceApiProtocols: { openai: { services: { 'multimodal-chat': ['openai-chat-completions', 'openai-images'] } } },
    providerServiceCapabilities: { openai: { services: { 'multimodal-chat': { outputs: ['text', 'image'] } } } },
    providerServiceUnitBillingModels: {
      openai: { services: { 'multimodal-chat': { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0.04 }] } } } },
    },
  }
  const h = await startHarness(t, [freeTextPeer, freeVideoPeer, chatWithImageCapPeer])
  const res = await fetch(`${h.url}/v1/models`, {
    headers: { ...policy, [EXCLUDE_VIDEO_MODELS_HEADER]: '1' },
  })
  assert.equal(res.status, 200)
  const listed = ((await res.json()) as {
    data: Array<{
      id: string
      type: string
      supported_protocols: string[]
      peers: Array<{ peerId: string }>
      pricing?: { image?: unknown; min_image_usd?: unknown; max_image_usd?: unknown }
    }>
  }).data
  const shared = listed.find((entry) => entry.id === 'shared-model')
  assert.ok(shared)
  assert.equal(shared.type, 'text')
  assert.deepEqual(shared.supported_protocols, ['openai-chat-completions'])
  assert.deepEqual(shared.peers.map((peer) => peer.peerId), [freeTextPeer.peerId])

  const multimodal = listed.find((entry) => entry.id === 'multimodal-chat')
  assert.ok(multimodal)
  assert.deepEqual(multimodal.supported_protocols, ['openai-chat-completions'])
  assert.equal(multimodal.pricing?.image, undefined)
  assert.equal(multimodal.pricing?.min_image_usd, undefined)
  assert.equal(multimodal.pricing?.max_image_usd, undefined)
})

test('under free-only price caps a paid provider on the same seller cannot hide a free provider', async (t) => {
  const policy = withPolicy(FREE_ONLY_PRICE_CAPS)
  // Both providers announce $0/image, so alphabetical tie-break would pick `alpha`
  // unless free-only filtering excludes token-priced `alpha` before provider ranking.
  const dualProviderPeer: PeerInfo = {
    peerId: '4'.repeat(40) as PeerInfo['peerId'],
    lastSeen: Date.now(),
    providers: ['alpha', 'beta'],
    onChainReputationScore: 90,
    providerPricing: {
      alpha: { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 5 } },
      beta: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
    },
    providerServiceApiProtocols: {
      alpha: { services: { 'img-model': ['openai-images'] } },
      beta: { services: { 'img-model': ['openai-images'] } },
    },
    providerServiceUnitBillingModels: {
      alpha: { services: { 'img-model': { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0 }] } } } },
      beta: { services: { 'img-model': { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0 }] } } } },
    },
  }
  const h = await startHarness(t, [dualProviderPeer])
  const autoRes = await draw(h, policy)
  assert.equal(autoRes.status, 200, await autoRes.text())
  const pinnedRes = await draw(h, { ...policy, 'x-antseed-pin-peer': dualProviderPeer.peerId })
  assert.equal(pinnedRes.status, 200, await pinnedRes.text())
  assert.deepEqual(h.dispatched.map((entry) => entry.headers['x-antseed-provider']), ['beta', 'beta'])

  // /v1/models and /v1/models/<id> under FREE_ONLY_PRICE_CAPS list free models and hide paid-only ones.
  const freeChat: PeerInfo = {
    ...makePeer('e', { input: 0, output: 0, trust: 70 }),
    providerServiceApiProtocols: { openai: { services: { 'free-model': ['openai-chat-completions'] } } },
  }
  const paidChat: PeerInfo = {
    ...makePeer('a', { input: 2, output: 4, trust: 90 }),
    providerServiceApiProtocols: { openai: { services: { 'paid-only-model': ['openai-chat-completions'] } } },
  }
  const hModels = await startHarness(t, [freeChat, paidChat])
  const listRes = await fetch(`${hModels.url}/v1/models`, { headers: policy })
  assert.equal(listRes.status, 200)
  const ids = (((await listRes.json()) as { data: Array<{ id: string }> }).data).map((entry) => entry.id)
  assert.deepEqual(ids, ['free-model'])
  assert.equal((await fetch(`${hModels.url}/v1/models/free-model`, { headers: policy })).status, 200)
  assert.equal((await fetch(`${hModels.url}/v1/models/paid-only-model`, { headers: policy })).status, 404)
})

test('under free-only price caps router candidate planning picks the free cached-input alias', async (t) => {
  const policy = withPolicy(FREE_ONLY_PRICE_CAPS)
  // Two canonical aliases on one provider both have $0 input/output, but the
  // lexically first alias charges for cached input while the second is truly free.
  const cachedTieSeller: PeerInfo = {
    peerId: '3'.repeat(40) as PeerInfo['peerId'],
    lastSeen: Date.now(),
    providers: ['openai'],
    onChainReputationScore: 90,
    providerPricing: {
      openai: {
        defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
        services: {
          'a/gpt-5': { inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion: 0.5 },
          'b/gpt-5': { inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion: 0 },
        },
      },
    },
    providerServiceApiProtocols: {
      openai: { services: { 'a/gpt-5': ['openai-chat-completions'], 'b/gpt-5': ['openai-chat-completions'] } },
    },
  }
  const freeRouter = makeRoutingPeer('c', 0)
  const contexts: Array<{ options?: Record<string, unknown>; candidates: Array<{ peerId?: string; serviceId?: string }> }> = []
  const h = await startHarness(t, [cachedTieSeller, freeRouter], {
    modelRoutingClient: {
      listModels: async () => [{ id: 'gpt-5' }],
      async selectRoute(_request: SerializedHttpRequest, _peers: PeerInfo[], context: any) {
        contexts.push(context)
        await context.sendRequest(
          _peers.find((peer) => peer.peerId === context.routingService.peerId)!,
          { requestId: `rank-${contexts.length}`, method: 'POST', path: '/v1/routing/rank', headers: {}, body: new Uint8Array() },
        )
        const routes = [{ serviceId: 'b/gpt-5', peerId: cachedTieSeller.peerId, provider: 'openai' }]
        assert.equal(context.acceptRecommendations(routes), true)
        return routes
      },
    } as any,
  })
  const routed = await chat(h, policy, `${freeRouter.peerId}@alpha-route`)
  assert.equal(routed.status, 200, await routed.text())
  assert.deepEqual(contexts[0]!.candidates.map((candidate) => candidate.serviceId), ['b/gpt-5'])
})

test('under free-only price caps external spending auth is refused even on a free seller', async (t) => {
  const freeSeller = makePeer('e', { input: 0, output: 0, trust: 70 })
  const h = await startHarness(t, [freeSeller])
  const extAuth = await chat(h, { ...withPolicy(FREE_ONLY_PRICE_CAPS), 'x-antseed-spending-auth': 'signed-auth-payload' }, `${freeSeller.peerId}@gpt-5`)
  assert.equal(extAuth.status, 403)
  assert.equal(((await extAuth.json()) as any).error.code, 'spending_auth_not_allowed')
  assert.equal(h.dispatched.length, 0)
})

test('under free-only price caps router catalogs hide paid-only models and multi-provider routers stamp the chosen provider', async (t) => {
  const policy = withPolicy(FREE_ONLY_PRICE_CAPS)
  const freeSeller: PeerInfo = {
    ...makePeer('e', { input: 0, output: 0, trust: 70 }),
    providerServiceApiProtocols: { openai: { services: { 'free-model': ['openai-chat-completions'] } } },
  }
  const paidSeller: PeerInfo = {
    ...makePeer('a', { input: 2, output: 4, trust: 90 }),
    providerServiceApiProtocols: { openai: { services: { 'paid-model': ['openai-chat-completions'] } } },
  }
  // Multi-provider router peer where providers[0] has a paid irp-suggest unit model
  // without serviceApiProtocols and providers[1] has a $0 irp-suggest service:
  // stamping x-antseed-provider to the chosen provider ('free-ranker') bills and routes under the free provider.
  const splitProviderRouter: PeerInfo = {
    peerId: '1'.repeat(40) as PeerInfo['peerId'],
    lastSeen: Date.now(),
    providers: ['paid-ranker', 'free-ranker'],
    onChainReputationScore: 90,
    providerPricing: {
      'paid-ranker': { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
      'free-ranker': { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
    },
    providerServiceApiProtocols: {
      'free-ranker': { services: { 'smart-route': ['irp-suggest'] } },
    },
    providerServiceUnitBillingModels: {
      'paid-ranker': { services: { 'smart-route': { 'irp-suggest': { version: 1, components: [{ unit: 'completed_requests', priceUsd: 5 }] } } } },
      'free-ranker': { services: { 'smart-route': { 'irp-suggest': { version: 1, components: [{ unit: 'completed_requests', priceUsd: 0 }] } } } },
    },
    metadata: {
      peerId: '1'.repeat(40), version: 12, timestamp: Date.now(), signature: '', region: 'test',
      providers: [
        {
          provider: 'paid-ranker', services: ['smart-route'], maxConcurrency: 1, currentLoad: 0,
          defaultPricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
          serviceUnitBillingModels: { 'smart-route': { 'irp-suggest': { version: 1, components: [{ unit: 'completed_requests', priceUsd: 5 }] } } },
        },
        {
          provider: 'free-ranker', services: ['smart-route'], maxConcurrency: 1, currentLoad: 0,
          defaultPricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
          serviceApiProtocols: { 'smart-route': ['irp-suggest'] },
          serviceUnitBillingModels: { 'smart-route': { 'irp-suggest': { version: 1, components: [{ unit: 'completed_requests', priceUsd: 0 }] } } },
        },
      ],
    } as unknown as NonNullable<PeerInfo['metadata']>,
  }
  const h = await startHarness(t, [freeSeller, paidSeller, splitProviderRouter], {
    modelRoutingClient: {
      async listModels(_target: unknown, _peers: PeerInfo[], _context: unknown) {
        return [{ id: 'free-model' }, { id: 'paid-model' }]
      },
      async selectRoute(_request: SerializedHttpRequest, _peers: PeerInfo[], context: any) {
        await context.sendRequest(
          splitProviderRouter,
          { requestId: 'rank-1', method: 'POST', path: '/v1/routing/rank', headers: {}, body: new Uint8Array() },
        )
        const routes = [{ serviceId: 'free-model', peerId: freeSeller.peerId, provider: 'openai' }]
        assert.equal(context.acceptRecommendations(routes), true)
        return routes
      },
    } as any,
  })
  // GET /v1/models?type=router hides paid-only models from the router's listed catalog.
  const routersRes = await fetch(`${h.url}/v1/models?type=router`, { headers: policy })
  assert.equal(routersRes.status, 200)
  const routersBody = (await routersRes.json()) as { data: Array<{ id: string; peers: Array<{ peerId: string; models: string[] | null }> }> }
  assert.equal(routersBody.data.length, 1)
  assert.equal(routersBody.data[0]!.id, 'smart-route')
  assert.deepEqual(routersBody.data[0]!.peers[0]!.models, ['free-model'])

  // Ranking through the multi-provider router succeeds and stamps x-antseed-provider='free-ranker'.
  const routed = await chat(h, policy, `${splitProviderRouter.peerId}@smart-route`)
  assert.equal(routed.status, 200, await routed.text())
  assert.equal(h.dispatched[0]!.peerId, splitProviderRouter.peerId)
  assert.equal(h.dispatched[0]!.headers['x-antseed-provider'], 'free-ranker')
  assert.equal(h.dispatched[1]!.peerId, freeSeller.peerId)
})

test('protocol-neutral route preview selects the cheapest matching alias even when a pricier alias is listed first', () => {
  const multiAliasPeer: PeerInfo = {
    peerId: '2'.repeat(40) as PeerInfo['peerId'],
    lastSeen: Date.now(),
    providers: ['openai'],
    onChainReputationScore: 90,
    providerPricing: {
      openai: {
        defaults: { inputUsdPerMillion: 10, outputUsdPerMillion: 10 },
        services: {
          'expensive/gpt-5': { inputUsdPerMillion: 10, outputUsdPerMillion: 10 },
          'cheap/gpt-5': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
        },
      },
    },
    providerServiceApiProtocols: {
      openai: { services: { 'expensive/gpt-5': ['openai-chat-completions'], 'cheap/gpt-5': ['openai-chat-completions'] } },
    },
  }
  assert.equal(resolvePeerRoutePlan(multiAliasPeer, null, 'gpt-5', null)?.serviceId, 'cheap/gpt-5')
})

test('attributed-spend?capabilitiesOnly=1 returns capabilities without events and still requires the control secret', async (t) => {
  const h = await startHarness(t, [cheap])
  assert.equal((await fetch(`${h.url}/_antseed/attributed-spend?capabilitiesOnly=1`)).status, 401)
  const res = await fetch(`${h.url}/_antseed/attributed-spend?capabilitiesOnly=1`, {
    headers: { [GATEWAY_CONTROL_HEADER]: SECRET },
  })
  assert.equal(res.status, 200)
  const body = (await res.json()) as { ok: boolean; capabilities: string[]; events?: unknown }
  assert.equal(body.ok, true)
  assert.equal(body.events, undefined)
  assert.ok(body.capabilities.includes('free-only-routing'))
})

test('spend on a pinned router, ranking and inference, is attributed to the gateway key', async (t) => {
  const router = makeRoutingPeer('d')
  const h = await startHarness(t, [cheap, router], { modelRoutingClient: routerClient(cheap) as any })
  const feed = (h.proxy as any)._spendAttribution
  const send = h.node.sendRequest
  h.node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest, options?: { buyerIdentity?: string }) => {
    feed.record({ requestId: request.requestId, sellerPeerId: peer.peerId, amountUsdc: peer.peerId === router.peerId ? '1000' : '25000',
      inputTokens: '0', cachedInputTokens: '0', outputTokens: '0', outputImages: '0' })
    return send(peer, request, options)
  }
  const res = await fetch(`${h.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [SPEND_ATTRIBUTION_HEADER]: 'gw_key1' },
    body: JSON.stringify({ model: `${router.peerId}@alpha-route`, messages: [{ role: 'user', content: 'Hello' }] }),
  })
  assert.equal(res.status, 200, await res.text())
  const events = feed.page(0).events as Array<{ tag: string; sellerPeerId: string; amountUsdc: string }>
  assert.deepEqual(events.map((event) => [event.tag, event.sellerPeerId, event.amountUsdc]),
    [['gw_key1', router.peerId, '1000'], ['gw_key1', cheap.peerId, '25000']])
})

test('/v1/models under a gateway policy leaves out sellers below the buyer\'s minimum trust', async (t) => {
  const low = makePeer('c', { input: 1, output: 1, trust: 20 })
  const high = makePeer('d', { input: 1, output: 1, trust: 90 })
  const h = await startHarness(t, [low, high], { routingPreferences: { ...DEFAULT_MODEL_ROUTING_PREFERENCES, minTrustScore: 60 } })
  const listed = async (path: string) => {
    const body = await (await fetch(`${h.url}${path}`)).json() as { data: Array<{ peers: Array<{ peerId: string }> }> }
    return body.data.flatMap((model) => model.peers.map((peer) => peer.peerId)).sort()
  }
  assert.deepEqual(await listed('/v1/models'), [high.peerId])
  assert.deepEqual(await listed('/v1/models?scope=network'), [low.peerId, high.peerId].sort())
})

test('/v1/models leaves out sellers the router refuses, like one over the buyer\'s price cap', async (t) => {
  const cheap = makePeer('c', { input: 1, output: 1, trust: 90 })
  const pricey = makePeer('d', { input: 50, output: 50, trust: 90 })
  const h = await startHarness(t, [cheap, pricey])
  h.node.router = { allowsPeerForPolicy: (_req: unknown, peer: PeerInfo) => peer.peerId === cheap.peerId, onResult: () => {} }
  const listed = async (path: string) => {
    const body = await (await fetch(`${h.url}${path}`)).json() as { data: Array<{ peers: Array<{ peerId: string }> }> }
    return body.data.flatMap((model) => model.peers.map((peer) => peer.peerId)).sort()
  }
  assert.deepEqual(await listed('/v1/models'), [cheap.peerId])
  assert.deepEqual(await listed('/v1/models?scope=network'), [cheap.peerId, pricey.peerId].sort())
})

test('/v1/models?type=router lists only routers the key policy allows, with only its allowed models', async (t) => {
  const router = makeRoutingPeer('d')
  const h = await startHarness(t, [cheap, router], { modelRoutingClient: routerClient(cheap) as any })
  const list = async (policy: RoutingPolicy) => {
    const res = await fetch(`${h.url}/v1/models?type=router`, { headers: withPolicy(policy) })
    assert.equal(res.status, 200)
    return ((await res.json()) as any).data as Array<{ id: string; peers: Array<{ models: string[] | null }> }>
  }
  assert.deepEqual((await list({ allowedModels: ['alpha-route', 'gpt-5'] })).map((entry) => [entry.id, entry.peers[0]!.models]), [['alpha-route', ['gpt-5']]])
  assert.deepEqual(await list({ allowedModels: ['gpt-5'] }), [])
  assert.deepEqual(await list({ blockedPeerIds: [router.peerId] }), [])
})

/** A seller of the speech service `tts-model`, free of token prices, at `perCharacter` USD per character. */
function makeSpeechPeer(seed: string, perCharacter: number, trust: number): PeerInfo {
  return {
    peerId: seed.repeat(40) as PeerInfo['peerId'],
    lastSeen: Date.now(),
    providers: ['openai'],
    onChainReputationScore: trust,
    displayName: `Test speech seller ${seed}`,
    providerPricing: { openai: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } },
    providerServiceApiProtocols: { openai: { services: { 'tts-model': ['openai-audio-speech'] } } },
    providerServiceUnitBillingModels: { openai: { services: { 'tts-model': {
      'openai-audio-speech': { version: 1, components: perCharacter === 0 ? [] : [{ unit: 'input_characters', priceUsd: perCharacter }] },
    } } } },
  }
}

function speak(h: Harness, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${h.url}/v1/audio/speech`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ model: 'tts-model', input: 'Hello there.' }),
  })
}

const dearSpeech = makeSpeechPeer('a', 0.00003, 95)
const cheapSpeech = makeSpeechPeer('b', 0.00001, 70)
const freeSpeech = makeSpeechPeer('e', 0, 60)

test('a price sort ranks speech sellers by their price per character', async (t) => {
  const h = await startHarness(t, [dearSpeech, cheapSpeech])
  assert.equal((await speak(h, withPolicy({ sort: 'price' }))).status, 200)
  assert.equal(h.dispatched[0]?.peerId, cheapSpeech.peerId)
})

test('free-first puts a speech seller with a zero character price first', async (t) => {
  const h = await startHarness(t, [dearSpeech, cheapSpeech, freeSpeech])
  assert.equal((await speak(h, withPolicy({ sort: 'trust', preferFreePeers: true }))).status, 200)
  assert.equal(h.dispatched[0]?.peerId, freeSpeech.peerId)
})

test('a speech request the buyer cannot fund falls back to a free speech seller', async (t) => {
  const h = await startHarness(t, [dearSpeech, cheapSpeech, freeSpeech])
  h.node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    h.dispatched.push({ peerId: peer.peerId, headers: request.headers })
    if (peer.peerId === freeSpeech.peerId) {
      return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'audio/mpeg' }, body: Buffer.from('audio') }
    }
    return {
      requestId: request.requestId, statusCode: 402,
      headers: { 'content-type': 'application/json', 'x-antseed-fault-attribution': 'buyer' },
      body: Buffer.from('{"error":"payment_required","code":"insufficient_deposits"}'),
    }
  }
  const res = await speak(h, withPolicy({ sort: 'trust' }))
  assert.equal(res.status, 200)
  // The dearest (most trusted) seller refused; the other paid one is skipped; the free one answered.
  assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [dearSpeech.peerId, freeSpeech.peerId])
})

test('deposits/transfer hands a checked transfer to the watcher, only for the gateway with its secret', async (t) => {
  const h = await startHarness(t, [cheap])
  const relayed: unknown[] = []
  let answer: unknown = { attempted: 1, accepted: true }
  h.proxy.setDepositWatcher({
    address: '0x' + 'ab'.repeat(20),
    relayTransfer: async (transfer: unknown) => { relayed.push(transfer); return answer },
  } as any)
  const now = Math.floor(Date.now() / 1000)
  const transfer = { from: '0x' + '33'.repeat(20), value: '5000000', validAfter: now - 5, validBefore: now + 300, nonce: '0x' + '44'.repeat(32), signature: '0x' + '55'.repeat(65) }
  const send = (body: unknown, headers: Record<string, string> = { [GATEWAY_CONTROL_HEADER]: SECRET }) => fetch(`${h.url}/_antseed/deposits/transfer`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  })

  assert.equal((await send({ transfer }, {})).status, 401)
  assert.equal((await send({ transfer }, { [GATEWAY_CONTROL_HEADER]: 'wrong' })).status, 401)
  assert.equal((await send({ transfer: { ...transfer, signature: '0x' } })).status, 400)
  assert.equal((await send({ transfer: { ...transfer, validBefore: transfer.validAfter } })).status, 400)
  assert.equal(relayed.length, 0)

  const ok = await send({ transfer })
  assert.equal(ok.status, 200)
  assert.deepEqual(await ok.json(), { ok: true, address: '0x' + 'ab'.repeat(20), attempted: 1, accepted: true })
  assert.deepEqual(relayed, [{ ...transfer, value: 5_000_000n }])

  answer = { refused: 'credit-limit', maxBaseUnits: 3_050_000n }
  const refused = await send({ transfer })
  assert.equal(refused.status, 409)
  assert.deepEqual(await refused.json(), { ok: false, code: 'credit-limit', maxBaseUnits: '3050000' })
})

function makeMultiModelPeer(
  seed: string,
  services: Record<string, { input: number; output: number; cached?: number }>,
  trust = 80,
): PeerInfo {
  const pricing: Record<string, { inputUsdPerMillion: number; outputUsdPerMillion: number; cachedInputUsdPerMillion?: number }> = {}
  const protocols: Record<string, ['openai-chat-completions']> = {}
  for (const [serviceId, price] of Object.entries(services)) {
    pricing[serviceId] = {
      inputUsdPerMillion: price.input,
      outputUsdPerMillion: price.output,
      ...(price.cached !== undefined ? { cachedInputUsdPerMillion: price.cached } : {}),
    }
    protocols[serviceId] = ['openai-chat-completions']
  }
  return {
    peerId: seed.repeat(40) as PeerInfo['peerId'],
    lastSeen: Date.now(),
    providers: ['openai'],
    onChainReputationScore: trust,
    displayName: `Test seller ${seed}`,
    providerPricing: { openai: { defaults: { inputUsdPerMillion: 100, outputUsdPerMillion: 100 }, services: pricing } },
    providerServiceApiProtocols: { openai: { services: protocols } },
  }
}

test('automatic conversation affinity does not cross a model switch and respects price ordering', async (t) => {
  const sellerA = makeMultiModelPeer('a', {
    'deepseek-v4.1-flash': { input: 0.1, output: 0.1 },
    'gpt-6.2-sol': { input: 20, output: 20 },
  })
  const sellerB = makeMultiModelPeer('b', {
    'deepseek-v4.1-flash': { input: 5, output: 5 },
    'gpt-6.2-sol': { input: 0.5, output: 0.5 },
  })
  const h = await startHarness(t, [sellerA, sellerB])
  const headers = { ...withPolicy({ sort: 'price' }), 'x-antseed-chat-session-id': 'model-switch-price' }

  const first = await chat(h, headers, 'deepseek-v4.1-flash')
  assert.equal(first.status, 200)
  assert.equal(h.dispatched[0]?.peerId, sellerA.peerId)
  const afterFirst = (h.proxy as any)._conversations.get('antseed-chat:model-switch-price')
  assert.equal(afterFirst?.peerSource, 'auto')
  assert.equal(afterFirst?.pinnedModel, `${sellerA.peerId}@deepseek-v4.1-flash`)

  const second = await chat(h, headers, 'gpt-6.2-sol')
  assert.equal(second.status, 200)
  assert.equal(h.dispatched[1]?.peerId, sellerB.peerId)
  const secondSelection = decodeServedSelection(second.headers.get(ROUTE_SELECTION_HEADER) ?? undefined)
  assert.equal(secondSelection?.ordering, 'price')
  assert.equal(secondSelection?.pick, 'order')
  const afterSecond = (h.proxy as any)._conversations.get('antseed-chat:model-switch-price')
  assert.equal(afterSecond?.peerSource, 'auto')
  assert.equal(afterSecond?.pinnedModel, `${sellerB.peerId}@gpt-6.2-sol`)

  const third = await chat(h, headers, 'gpt-6.2-sol')
  assert.equal(third.status, 200)
  assert.equal(h.dispatched[2]?.peerId, sellerB.peerId)
  assert.equal(decodeServedSelection(third.headers.get(ROUTE_SELECTION_HEADER) ?? undefined)?.pick, 'conversation')
})

test('automatic conversation affinity stays intact on the same model alias and does not cross coding-only', async (t) => {
  const sellerA = makeMultiModelPeer('a', {
    'Kimi K3': { input: 5, output: 5 },
    'claude-sonnet-4-6-coding-only': { input: 0.1, output: 0.1 },
    'claude-sonnet-4-6': { input: 20, output: 20 },
  })
  const sellerB = makeMultiModelPeer('b', {
    'kimi-k3': { input: 0.5, output: 0.5 },
    'claude-sonnet-4-6-coding-only': { input: 5, output: 5 },
    'claude-sonnet-4-6': { input: 0.5, output: 0.5 },
  })
  const h = await startHarness(t, [sellerA, sellerB])
  const pricePolicy = withPolicy({ sort: 'price' })

  // Turn 1 picks sellerA via soft preference; turn 2 asks for the same model via alias spelling.
  const aliasTurn1 = await chat(h, { ...pricePolicy, 'x-antseed-chat-session-id': 'same-model-alias', 'x-antseed-prefer-peer': sellerA.peerId }, 'kimi-k3')
  assert.equal(aliasTurn1.status, 200)
  assert.equal(h.dispatched[0]?.peerId, sellerA.peerId)
  assert.equal((h.proxy as any)._conversations.get('antseed-chat:same-model-alias')?.pinnedModel, `${sellerA.peerId}@Kimi K3`)

  const aliasTurn2 = await chat(h, { ...pricePolicy, 'x-antseed-chat-session-id': 'same-model-alias' }, 'kimi-k3')
  assert.equal(aliasTurn2.status, 200)
  assert.equal(h.dispatched[1]?.peerId, sellerA.peerId)
  assert.equal(decodeServedSelection(aliasTurn2.headers.get(ROUTE_SELECTION_HEADER) ?? undefined)?.pick, 'conversation')

  // Switching from coding-only to unrestricted must not carry sellerA across the boundary.
  const codingTurn = await chat(h, { ...pricePolicy, 'x-antseed-chat-session-id': 'coding-only-switch' }, 'claude-sonnet-4-6-coding-only')
  assert.equal(codingTurn.status, 200)
  assert.equal(h.dispatched[2]?.peerId, sellerA.peerId)

  const unrestrictedTurn = await chat(h, { ...pricePolicy, 'x-antseed-chat-session-id': 'coding-only-switch' }, 'claude-sonnet-4-6')
  assert.equal(unrestrictedTurn.status, 200)
  assert.equal(h.dispatched[3]?.peerId, sellerB.peerId)
  assert.equal(decodeServedSelection(unrestrictedTurn.headers.get(ROUTE_SELECTION_HEADER) ?? undefined)?.pick, 'order')
})

test('explicit user pins still apply while automatic conversation pins do not cross models', async (t) => {
  const sellerA = makeMultiModelPeer('a', {
    'deepseek-v4.1-flash': { input: 0.1, output: 0.1 },
    'gpt-6.2-sol': { input: 20, output: 20 },
  })
  const sellerB = makeMultiModelPeer('b', {
    'deepseek-v4.1-flash': { input: 5, output: 5 },
    'gpt-6.2-sol': { input: 0.5, output: 0.5 },
  })
  const h = await startHarness(t, [sellerA, sellerB])
  const pricePolicy = withPolicy({ sort: 'price' })

  // Explicit request-level model pin and header pin still route to sellerA.
  const modelPin = await chat(h, { ...pricePolicy, 'x-antseed-chat-session-id': 'explicit-pins' }, `${sellerA.peerId}@gpt-6.2-sol`)
  assert.equal(modelPin.status, 200)
  assert.equal(h.dispatched[0]?.peerId, sellerA.peerId)

  const headerPin = await chat(h, { ...pricePolicy, 'x-antseed-chat-session-id': 'explicit-pins-2', 'x-antseed-pin-peer': sellerA.peerId }, 'gpt-6.2-sol')
  assert.equal(headerPin.status, 200)
  assert.equal(h.dispatched[1]?.peerId, sellerA.peerId)

  // Chat-level user pin still drives the `antseed` alias, without hijacking an explicit request for another model.
  const seedTurn = await chat(h, { ...pricePolicy, 'x-antseed-chat-session-id': 'user-pin-chat' }, 'deepseek-v4.1-flash')
  assert.equal(seedTurn.status, 200)
  const update = await fetch(`${h.url}/_antseed/conversations/update`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'antseed-chat:user-pin-chat', pinnedModel: `${sellerA.peerId}@deepseek-v4.1-flash`, peerSource: 'user' }),
  })
  assert.equal(update.status, 200)

  const aliasTurn = await chat(h, { ...pricePolicy, 'x-antseed-chat-session-id': 'user-pin-chat' }, 'antseed')
  assert.equal(aliasTurn.status, 200)
  assert.equal(h.dispatched[3]?.peerId, sellerA.peerId)

  const switchedTurn = await chat(h, { ...pricePolicy, 'x-antseed-chat-session-id': 'user-pin-chat' }, 'gpt-6.2-sol')
  assert.equal(switchedTurn.status, 200)
  assert.equal(h.dispatched[4]?.peerId, sellerB.peerId)
})

test('automatic conversation affinity does not carry across a model switch without a gateway policy or via a model router', async (t) => {
  const sellerA = makeMultiModelPeer('a', {
    'deepseek-v4.1-flash': { input: 0.1, output: 0.1 },
    'gpt-6.2-sol': { input: 20, output: 20 },
  })
  const sellerB = makeMultiModelPeer('b', {
    'deepseek-v4.1-flash': { input: 5, output: 5 },
    'gpt-6.2-sol': { input: 0.5, output: 0.5 },
  })

  // Without a gateway policy (adaptive expected-cost ordering).
  const adaptiveHarness = await startHarness(t, [sellerA, sellerB], { routingPreferences: DEFAULT_MODEL_ROUTING_PREFERENCES })
  const adaptiveTurn1 = await chat(adaptiveHarness, { 'x-antseed-chat-session-id': 'adaptive-switch' }, 'deepseek-v4.1-flash')
  assert.equal(adaptiveTurn1.status, 200)
  assert.equal(adaptiveHarness.dispatched[0]?.peerId, sellerA.peerId)

  const adaptiveTurn2 = await chat(adaptiveHarness, { 'x-antseed-chat-session-id': 'adaptive-switch' }, 'gpt-6.2-sol')
  assert.equal(adaptiveTurn2.status, 200)
  assert.equal(adaptiveHarness.dispatched[1]?.peerId, sellerB.peerId)

  // Via a model router that recommends a different model without pinning a peer.
  const router = makeRoutingPeer('d')
  const modelOnlyRouter = {
    listModels: async () => [{ id: 'gpt-6.2-sol' }],
    async selectRoute(_request: SerializedHttpRequest, peers: PeerInfo[], context: any) {
      const peer = peers.find((candidate) => candidate.peerId === context.routingService.peerId)
      assert.ok(peer)
      await context.sendRequest(peer, { requestId: 'rank-switch', method: 'POST', path: '/v1/routing/rank', headers: {}, body: new Uint8Array() })
      const routes = [{ serviceId: 'gpt-6.2-sol', provider: 'openai' }]
      assert.equal(context.acceptRecommendations(routes), true)
      return routes
    },
  }
  const routerHarness = await startHarness(t, [sellerA, sellerB, router], { modelRoutingClient: modelOnlyRouter as any })
  const pricePolicy = withPolicy({ sort: 'price' })

  const routerTurn1 = await chat(routerHarness, { ...pricePolicy, 'x-antseed-chat-session-id': 'router-switch' }, 'deepseek-v4.1-flash')
  assert.equal(routerTurn1.status, 200)
  assert.equal(routerHarness.dispatched[0]?.peerId, sellerA.peerId)

  const routerTurn2 = await chat(
    routerHarness,
    { ...pricePolicy, 'x-antseed-chat-session-id': 'router-switch', 'x-antseed-prefer-peer': sellerA.peerId },
    `${router.peerId}@alpha-route`,
  )
  assert.equal(routerTurn2.status, 200, await routerTurn2.text())
  // Dispatch 1 is the routing rank call; dispatch 2 is the inference call, which must go to sellerB.
  assert.deepEqual(routerHarness.dispatched.map((entry) => entry.peerId), [sellerA.peerId, router.peerId, sellerB.peerId])
})
