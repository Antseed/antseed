import { DEFAULT_MODEL_ROUTING_PREFERENCES } from '@antseed/node/model-routing'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { crc32, inflateSync } from 'node:zlib'
import { ANTSEED_REQUIRE_TEE_HEADER, AntseedNode, isRouteFreeByPrice, requestBodyFields, requestBodyService, type PeerInfo, type SerializedHttpRequest, type ServiceApiProtocol, type UnitBillingComponentV1 } from '@antseed/node'
import { audioSourceLengthProblem, forEachMultipartPart, referenceVideoPriceProblem, unitPriceFacts, unitRequestUsd, videoSourceLengthProblem } from '@antseed/api-adapter'
import localPlugin from '@antseed/router-local'
import { METADATA_VERSION, type ProviderAnnouncement } from '@antseed/node/discovery'
import { encodeFreeTierCapabilities } from '@antseed/node/free-tier-program'
import { BuyerProxy, parsePersistedPeers, type BuyerBalanceReader, type BuyerProxyConfig } from './buyer-proxy.js'
import { BUYER_IDENTITY_HEADER } from './request-utils.js'
import { REQUIRED_PARAMETERS_HEADER, resolvePeerRoutePlan } from './routing.js'
import { SPEND_ATTRIBUTION_HEADER } from './spend-attribution.js'
import { decodeServedSelection, ROUTE_SELECTION_HEADER, type RouteSelection } from './route-selection.js'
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

type SendRequest = (peer: PeerInfo, request: SerializedHttpRequest, options?: { buyerIdentity?: string; channelBinding?: string }) =>
  Promise<{ requestId: string; statusCode: number; headers: Record<string, string>; body: Uint8Array }>

interface Harness {
  proxy: BuyerProxy
  url: string
  dispatched: Array<{ peerId: string; headers: Record<string, string>; body?: Uint8Array; buyerIdentity?: string; channelBinding?: string }>
  /** The session hash the buyer's node reports for its connection to any seller. */
  binding: { current: string | null }
  /** The buyer's node: a test sets its own `router`, or how requests are sent. */
  node: { router: object | null; sendRequest: SendRequest; sendRequestStream?: SendRequest }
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
  const node = {
    getChannelBinding: () => binding.current,
    router: { allowsPeerForPolicy: () => true, onResult: () => {} },
    buyerIdentities: () => [{ name: 'default', address: '0x' + '1'.repeat(40) }],
    sendRequest: async (peer: PeerInfo, request: SerializedHttpRequest, options?: { buyerIdentity?: string; channelBinding?: string }) => {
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
  return { proxy, url: `http://127.0.0.1:${port}`, dispatched, binding, node }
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
  ;(h.proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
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

  ;(h.proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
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
  ;(h402.proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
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
  ;(h.proxy as any)._node.router = {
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
  ;(h.proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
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
  ;(h2.proxy as any)._node.sendRequest = (h.proxy as any)._node.sendRequest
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
  ;(h.proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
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
  ;(h.proxy as any)._node.sendRequest = answer
  // A 402 or a whole answer arrives without streaming frames, as it does from a seller.
  ;(h.proxy as any)._node.sendRequestStream = answer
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

test('model_not_found moves to the next seller with or without a gateway policy', async (t) => {
  const stale = makePeer('a', { input: 1, output: 1, trust: 95 })
  const serving = makePeer('b', { input: 2, output: 2, trust: 90 })
  const h = await startHarness(t, [stale, serving])
  ;(h.proxy as any)._refreshPeersNow = async () => {}
  ;(h.proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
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
  ;(h.proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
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

function routerClient(recommend: PeerInfo, contexts: Array<{ options?: Record<string, unknown>; candidates: Array<{ peerId?: string }> }> = [], serviceId = 'gpt-5') {
  return {
    listModels: async () => [{ id: serviceId }],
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
      const routes = [{ serviceId, peerId: recommend.peerId, provider: 'openai' }]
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

/** One provider's price per image of `img-model`. */
const images = (priceUsd: number) => ({ services: { 'img-model': { 'openai-images': { version: 1 as const, components: [{ unit: 'output_images' as const, priceUsd }] } } } })

/** A complete 1x1 PNG. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')

/** The size of an RGB or RGBA PNG; throws, as a decoder does, unless the file is complete. */
function pngSize(file: Buffer): { width: number; height: number } {
  assert.deepEqual(file.subarray(0, 8), PNG.subarray(0, 8))
  const chunks = new Map<string, Buffer>()
  for (let at = 8; at < file.length;) {
    const end = at + 8 + file.readUInt32BE(at)
    assert.equal(file.readUInt32BE(end), crc32(file.subarray(at + 4, end)))
    chunks.set(file.toString('latin1', at + 4, at + 8), file.subarray(at + 8, end))
    at = end + 4
  }
  assert.deepEqual([...chunks.keys()], ['IHDR', 'IDAT', 'IEND'])
  const header = chunks.get('IHDR')!
  const [width, height] = [header.readUInt32BE(0), header.readUInt32BE(4)]
  assert.equal(inflateSync(chunks.get('IDAT')!).length, height * (1 + width * (header[9] === 6 ? 4 : 3)))
  return { width, height }
}

/** Sends an image edit as a form that names its model in `field`. */
function edit(h: Harness, headers: Record<string, string> = {}, field = 'model', image = PNG): Promise<Response> {
  const form = new FormData()
  form.set(field, 'img-model')
  form.set('prompt', 'An ant')
  form.set('image', new Blob([image], { type: 'image/png' }), 'ant.png')
  return fetch(`${h.url}/v1/images/edits`, { method: 'POST', headers, body: form })
}

function draw(h: Harness, headers: Record<string, string> = {}, model = 'img-model'): Promise<Response> {
  return fetch(`${h.url}/v1/images/generations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ model, prompt: 'An ant' }),
  })
}

test('token price caps refuse an image seller whose token prices exceed them, pinned or automatic', async (t) => {
  const policy = withPolicy({ maxInputUsdPerMillion: 1, maxOutputUsdPerMillion: 2, maxImageUsdPerImage: 0.05 })
  const expensiveTokens = makeImagePeer('a', 0.04, 900)
  const withinCaps = makeImagePeer('b', 0.04, 1)
  const noTokenPrice: PeerInfo = { ...makeImagePeer('c', 0.04, 0), providerPricing: undefined }

  const onlyExpensive = await startHarness(t, [expensiveTokens])
  assert.equal((await draw(onlyExpensive, policy)).status, 502)
  const pinned = await draw(onlyExpensive, { ...policy, 'x-antseed-pin-peer': expensiveTokens.peerId })
  assert.equal(pinned.status, 403)
  const { error } = await pinned.json() as { error: { code: string; message: string } }
  assert.equal(error.code, 'peer_not_allowed')
  assert.match(error.message, /input price \$900 over cap \$1; output price \$900 over cap \$2/)
  assert.deepEqual(onlyExpensive.dispatched, [])

  for (const seller of [withinCaps, noTokenPrice]) {
    const h = await startHarness(t, [expensiveTokens, seller])
    assert.equal((await draw(h, policy)).status, 200, seller.displayName)
    assert.equal((await draw(h, { ...policy, 'x-antseed-pin-peer': seller.peerId })).status, 200, seller.displayName)
    assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [seller.peerId, seller.peerId])
  }
})

test('another provider\'s cached price does not count against an image offer, in either order and after a restart', async (t) => {
  const provider = { services: [] as string[], maxConcurrency: 1, currentLoad: 0 }
  const other = { ...provider, provider: 'other', services: ['elsewhere'], defaultPricing: { inputUsdPerMillion: 2, outputUsdPerMillion: 3, cachedInputUsdPerMillion: 9 } }
  // Lists no service by name, so its image model is priced by its own defaults.
  const images: ProviderAnnouncement = {
    ...provider, provider: 'openai', defaultPricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
    serviceApiProtocols: { 'img-model': ['openai-images'] },
    serviceUnitBillingModels: { 'img-model': { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0.04 }] } } },
  }
  const dataDir = await mkdtemp(join(tmpdir(), 'antseed-gateway-policy-node-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const node = new AntseedNode({ role: 'buyer', dataDir })
  const peerId = 'a'.repeat(40) as PeerInfo['peerId']
  const discover = (...providers: ProviderAnnouncement[]): PeerInfo => node['_lookupResultToPeerInfo']({
    host: '127.0.0.1', port: 6882, metadata: { peerId, version: METADATA_VERSION, providers, region: 'test', timestamp: Date.now(), signature: '' },
  })
  const paths = async (h: Harness, policy: Record<string, string>) => {
    const models = await (await fetch(`${h.url}/v1/models`, { headers: policy })).json() as { data: Array<{ id: string }> }
    return {
      automatic: (await draw(h, policy)).status,
      pinned: (await draw(h, { ...policy, 'x-antseed-pin-peer': peerId })).status,
      pinnedByModel: (await draw(h, policy, `${peerId}@img-model`)).status,
      listed: models.data.some((model) => model.id === 'img-model'),
    }
  }

  for (const seller of [discover(other, images), discover(images, other)]) {
    const live = await startHarness(t, [seller])
    const [reloaded] = parsePersistedPeers(JSON.parse(JSON.stringify(live.proxy['_peersStatePatch']())))
    assert.ok(reloaded, 'the saved seller is read back')
    for (const h of [live, await startHarness(t, [reloaded])]) {
      for (const caps of [{ maxInputUsdPerMillion: 1 }, { maxCachedInputUsdPerMillion: 0.5 }]) {
        assert.deepEqual(await paths(h, withPolicy(caps)), { automatic: 200, pinned: 200, pinnedByModel: 200, listed: true })
      }
    }
  }
  // Its own cached price still counts.
  const ownCached = discover(other, { ...images, defaultPricing: { ...images.defaultPricing, cachedInputUsdPerMillion: 4 } })
  assert.deepEqual(await paths(await startHarness(t, [ownCached]), withPolicy({ maxInputUsdPerMillion: 1 })), { automatic: 502, pinned: 403, pinnedByModel: 403, listed: false })
})

test('a cached-input cap refuses sellers that bill cached tokens at a higher input price, on every path', async (t) => {
  const policy = withPolicy({ maxCachedInputUsdPerMillion: 1 })
  const text = (input: number) => makePeer('a', { input, output: 1, trust: 80 })
  const image = (input: number) => makeImagePeer('a', 0.04, input)
  const noTokenPrice: PeerInfo = { ...image(0), providerPricing: undefined }
  for (const [seller, send, model, allowed] of [
    [text(10), chat, 'gpt-5', false], [text(1), chat, 'gpt-5', true],
    [image(10), draw, 'img-model', false], [image(1), draw, 'img-model', true], [noTokenPrice, draw, 'img-model', true],
    // Speech is priced per character: it lists no token price and bills no cached tokens.
    [makeSpeechPeer('a', 0.00003, 80), speak, 'tts-model', true],
  ] as const) {
    const h = await startHarness(t, [seller])
    assert.equal((await send(h, policy)).status, allowed ? 200 : 502, model)
    const pinned = await send(h, { ...policy, 'x-antseed-pin-peer': seller.peerId })
    assert.equal(pinned.status, allowed ? 200 : 403, model)
    if (!allowed) assert.match(await pinned.text(), /cached input price \$10 over cap \$1/)
    assert.equal((await send(h, policy, `${seller.peerId}@${model}`)).status, allowed ? 200 : 403, model)
    const models = await (await fetch(`${h.url}/v1/models`, { headers: policy })).json() as { data: Array<{ id: string }> }
    assert.deepEqual(models.data.map((entry) => entry.id), allowed ? [model] : [])
    assert.equal(h.dispatched.length, allowed ? 3 : 0, model)
  }
})

/** The buyer's own router, with `buyer.maxPricing` as set in its config. */
const buyerRouter = (maxPricing: unknown) => localPlugin.createRouter({ ANTSEED_MIN_REPUTATION: '0', ANTSEED_MAX_PRICING_JSON: JSON.stringify(maxPricing) })
const tokenPrice = (inputUsdPerMillion: number, outputUsdPerMillion: number) => ({ inputUsdPerMillion, outputUsdPerMillion })

for (const [limits, policy, maxPricing] of [
  ['the policy', { maxInputUsdPerMillion: 1, maxOutputUsdPerMillion: 2, maxCachedInputUsdPerMillion: 1 }, null],
  ['the buyer, stricter than the policy', { maxInputUsdPerMillion: 10, maxOutputUsdPerMillion: 10 }, { defaults: tokenPrice(1, 2) }],
  ['the buyer alone', null, { defaults: tokenPrice(1, 2) }],
  ['the buyer per provider and service', null, {
    defaults: tokenPrice(100, 100),
    providers: {
      over: { defaults: tokenPrice(100, 100), services: { 'img-model': tokenPrice(1, 2), 'gpt-5': tokenPrice(1, 2) } },
      within: { defaults: tokenPrice(1, 2) },
    },
  }],
] as const) {
  test(`a seller whose cheapest provider is over the price caps serves through its provider within them, on every path: caps of ${limits}`, async (t) => {
    const headers = policy ? withPolicy(policy) : {}
    const pinRefusal = maxPricing ? 502 : 403
    const start = async (peer: PeerInfo): Promise<Harness> => {
      const h = await startHarness(t, [peer])
      if (maxPricing) h.node.router = await buyerRouter(maxPricing)
      return h
    }
    const tokens = (input: number, output: number) => ({ defaults: tokenPrice(input, output) })
    const seller = (model: string, protocol: 'openai-images' | 'openai-chat-completions', over: PeerInfo['providerPricing'], extra: Partial<PeerInfo> = {}): PeerInfo => ({
      ...makePeer('a', { input: 0, output: 0, trust: 80 }),
      providers: ['over', 'within'],
      providerPricing: { ...over, within: tokens(1, 2) },
      providerServiceApiProtocols: { over: { services: { [model]: [protocol] } }, within: { services: { [model]: [protocol] } } },
      ...extra,
    })
    const imagePrices = { providerServiceUnitBillingModels: { over: images(0.04), within: images(0.05) } }
    const listed = async (h: Harness) => ((await (await fetch(`${h.url}/v1/models`, { headers })).json()) as { data: unknown[] }).data.length

    for (const [send, model, peer] of [
      [draw, 'img-model', seller('img-model', 'openai-images', { over: tokens(9, 9) }, imagePrices)],
      // Cheaper in total, but its input price alone is over the cap.
      [chat, 'gpt-5', seller('gpt-5', 'openai-chat-completions', { over: tokens(2, 0) })],
    ] as const) {
      const h = await start(peer)
      const pin = { ...headers, 'x-antseed-pin-peer': peer.peerId }
      assert.equal((await send(h, headers)).status, 200, model)
      assert.equal((await send(h, pin)).status, 200, model)
      assert.equal((await send(h, headers, `${peer.peerId}@${model}`)).status, 200, model)
      // A request of no known protocol is planned and sent the same way.
      for (const routing of [headers, pin]) {
        const res = await fetch(`${h.url}/v1/models/other`, { method: 'POST', headers: { 'content-type': 'application/json', ...routing }, body: JSON.stringify({ model }) })
        assert.equal(res.status, 200, model)
      }
      assert.deepEqual(h.dispatched.map((entry) => entry.headers['x-antseed-provider']), Array(5).fill('within'), model)
      assert.equal(await listed(h), 1, model)
      const preview = await (await fetch(`${h.url}/_antseed/route-preview?model=${model}`, { headers: withPolicy(policy ?? {}) })).json() as { candidates: Array<{ eligible: boolean }> }
      assert.deepEqual(preview.candidates.map((entry) => entry.eligible), [true], model)

      // The provider the caller names is not swapped for another one.
      const over = { 'x-antseed-provider': 'over' }
      assert.equal((await send(h, { ...headers, ...over })).status, 502, model)
      const refused = await send(h, { ...pin, ...over })
      assert.equal(refused.status, pinRefusal, model)
      assert.match(await refused.text(), maxPricing ? /outside your buyer routing policy/ : /input price \$\d+ over cap \$1/)
      assert.equal(h.dispatched.length, 5, model)

      const allOver = await start({ ...peer, providerPricing: { over: tokens(9, 9), within: tokens(9, 9) } })
      assert.equal((await send(allOver, headers)).status, 502, model)
      assert.equal((await send(allOver, pin)).status, pinRefusal, model)
      assert.equal(await listed(allOver), 0, model)
      assert.deepEqual(allOver.dispatched, [])
    }
  })
}

test('a paid router is offered the name of a model that is within the buyer\'s own price caps', async (t) => {
  const seller: PeerInfo = {
    ...makePeer('a', { input: 1, output: 2, trust: 80 }),
    providerPricing: { openai: { defaults: tokenPrice(1, 2), services: { 'glm-5.3': tokenPrice(2, 0), 'glm-5-3': tokenPrice(1, 2) } } },
    providerServiceApiProtocols: { openai: { services: { 'glm-5.3': ['openai-chat-completions'], 'glm-5-3': ['openai-chat-completions'] } } },
  }
  const router = makeRoutingPeer('d')
  for (const headers of [{}, withPolicy({ maxInputUsdPerMillion: 10, maxOutputUsdPerMillion: 10 })]) {
    const contexts: Array<{ candidates: Array<{ peerId?: string; serviceId?: string }> }> = []
    const h = await startHarness(t, [seller, router], { modelRoutingClient: routerClient(seller, contexts, 'glm-5-3') as any })
    h.node.router = await buyerRouter({ defaults: tokenPrice(1, 2) })
    const res = await chat(h, headers, `${router.peerId}@alpha-route`)
    assert.equal(res.status, 200, await res.text())
    assert.deepEqual(contexts[0]!.candidates.map((candidate) => candidate.serviceId), ['glm-5-3'])
  }
})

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

test('a buyer\'s router that reads the request is asked about the real one, for a paid router\'s candidates and direct requests', async (t) => {
  const services = { 'glm-5.3': tokenPrice(2, 0), 'glm-5-3': tokenPrice(1, 2) }
  const seller: PeerInfo = {
    ...makePeer('a', { input: 1, output: 2, trust: 80 }),
    providerPricing: { openai: { defaults: tokenPrice(1, 2), services } },
    providerServiceApiProtocols: { openai: { services: { 'glm-5.3': ['openai-chat-completions'], 'glm-5-3': ['openai-chat-completions'] } } },
  }
  const router = makeRoutingPeer('d')
  for (const headers of [{}, withPolicy({ maxInputUsdPerMillion: 10, maxOutputUsdPerMillion: 10 })]) {
    const contexts: Array<{ candidates: Array<{ peerId?: string; serviceId?: string }> }> = []
    const h = await startHarness(t, [seller, router], { modelRoutingClient: routerClient(seller, contexts, 'glm-5-3') as any })
    const { node } = h
    node.sendRequestStream = (peer: PeerInfo, request: SerializedHttpRequest) => node.sendRequest(peer, request)
    // Allows only streamed requests, and only at an input price of $1 or less.
    node.router = {
      allowsPeerForPolicy: (req: SerializedHttpRequest) => {
        const body = JSON.parse(Buffer.from(req.body).toString('utf8')) as { model: keyof typeof services; stream?: boolean }
        return body.stream === true && services[body.model].inputUsdPerMillion <= 1
      },
      onResult: () => {},
    }
    const send = (model: string, stream: boolean) => fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ model, messages: [], stream }),
    })
    const routed = await send(`${router.peerId}@alpha-route`, true)
    assert.equal(routed.status, 200, await routed.text())
    assert.deepEqual(contexts[0]!.candidates.map((candidate) => candidate.serviceId), ['glm-5-3'])
    for (const model of ['glm-5.3', `${seller.peerId}@glm-5.3`]) {
      const direct = await send(model, true)
      assert.equal(direct.status, 200, await direct.text())
    }
    const sent = h.dispatched.filter((entry) => entry.peerId === seller.peerId)
    assert.deepEqual(sent.map((entry) => JSON.parse(Buffer.from(entry.body!).toString('utf8')).model), Array(3).fill('glm-5-3'))

    const refused = await send(`${router.peerId}@alpha-route`, false)
    assert.equal(refused.status, 422)
    assert.equal(((await refused.json()) as any).error.code, 'no_eligible_candidates')
    assert.equal((await send('glm-5.3', false)).status, 502)
    assert.equal(h.dispatched.filter((entry) => entry.peerId === seller.peerId).length, 3)
  }
})

for (const [router, input, hooks, allowed] of [
  ['refuses a seller the pricing check of a router without a policy check refuses', 9, ['pricing'], false],
  ['allows a seller the pricing check of a router without a policy check allows', 1, ['pricing'], true],
  // The documented contract: the pricing check is used only when there is no policy check.
  ['allows a seller the policy check allows, without asking the pricing check that refuses it', 9, ['policy', 'pricing'], true],
  ['lists the models of a seller the policy check allows only streamed requests to', 9, ['policy'], true],
] as Array<[string, number, string[], boolean]>) {
  test(`the buyer\'s router ${router}, on every path`, async (t) => {
    const seller = makePeer('b', { input, output: input, trust: 80 })
    const routingPeer = makeRoutingPeer('d')
    const pricing = await buyerRouter({ defaults: tokenPrice(2, 2) }) as unknown as { allowsPeerForPricing: (req: SerializedHttpRequest, peer: PeerInfo) => boolean }
    for (const headers of [{}, withPolicy({ maxInputUsdPerMillion: 10 })]) {
      const h = await startHarness(t, [seller, routingPeer], { modelRoutingClient: routerClient(seller) as any })
      const { node } = h
      node.sendRequestStream = (peer: PeerInfo, request: SerializedHttpRequest) => node.sendRequest(peer, request)
      let priced = 0
      node.router = {
        ...(hooks.includes('policy') ? { allowsPeerForPolicy: (req: SerializedHttpRequest) => JSON.parse(Buffer.from(req.body).toString('utf8')).stream === true } : {}),
        ...(hooks.includes('pricing') ? { allowsPeerForPricing: (req: SerializedHttpRequest, peer: PeerInfo) => { priced += 1; return pricing.allowsPeerForPricing(req, peer) } } : {}),
        onResult: () => {},
      }
      const statuses: number[] = []
      for (const model of ['gpt-5', `${seller.peerId}@gpt-5`, `${routingPeer.peerId}@alpha-route`]) {
        const res = await fetch(`${h.url}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify({ model, messages: [], stream: true }),
        })
        statuses.push(res.status)
        await res.text()
      }
      assert.deepEqual(statuses, allowed ? [200, 200, 200] : [502, 502, 422])
      // A refused request pays for no ranking either.
      assert.deepEqual(h.dispatched.map((entry) => entry.peerId), allowed ? [seller.peerId, seller.peerId, routingPeer.peerId, seller.peerId] : [])
      assert.deepEqual(await previewed(h, 'gpt-5'), [allowed])
      assert.equal(priced > 0, !hooks.includes('policy'))
      if (Object.keys(headers).length === 0) continue
      const list = async (query = '') => ((await (await fetch(`${h.url}/v1/models${query}`, { headers })).json()) as { data: Array<{ id: string; peers: Array<{ models?: string[] }> }> }).data
      assert.deepEqual((await list()).map((entry) => entry.id), allowed ? ['gpt-5'] : [])
      assert.deepEqual((await list('?type=router')).map((entry) => entry.peers[0]!.models), [allowed ? ['gpt-5'] : []])
      assert.equal(priced > 0, !hooks.includes('policy'))
    }
  })
}

test('an image edit sent as a form is held to the buyer\'s cap on the price of its model, not of its provider', async (t) => {
  const image = { services: { 'img-model': { supportedParameters: ['image'] } } }
  const seller = (providerDefault: number, model: number): PeerInfo => ({
    ...makeImagePeer('a', 0.04, 9),
    providers: ['first', 'second'],
    providerPricing: { first: { defaults: tokenPrice(9, 9) }, second: { defaults: tokenPrice(providerDefault, providerDefault), services: { 'img-model': tokenPrice(model, model) } } },
    providerServiceApiProtocols: { first: { services: { 'img-model': ['openai-images'] } }, second: { services: { 'img-model': ['openai-images'] } } },
    providerServiceCapabilities: { first: image, second: image },
    providerServiceUnitBillingModels: { first: images(0.05), second: images(0.04) },
  })
  for (const [peer, pinned, automatic] of [[seller(1, 9), 502, 422], [seller(9, 1), 200, 200]] as const) {
    const h = await startHarness(t, [peer])
    h.node.router = await buyerRouter({ defaults: tokenPrice(2, 2) })
    for (const field of ['model', 'service']) {
      for (const [headers, status] of [[{ 'x-antseed-pin-peer': peer.peerId }, pinned], [{}, automatic]] as Array<[Record<string, string>, number]>) {
        const res = await edit(h, headers, field)
        assert.equal(res.status, status, `${field}: ${await res.text()}`)
      }
    }
    assert.deepEqual(h.dispatched.map((entry) => entry.headers['x-antseed-provider']), pinned === 200 ? Array(4).fill('second') : [])
  }
})

test('the buyer\'s cached-input cap is held against the input price of a provider that lists no cached price', async (t) => {
  const services = { services: { 'gpt-5': ['openai-chat-completions' as const] } }
  const seller: PeerInfo = {
    ...makePeer('a', { input: 0, output: 0, trust: 80 }),
    providers: ['over', 'uncached'],
    providerPricing: { over: { defaults: tokenPrice(11, 0) }, uncached: { defaults: tokenPrice(9, 5) } },
    providerServiceApiProtocols: { over: services, uncached: services },
  }
  const h = await startHarness(t, [seller])
  h.node.router = await buyerRouter({ defaults: { ...tokenPrice(10, 10), cachedInputUsdPerMillion: 1 } })
  assert.equal((await chat(h)).status, 502)
  assert.equal((await chat(h, { 'x-antseed-pin-peer': seller.peerId })).status, 502)
  assert.equal(h.dispatched.length, 0)
  h.node.router = await buyerRouter({ defaults: tokenPrice(10, 10) })
  assert.equal((await chat(h)).status, 200)
  assert.deepEqual(h.dispatched.map((entry) => entry.headers['x-antseed-provider']), ['uncached'])
})

test('an uploaded image is read as often for many sellers as for one', async (t) => {
  let reads = 0
  const decode = TextDecoder.prototype.decode
  t.mock.method(TextDecoder.prototype, 'decode', function (this: InstanceType<typeof TextDecoder>, ...args: Parameters<typeof decode>) {
    if (this.encoding === 'windows-1252') reads += 1
    return decode.apply(this, args)
  })
  // Under its own name and under another one, for which the body is rewritten.
  for (const service of ['img-model', 'openai/img-model']) {
    const counts: number[] = []
    for (const seeds of ['a', 'abcdef']) {
      const h = await startHarness(t, [...seeds].map((seed): PeerInfo => ({
        ...makeImagePeer(seed, 0.04, 1),
        providerServiceApiProtocols: { openai: { services: { [service]: ['openai-images'] } } },
        providerServiceCapabilities: { openai: { services: { [service]: { supportedParameters: ['image'] } } } },
        providerServiceUnitBillingModels: { openai: { services: { [service]: images(0.04).services['img-model'] } } },
      })))
      h.node.router = await buyerRouter({ defaults: tokenPrice(2, 2) })
      reads = 0
      const res = await edit(h)
      assert.equal(res.status, 200, await res.text())
      counts.push(reads)
    }
    assert.ok(counts[0]! > 0)
    assert.equal(counts[1], counts[0], service)
  }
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

  // A paid router's pick stays on the service and provider it names, whatever the policy prefers.
  for (const protocol of [null, 'openai-chat-completions'] as const) {
    const plan = (service: string, provider: string, exactServiceOnly: boolean, serviceFilterMode: 'strict' | 'lenient') =>
      resolvePeerRoutePlan(multiAliasPeer, protocol, service, provider, { exactServiceOnly, serviceFilterMode, isPreferredOffer: (_peer, offer) => offer.serviceId === 'cheap/gpt-5' })
    for (const mode of ['strict', 'lenient'] as const) {
      assert.equal(plan('expensive/gpt-5', 'openai', false, mode)?.serviceId, 'cheap/gpt-5')
      assert.equal(plan('expensive/gpt-5', 'openai', true, mode)?.serviceId, 'expensive/gpt-5')
      assert.equal(plan('expensive/gpt-5', 'gone', true, mode), null)
    }
    assert.equal(plan('gpt-5', 'openai', true, 'strict'), null)
    // A model the seller no longer lists: only a direct pin still reaches it.
    assert.equal(plan('kimi-k3', 'openai', true, 'lenient'), null)
    assert.equal(plan('kimi-k3', 'openai', false, 'lenient')?.provider, 'openai')
  }
})

/** A chat seller of these services, each with its price and the optional parameters it takes. */
function makeChatSeller(seed: string, services: Record<string, number>, supportedParameters: string[] = []): PeerInfo {
  const each = <T>(value: (usd: number) => T) => ({ services: Object.fromEntries(Object.entries(services).map(([service, usd]) => [service, value(usd)])) })
  return {
    ...makePeer(seed, { input: 1, output: 1, trust: 80 }),
    providerPricing: { openai: { defaults: tokenPrice(1, 1), ...each((usd) => tokenPrice(usd, usd)) } },
    providerServiceApiProtocols: { openai: each(() => ['openai-chat-completions' as const]) },
    providerServiceCapabilities: { openai: each(() => ({ supportedParameters })) },
  }
}

const sentModels = (h: Harness) => h.dispatched.map((entry) => [entry.peerId, JSON.parse(Buffer.from(entry.body!).toString('utf8')).model])

for (const [name, pinned] of [['a seller', true], ['a model', false]] as const) {
  const seller = makeChatSeller('a', { 'glm-5.3': 1, 'glm-5-3': 3 }, ['tools'])
  const other = makeChatSeller('b', { 'kimi-k3': 2 }, ['tools'])
  const picks = [[seller, 'glm-5.3'], [other, 'kimi-k3']].map(([peer, serviceId]) =>
    ({ serviceId, provider: 'openai', ...(pinned ? { peerId: (peer as PeerInfo).peerId } : {}) }))

  /** A buyer whose paid router picks the first `count` of `picks`, both on its list; `onRanked` changes things before they are used. */
  const startRanked = async (t: TestContext, count: number, onRanked: (h: Harness, peers: PeerInfo[]) => void) => {
    const ranker = makeRoutingPeer('d')
    const peers = [seller, other, ranker]
    const h: Harness = await startHarness(t, peers, {
      modelRoutingClient: {
        listModels: async () => [{ id: 'glm-5.3' }, { id: 'kimi-k3' }],
        selectRoute: async (_request: SerializedHttpRequest, _peers: PeerInfo[], context: any) => {
          assert.deepEqual(context.candidates.map((candidate: { serviceId: string }) => candidate.serviceId).sort(), ['glm-5.3', 'kimi-k3'])
          assert.equal(context.acceptRecommendations(picks.slice(0, count)), true)
          onRanked(h, peers)
          return picks.slice(0, count)
        },
      } as any,
    })
    ;(h.proxy as any)._defaultRouter = {
      kind: 'router', service: { peerId: ranker.peerId, provider: 'alpha', serviceId: 'alpha-route' },
      allowedModels: ['glm-5.3', 'kimi-k3'].map((serviceId) => ({ provider: 'openai', serviceId })),
    }
    return h
  }
  // Refused with nothing sent, or served by the next pick alone.
  const outcomes: Array<[number, number, string[][]]> = [[1, 502, []], [2, 200, [[other.peerId, 'kimi-k3']]]]
  const needsTools = { 'x-antseed-required-parameters': 'tools' }

  for (const headers of [{}, needsTools] as Array<Record<string, string>>) {
    test(`a paid router's pick of ${name} the buyer's router no longer allows is refused, never sent to another name of the model${headers === needsTools ? ', also when it needs a parameter' : ''}`, async (t) => {
      for (const [count, status, sent] of outcomes) {
        let ranked = false
        const h = await startRanked(t, count, () => { ranked = true })
        // Allows the cheaper name until it is picked (pinned, or ranked), and only the dearer one from then on.
        h.node.router = {
          allowsPeerForPolicy: (req: SerializedHttpRequest, peer: PeerInfo) => peer.peerId !== seller.peerId
            || JSON.parse(Buffer.from(req.body).toString('utf8')).model === ((pinned ? req.headers['x-antseed-pin-peer'] : ranked) ? 'glm-5-3' : 'glm-5.3'),
          onResult: () => {},
        }
        const res = await chat(h, headers, 'antseed')
        assert.equal(res.status, status, await res.text())
        assert.deepEqual(sentModels(h), sent)
      }
    })
  }

  const unrelated = makeChatSeller('a', { 'other-model': 1 })
  const moved: PeerInfo = {
    ...unrelated,
    providers: ['openai', 'second'],
    providerPricing: { ...unrelated.providerPricing, second: { defaults: tokenPrice(1, 1) } },
    providerServiceApiProtocols: { ...unrelated.providerServiceApiProtocols, second: { services: { 'glm-5.3': ['openai-chat-completions'] } } },
  }
  const drawn: PeerInfo = { ...makeChatSeller('a', { 'glm-5.3': 1 }), providerServiceApiProtocols: { openai: { services: { 'glm-5.3': ['openai-images'] } } } }
  const pin = { 'x-antseed-pin-peer': seller.peerId, 'x-antseed-provider': 'openai' }
  for (const [change, changed, headers, direct] of [
    ['its seller withdrew', unrelated, {}, [[pin, 200]]],
    ['its seller moved to another provider', moved, {}, [[pin, 200]]],
    ['its seller moved behind another API', drawn, {}, [[{}, 400]]],
    ['whose seller dropped a parameter the request needs', makeChatSeller('a', { 'glm-5.3': 1, 'glm-5-3': 3 }), needsTools, [[needsTools, 422], [{ ...needsTools, ...pin }, 422]]],
  ] as Array<[string, PeerInfo, Record<string, string>, Array<[Record<string, string>, number]>]>) {
    test(`a paid router's pick of ${name} ${change} after the ranking is not sent, and the next pick is tried`, async (t) => {
      for (const [count, status, sent] of outcomes) {
        const h = await startRanked(t, count, (_h, peers) => { peers[0] = changed })
        const res = await chat(h, headers, 'antseed')
        assert.equal(res.status, status, await res.text())
        assert.deepEqual(sentModels(h), sent)
        // A request that names the model itself is answered as before: a pin still reaches its seller.
        for (const [own, expected] of direct) {
          h.dispatched.length = 0
          const res = await chat(h, own, 'glm-5.3')
          assert.equal(res.status, expected, await res.text())
          assert.deepEqual(sentModels(h), expected === 200 ? [[seller.peerId, 'glm-5.3']] : [])
        }
      }
    })
  }

  test(`a paid router's pick of ${name} its seller itself refuses with a 422 is not followed by another purchase`, async (t) => {
    const h = await startRanked(t, 2, () => {})
    const { sendRequest } = h.node
    h.node.sendRequest = async (...args: Parameters<typeof sendRequest>) => ({ ...await sendRequest(...args), statusCode: 422 })
    assert.equal((await chat(h, needsTools, 'antseed')).status, 422)
    assert.deepEqual(sentModels(h), [[seller.peerId, 'glm-5.3']])
  })
}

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
  const send = (h.proxy as any)._node.sendRequest
  ;(h.proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest, options?: { buyerIdentity?: string }) => {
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
  ;(h.proxy as any)._node.router = { allowsPeerForPolicy: (_req: unknown, peer: PeerInfo) => peer.peerId === cheap.peerId, onResult: () => {} }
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

function speak(h: Harness, headers: Record<string, string> = {}, model = 'tts-model'): Promise<Response> {
  return fetch(`${h.url}/v1/audio/speech`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ model, input: 'Hello there.' }),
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
  ;(h.proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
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

/** Whether the route preview calls each seller of a model usable. */
async function previewed(h: Harness, model: string, policy: RoutingPolicy = {}): Promise<boolean[]> {
  const res = await fetch(`${h.url}/_antseed/route-preview?model=${model}`, { headers: withPolicy(policy) })
  return (await res.json() as { candidates: Array<{ eligible: boolean }> }).candidates.map((entry) => entry.eligible)
}

test('a router that judges image requests by path lists and routes compliant image offers', async (t) => {
  const single = makeImagePeer('a', 0.04, 3)
  const byPathLimit = (req: SerializedHttpRequest, peer: PeerInfo) => {
    const provider = req.headers['x-antseed-provider'] ?? ''
    const input = peer.providerPricing?.[provider]?.defaults?.inputUsdPerMillion ?? Number.POSITIVE_INFINITY
    return req.path.startsWith('/v1/images/') ? input <= 5 : input <= 1
  }
  for (const checks of [{ allowsPeerForPolicy: byPathLimit }, { allowsPeerForPricing: byPathLimit }]) {
    const hSingle = await startHarness(t, [single])
    hSingle.node.router = { ...checks, onResult: () => {} }
    assert.equal((await draw(hSingle)).status, 200)
    assert.equal((await draw(hSingle, { 'x-antseed-pin-peer': single.peerId })).status, 200)
    const listed = (await (await fetch(`${hSingle.url}/v1/models`)).json()) as { data: Array<{ id: string }> }
    assert.deepEqual(listed.data.map((entry) => entry.id), ['img-model'])
    assert.deepEqual(await previewed(hSingle, 'img-model'), [true])
  }

  const multi: PeerInfo = {
    ...makeImagePeer('b', 0.04, 1),
    providers: ['chat-only', 'image-only'],
    providerPricing: { 'chat-only': { defaults: tokenPrice(1, 1) }, 'image-only': { defaults: tokenPrice(1, 1) } },
    providerServiceApiProtocols: {
      'chat-only': { services: { 'img-model': ['openai-images'] } },
      'image-only': { services: { 'img-model': ['openai-images'] } },
    },
    providerServiceUnitBillingModels: {
      'chat-only': images(0.04),
      'image-only': images(0.01),
    },
  }
  const hMulti = await startHarness(t, [multi])
  hMulti.node.router = {
    allowsPeerForPolicy: (req: SerializedHttpRequest) => req.headers['x-antseed-provider'] === (req.path.startsWith('/v1/images/') ? 'image-only' : 'chat-only'),
    onResult: () => {},
  }
  assert.equal((await draw(hMulti)).status, 200)
  assert.equal((await draw(hMulti, { 'x-antseed-pin-peer': multi.peerId })).status, 200)
  // The preview chooses the same provider: the other one is refused.
  assert.deepEqual(await previewed(hMulti, 'img-model'), [true])
  assert.deepEqual(hMulti.dispatched.map((entry) => entry.headers['x-antseed-provider']), ['image-only', 'image-only'])
})

test('an image model is listed when the buyer\'s router allows either image request its seller takes', async (t) => {
  const takes = (supportedParameters?: string[]): PeerInfo['providerServiceCapabilities'] =>
    ({ openai: { services: { 'img-model': supportedParameters ? { supportedParameters } : {} } } })
  const editor: PeerInfo = { ...makeImagePeer('a', 0.04, 1), providerServiceCapabilities: takes(['image']) }
  const generation = (req: SerializedHttpRequest) => req.path === '/v1/images/generations'
  /** The image a form uploads, decoded: throws when it is not a complete one. */
  const uploaded = (req: SerializedHttpRequest) => {
    let file = Buffer.alloc(0)
    forEachMultipartPart(req.body, req.headers['content-type'], (part) => {
      if (part.isFile && part.name === 'image') file = Buffer.from(req.body.subarray(part.start, part.end))
    })
    return pngSize(file)
  }
  // As a router that reads the form sees it: every part a client's edit has.
  const formEdit = (req: SerializedHttpRequest) => req.path === '/v1/images/edits'
    && (req.headers['content-type'] ?? '').startsWith('multipart/form-data;')
    && requestBodyService(req) === 'img-model'
    && typeof requestBodyFields(req)?.['prompt'] === 'string'
    && uploaded(req).width <= 1024
  const listed = async (h: Harness, headers: Record<string, string> = {}) =>
    ((await (await fetch(`${h.url}/v1/models`, { headers })).json()) as { data: Array<{ id: string }> }).data.map((entry) => entry.id)

  for (const [seller, allows, expected] of [
    [editor, formEdit, ['img-model']],
    [editor, generation, ['img-model']],
    [editor, () => false, []],
    // These sellers take no input image, so nothing they offer is allowed.
    [makeImagePeer('b', 0.04, 1), formEdit, []],
    [{ ...editor, providerServiceCapabilities: takes() }, formEdit, []],
    [{ ...editor, providerServiceCapabilities: takes([]) }, formEdit, []],
    [{ ...editor, providerServiceCapabilities: takes(['prompt']) }, formEdit, []],
  ] as Array<[PeerInfo, (req: SerializedHttpRequest) => boolean, string[]]>) {
    for (const router of [{ allowsPeerForPolicy: allows }, { allowsPeerForPricing: allows }]) {
      const h = await startHarness(t, [seller])
      h.node.router = { ...router, onResult: () => {} }
      assert.deepEqual(await listed(h), expected)
      // The preview of a model means the same by usable as the list.
      assert.deepEqual(await previewed(h, 'img-model'), [expected.length > 0])
      if (seller !== editor) continue
      assert.equal((await draw(h)).status, allows === generation ? 200 : 502)
      assert.equal((await edit(h)).status, allows === formEdit ? 200 : 422)
      assert.equal((await edit(h, { 'x-antseed-pin-peer': seller.peerId })).status, allows === formEdit ? 200 : 502)
    }
  }

  // A router that can't decode the image refuses the edit, or fails and takes the whole list with it.
  const refusing = (req: SerializedHttpRequest) => { try { return formEdit(req) } catch { return false } }
  const chatSeller = makePeer('c', { input: 1, output: 1, trust: 80 })
  for (const [hook, allows] of [['allowsPeerForPolicy', refusing], ['allowsPeerForPricing', refusing], ['allowsPeerForPolicy', formEdit], ['allowsPeerForPricing', formEdit]] as const) {
    const h = await startHarness(t, [editor, chatSeller])
    h.node.router = { [hook]: (req: SerializedHttpRequest) => req.path === '/v1/chat/completions' || allows(req), onResult: () => {} }
    const list = await fetch(`${h.url}/v1/models`)
    assert.equal(list.status, 200, await list.clone().text())
    assert.deepEqual((await list.json() as { data: Array<{ id: string }> }).data.map((entry) => entry.id).sort(), ['gpt-5', 'img-model'])
    assert.equal((await edit(h)).status, 200)
    assert.equal((await edit(h, { 'x-antseed-pin-peer': editor.peerId })).status, 200)
  }

  // The cheaper provider is over the policy's cap, in either order.
  const policy = withPolicy({ maxInputUsdPerMillion: 2 })
  const image = { services: { 'img-model': { supportedParameters: ['image'] } } }
  const protocols = { services: { 'img-model': ['openai-images' as const] } }
  for (const providers of [['over', 'within'], ['within', 'over']]) {
    const seller: PeerInfo = {
      ...editor,
      providers,
      providerPricing: { over: { defaults: tokenPrice(9, 1) }, within: { defaults: tokenPrice(1, 1) } },
      providerServiceApiProtocols: { over: protocols, within: protocols },
      providerServiceCapabilities: { over: image, within: image },
      providerServiceUnitBillingModels: { over: images(0.04), within: images(0.05) },
    }
    const h = await startHarness(t, [seller])
    h.node.router = { allowsPeerForPricing: formEdit, onResult: () => {} }
    const pin = { ...policy, 'x-antseed-pin-peer': seller.peerId }
    assert.deepEqual(await listed(h, policy), ['img-model'])
    assert.equal((await edit(h, policy)).status, 200)
    assert.equal((await edit(h, pin)).status, 200)
    assert.equal((await edit(h, { ...pin, 'x-antseed-provider': 'over' })).status, 403)
    assert.deepEqual(h.dispatched.map((entry) => entry.headers['x-antseed-provider']), ['within', 'within'])
  }
})

test('a router that reads what a request of each kind needs lists and previews its model beside a chat model', async (t) => {
  const chatSeller = makePeer('c', { input: 1, output: 1, trust: 80 })
  for (const [protocol, reads, capabilities] of [
    ['openai-images', (body) => body.prompt.length > 0],
    ['openai-audio-speech', (body) => body.input.length <= 4096 && body.voice.length > 0],
    ['openai-audio-speech', (body) => body.input.length <= 4096 && body.voice === 'af_sky', { speech: { voices: ['af_sky'] } }],
    ['typesafe-systemone', (body) => body.state.length > 0 && Object.keys(body.questions).length > 0],
    ['venice-video', (body) => body.prompt.length > 0 && body.duration.endsWith('s')],
    ['venice-video', (body) => body.duration === '10s', { video: { durationsSeconds: [10] } }],
    ['fal-video', (body) => body.prompt.length > 0 && body.duration.toFixed(0) === '5'],
  ] as Array<[string, (body: any) => boolean, object?]>) {
    const seller = {
      ...makePeer('a', { input: 1, output: 1, trust: 80 }),
      providerServiceApiProtocols: { openai: { services: { 'some-model': [protocol] } } },
      ...(capabilities ? { providerServiceCapabilities: { openai: { services: { 'some-model': capabilities } } } } : {}),
    } as PeerInfo
    for (const hook of ['allowsPeerForPolicy', 'allowsPeerForPricing']) {
      const h = await startHarness(t, [seller, chatSeller])
      h.node.router = {
        [hook]: (req: SerializedHttpRequest) => {
          const body = JSON.parse(Buffer.from(req.body).toString('utf8'))
          return req.path === '/v1/chat/completions' ? body.messages.length > 0 : reads(body)
        },
        onResult: () => {},
      }
      const list = await fetch(`${h.url}/v1/models`)
      assert.equal(list.status, 200, `${protocol}: ${await list.clone().text()}`)
      assert.deepEqual((await list.json() as { data: Array<{ id: string }> }).data.map((entry) => entry.id).sort(), ['gpt-5', 'some-model'], protocol)
      assert.deepEqual(await previewed(h, 'some-model'), [true], protocol)
    }
  }
})

for (const [protocol, path, duration] of [['fal-video', '/fal/v1/video/queue', 5], ['venice-video', '/api/v1/video/queue', '5s']] as const) {
  for (const [name, requiredInputs, media, fields] of [
    ['a reference and a first frame', ['video', 'reference_image', 'first_frame'], { image_url: 'a', start_image_url: 'b' }],
    ['a first frame beside an optional reference', ['video', 'first_frame'], { start_image_url: 'b' }],
    ['reference elements', ['video', 'reference_image'], { elements: [{ frontal_image_url: 'a' }] }],
    // A seller can list both reference fields, and announces the same whichever it requires.
    ['a reference, with an optional source and optional elements', ['reference_image'], { image_url: 'a' }, ['video_url', 'image_url', 'elements']],
    ['reference elements, with an optional source and an optional image', ['reference_image'], { elements: [{ frontal_image_url: 'a' }] }, ['video_url', 'image_url', 'elements']],
    ['a first frame, with an optional source and reference', ['first_frame'], { start_image_url: 'b' }, ['video_url', 'image_url', 'start_image_url']],
    ['a first frame and reference elements', ['video', 'first_frame', 'reference_image'], { image_url: 'b', elements: [{ frontal_image_url: 'a' }] }, ['video_url', 'image_url', 'elements']],
    ['reference elements and a first frame', ['video', 'reference_image', 'first_frame'], { image_url: 'b', elements: [{ frontal_image_url: 'a' }] }, ['video_url', 'image_url', 'elements']],
  ] as Array<[string, string[], Record<string, unknown>, string[]?]>) {
    test(`a router that needs every input a ${protocol} edit requires lists, previews and routes it: ${name}`, async (t) => {
      const seller = {
        ...makePeer('a', { input: 1, output: 1, trust: 80 }),
        providerServiceApiProtocols: { openai: { services: { 'some-model': [protocol] } } },
        providerServiceCapabilities: { openai: { services: { 'some-model': {
          video: { inputs: ['video', 'reference_image', 'first_frame'], requiredInputs, durationsSeconds: [5] },
          supportedParameters: ['prompt', 'duration', ...(fields ?? ['video_url', ...('elements' in media ? ['elements'] : ['image_url', 'start_image_url'])])],
        } } } },
      } as PeerInfo
      const h = await startHarness(t, [seller, makePeer('c', { input: 1, output: 1, trust: 80 })])
      h.node.router = {
        allowsPeerForPolicy: (req: SerializedHttpRequest) => {
          const body = JSON.parse(Buffer.from(req.body).toString('utf8'))
          return req.path === '/v1/chat/completions'
            || ((!requiredInputs.includes('video') || !!body.video_url) && Object.keys(media).every((field) => field === 'elements' ? !!body.elements?.[0]?.frontal_image_url : typeof body[field] === 'string'))
        },
        onResult: () => {},
      }
      const list = await (await fetch(`${h.url}/v1/models`)).json() as { data: Array<{ id: string }> }
      assert.deepEqual(list.data.map((entry) => entry.id).sort(), ['gpt-5', 'some-model'])
      assert.deepEqual(await previewed(h, 'some-model'), [true])
      for (const pin of [{}, { 'x-antseed-pin-peer': seller.peerId }] as Array<Record<string, string>>) {
        const res = await fetch(`${h.url}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...pin },
          body: JSON.stringify({ model: 'some-model', prompt: 'An ant', duration, video_url: 'v', ...media }),
        })
        assert.equal(res.status, 200, await res.text())
      }
    })
  }

  for (const [name, video] of [
    ['an unknown required input', { requiredInputs: ['other'] }],
    ['a required input that is no list', { requiredInputs: 'video' }],
    ['a required input inside another list', { requiredInputs: [['audio']] }],
    ['a required input listed twice', { requiredInputs: ['audio', 'audio'] }],
    ['a negative source length', { requiredInputs: ['video'], durationsSeconds: [-1] }],
    ['a source length past 32 bits', { requiredInputs: ['video'], durationsSeconds: [4294967296] }],
    ['a negative audio length', { requiredInputs: ['audio'], durationsSeconds: [-1] }],
    ['a huge audio length', { requiredInputs: ['audio'], durationsSeconds: [1e20] }],
    ['a fraction of a second', { requiredInputs: ['audio'], durationsSeconds: [1.5] }],
    ['a negative length and no required input', { durationsSeconds: [-1] }],
    ['a negative length after a valid one', { durationsSeconds: [5, -1] }],
    ['lengths that are no list', { durationsSeconds: 5 }],
    ['null lengths', { durationsSeconds: null }],
    ['null required inputs', { requiredInputs: null }],
  ] as Array<[string, object]>) {
    test(`a saved ${protocol} offer with ${name} is left out after a restart, and the other models stay listed`, async (t) => {
      const h = await startHarness(t, [])
      const saved = {
        ...makePeer('a', { input: 1, output: 1, trust: 80 }),
        providerServiceApiProtocols: { openai: { services: { 'some-model': [protocol] } } },
        providerServiceCapabilities: { openai: { services: { 'some-model': { video } } } },
      }
      const proxy = h.proxy as any
      await writeFile(proxy._stateFile, JSON.stringify({ peersUpdatedAt: Date.now(), discoveredPeers: [saved, makePeer('c', { input: 1, output: 1, trust: 80 })] }))
      await proxy._hydratePeersFromStateFile()
      delete proxy._getPeers
      const list = await fetch(`${h.url}/v1/models`)
      assert.equal(list.status, 200, await list.clone().text())
      assert.deepEqual((await list.json() as { data: Array<{ id: string }> }).data.map((entry) => entry.id), ['gpt-5'])
      assert.deepEqual(await previewed(h, 'some-model'), [false])
      assert.deepEqual(await previewed(h, 'gpt-5'), [true])
    })
  }

  test(`a ${protocol} model is listed and previewed when the buyer's router allows any of its lengths`, async (t) => {
    const inSeconds = (seconds: number) => typeof duration === 'string' ? `${seconds}s` : seconds
    for (const [requiredInputs, lengthProblem] of [
      [undefined, () => null],
      [['video'], (body, seconds) => videoSourceLengthProblem(body.video_url, seconds)],
      [['audio'], (body, seconds) => audioSourceLengthProblem(body.audio_url, seconds)],
    ] as Array<[string[] | undefined, (body: any, seconds: string | number) => string | null]>) {
      for (const [durationsSeconds, allowed, listed, asked] of [
        [[10, 5], 5, true, [10, 5]],
        [[5, 10], 5, true, [5]],
        [[10, 10, 5], 5, true, [10, 5]],
        [[10, 5], 8, false, [10, 5]],
        [[], 5, true, [5]],
      ] as Array<[number[], number, boolean, number[]]>) {
        const seller = {
          ...makePeer('a', { input: 1, output: 1, trust: 80 }),
          providerServiceApiProtocols: { openai: { services: { 'some-model': [protocol] } } },
          providerServiceCapabilities: { openai: { services: { 'some-model': { video: { durationsSeconds, ...(requiredInputs ? { inputs: requiredInputs, requiredInputs } : {}) } } } } },
        } as PeerInfo
        const h = await startHarness(t, [seller, makePeer('c', { input: 1, output: 1, trust: 80 })])
        const samples: unknown[] = []
        const problems: Array<string | null> = []
        h.node.router = {
          allowsPeerForPolicy: (req: SerializedHttpRequest) => {
            if (req.path === '/v1/chat/completions') return true
            const body = JSON.parse(Buffer.from(req.body).toString('utf8'))
            samples.push(body.duration)
            problems.push(lengthProblem(body, body.duration))
            return body.duration === inSeconds(allowed)
          },
          onResult: () => {},
        }
        const label = `${requiredInputs} ${durationsSeconds} ${allowed}`
        const { data } = await (await fetch(`${h.url}/v1/models`)).json() as { data: Array<{ id: string }> }
        assert.deepEqual(data.map((entry) => entry.id).sort(), listed ? ['gpt-5', 'some-model'] : ['gpt-5'], label)
        // Each length is asked about once, in the seller's order, until one is allowed, with media as long as it.
        assert.deepEqual([...new Set(samples)], asked.map(inSeconds), label)
        assert.ok(problems.every((problem) => problem === null), label)
        assert.deepEqual(await previewed(h, 'some-model'), [listed], label)
        if (requiredInputs || !listed) continue
        const create = (seconds: number) => fetch(`${h.url}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'some-model', prompt: 'An ant', duration: inSeconds(seconds) }),
        })
        assert.equal((await create(5)).status, 200, label)
        assert.notEqual((await create(10)).status, 200, label)
      }
    }
  })

  test(`a router that needs the media a ${protocol} model requires lists, previews and routes it`, async (t) => {
    const chatSeller = makePeer('c', { input: 1, output: 1, trust: 80 })
    const isImage = (value: unknown) => typeof value === 'string' && value.startsWith('data:image/png;base64,') && value.length > 60
    const isVideo = (value: unknown) => videoSourceLengthProblem(value, duration) === null
    const isAudio = (value: unknown) => audioSourceLengthProblem(value, duration) === null
    const image = `data:image/png;base64,${Buffer.from('an image').toString('base64')}`
    for (const [requiredInputs, supportedParameters, reads, sent] of [
      [['first_frame'], ['prompt', 'duration', 'image_url'], (body) => !!body.image_url, { image_url: image }],
      [['first_frame'], undefined, (body) => isImage(body.image_url)],
      // A seller that takes the input under another name announces it.
      [['first_frame', 'last_frame'], ['start_image_url', 'tail_image_url'], (body) => isImage(body.start_image_url) && isImage(body.tail_image_url) && !body.image_url],
      [['last_frame'], undefined, (body) => isImage(body.end_image_url)],
      // It can announce several names for one input: each is tried, also together with any name of the others.
      [['last_frame'], ['end_image_url', 'tail_image_url'], (body) => !body.end_image_url && !!body.tail_image_url, { tail_image_url: image }],
      [['first_frame', 'last_frame'], ['image_url', 'start_image_url', 'end_image_url', 'tail_image_url'], (body) => isImage(body.image_url) && isImage(body.tail_image_url)],
      [['reference_image'], undefined, (body) => isImage(body.reference_image_urls[0])],
      [['reference_video'], undefined, (body) => isVideo(body.reference_video_urls[0])],
      // The seller measures these: each is as long as the duration beside it.
      [['video'], undefined, (body) => isVideo(body.video_url)],
      [['first_frame', 'audio'], undefined, (body) => isImage(body.image_url) && isAudio(body.audio_url)],
      // Two images in one create go in two fields, whichever input is listed first.
      [['first_frame', 'reference_image'], ['image_url', 'start_image_url'], (body) => isImage(body.image_url) && isImage(body.start_image_url)],
      [['first_frame', 'reference_image'], ['image_url', 'elements'], (body) => isImage(body.image_url) && isImage(body.elements[0].frontal_image_url)],
    ] as Array<[string[], string[] | undefined, (body: any) => boolean, object?]>) {
      const seller = {
        ...makePeer('a', { input: 1, output: 1, trust: 80 }),
        providerServiceApiProtocols: { openai: { services: { 'some-model': [protocol] } } },
        providerServiceCapabilities: { openai: { services: { 'some-model': {
          video: { inputs: requiredInputs, requiredInputs, durationsSeconds: [5] }, ...(supportedParameters ? { supportedParameters } : {}),
        } } } },
      } as PeerInfo
      const h = await startHarness(t, [seller, chatSeller])
      h.node.router = {
        allowsPeerForPolicy: (req: SerializedHttpRequest) => {
          const body = JSON.parse(Buffer.from(req.body).toString('utf8'))
          return req.path === '/v1/chat/completions' || (req.path === path && body.duration === duration && reads(body))
        },
        onResult: () => {},
      }
      const list = await (await fetch(`${h.url}/v1/models`)).json() as { data: Array<{ id: string }> }
      assert.deepEqual(list.data.map((entry) => entry.id).sort(), ['gpt-5', 'some-model'], requiredInputs.join())
      assert.deepEqual(await previewed(h, 'some-model'), [true], requiredInputs.join())
      if (!sent) continue
      for (const pin of [{}, { 'x-antseed-pin-peer': seller.peerId }] as Array<Record<string, string>>) {
        const create = (media: object) => fetch(`${h.url}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...pin },
          body: JSON.stringify({ model: 'some-model', prompt: 'An ant', duration, ...media }),
        })
        const res = await create(sent)
        assert.equal(res.status, 200, await res.text())
        // A real create is judged by its own body, never by the sample.
        assert.notEqual((await create({})).status, 200)
      }
      assert.equal(h.dispatched.length, 2)
    }
  })
}

for (const [protocol, path] of [['fal-video', '/fal/v1/video/queue'], ['venice-video', '/api/v1/video/queue']] as const) {
  for (const [name, requiredInputs, durationsSeconds, supportedParameters, accepted] of [
    ['two inputs share one of their fields and there are many long lengths', ['first_frame', 'reference_image', 'audio'], Array.from({ length: 64 }, (_, index) => 3600 - index),
      ['image_url', 'start_image_url', 'reference_image_urls', 'reference_image_url', 'ref_image_urls', 'image_urls', 'audio_url'], ['audio_url', 'image_url', 'start_image_url']],
    ['two inputs have only one field and a third has two', ['first_frame', 'last_frame', 'reference_image'], [5],
      ['image_url', 'end_image_url', 'tail_image_url'], ['image_url', 'tail_image_url']],
  ] as Array<[string, string[], number[], string[], string[]]>) {
    test(`a ${protocol} model is usable in every field its seller lists when ${name}`, async (t) => {
      const seller = {
        ...makePeer('a', { input: 1, output: 1, trust: 80 }),
        providerServiceApiProtocols: { openai: { services: { clip: [protocol] } } },
        providerServiceCapabilities: { openai: { services: { clip: { video: { inputs: requiredInputs, requiredInputs, durationsSeconds }, supportedParameters } } } },
      } as PeerInfo
      const h = await startHarness(t, [seller])
      let bytes = 0
      h.node.router = {
        allowsPeerForPolicy: (req: SerializedHttpRequest) => {
          bytes += req.body.length
          const body = JSON.parse(Buffer.from(req.body).toString('utf8'))
          return req.path === path && Object.keys(body).filter((field) => supportedParameters.includes(field)).sort().join() === accepted.join()
        },
        onResult: () => {},
      }
      const list = await (await fetch(`${h.url}/v1/models`)).json() as { data: Array<{ id: string }> }
      assert.deepEqual(list.data.map((entry) => entry.id), ['clip'])
      assert.ok(bytes <= 2 * 1024 * 1024)
      assert.equal((await fetch(`${h.url}/v1/models/clip`)).status, 200)
      assert.deepEqual(await previewed(h, 'clip'), [true])
      const [seconds] = durationsSeconds
      const sent = await fetch(`${h.url}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'clip', prompt: 'An ant', duration: protocol === 'venice-video' ? `${seconds}s` : seconds, ...Object.fromEntries(accepted.map((field) => [field, 'https://example.com/media'])) }),
      })
      assert.equal(sent.status, 200, await sent.text())
    })
  }
}

for (const [protocol, path, jobField] of [['venice-video', '/api/v1/video', 'queue_id'], ['fal-video', '/fal/v1/video', 'request_id']] as const) {
  for (const price of [1, 9]) test(`a ${protocol} job can be created and retrieved whatever token price, here $${price}, its seller has for chat`, async (t) => {
    // No cached-input price is listed, so cached tokens of chat cost the input price, which for $9 is over the limit.
    const seller = {
      ...makePeer('a', { input: 9, output: 9, trust: 80 }),
      providerPricing: { openai: { defaults: tokenPrice(9, 9), services: { clip: tokenPrice(price, price) } } },
      providerServiceApiProtocols: { openai: { services: { clip: [CHAT, protocol] } } },
      providerServiceUnitBillingModels: { openai: { services: { clip: { [protocol]: { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0.001 }] } } } } },
    } as PeerInfo
    const h = await startHarness(t, [seller])
    h.node.router = await buyerRouter({ defaults: { ...tokenPrice(10, 10), cachedInputUsdPerMillion: 2 } })
    const sent: string[] = []
    h.node.sendRequest = async (_peer, request) => {
      sent.push(request.path)
      return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ [jobField]: 'job-1' })) }
    }
    h.node.sendRequestStream = h.node.sendRequest
    const post = (action: string, body: object) => fetch(`${h.url}${path}/${action}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    const created = await post('queue', { model: 'clip', prompt: 'An ant', duration: protocol === 'venice-video' ? '5s' : 5 })
    assert.equal(created.status, 200, await created.text())
    const retrieved = await post('retrieve', { [jobField]: 'job-1' })
    assert.equal(retrieved.status, 200, await retrieved.text())
    assert.deepEqual(sent, [`${path}/queue`, `${path}/retrieve`])
  })
}

test('a router that fails on one seller\'s sample request leaves the other models listed and previewed', async (t) => {
  const failing = makeSpeechPeer('a', 0.00001, 80)
  // The router fails on one of the chat model's two sellers as well.
  const failingChat = makePeer('b', { input: 1, output: 1, trust: 80 })
  const chatSeller = makePeer('c', { input: 1, output: 1, trust: 80 })
  const fail = (peer: PeerInfo) => {
    if (peer.peerId === chatSeller.peerId) return true
    throw new Error('unexpected request')
  }
  for (const hook of ['allowsPeerForPolicy', 'allowsPeerForPricing']) {
    const h = await startHarness(t, [failing, failingChat, chatSeller])
    h.node.router = {
      [hook]: (_req: SerializedHttpRequest, peer: PeerInfo) => fail(peer),
      explainPolicyRejection: (_req: SerializedHttpRequest, peer: PeerInfo) => { fail(peer); return null },
      onResult: () => {},
    }
    const list = await fetch(`${h.url}/v1/models`)
    assert.equal(list.status, 200, await list.clone().text())
    const { data } = await list.json() as { data: Array<{ id: string; peers: Array<{ peerId: string }> }> }
    assert.deepEqual(data.map((entry) => [entry.id, entry.peers.map((peer) => peer.peerId)]), [['gpt-5', [chatSeller.peerId]]])
    assert.deepEqual(await previewed(h, 'tts-model'), [false])
    assert.deepEqual((await previewed(h, 'gpt-5')).sort(), [false, true])
  }
})

for (const hook of ['allowsPeerForPolicy', 'allowsPeerForPricing']) {
  // The router fails on one of the seller's two providers: the dearer one, then the cheaper one.
  for (const [failing, working] of [['spare', 'openai'], ['cheaper', 'openai']] as const) {
    test(`a router whose ${hook} fails on a seller's ${failing} provider still routes through its other one`, async (t) => {
      const price = (usd: number) => ({ defaults: { inputUsdPerMillion: usd, outputUsdPerMillion: usd } })
      const services = { services: { 'gpt-5': ['openai-chat-completions'] } }
      const seller = {
        ...makePeer('a', { input: 2, output: 2, trust: 80 }),
        providers: [failing, working],
        providerPricing: { [failing]: price(failing === 'spare' ? 3 : 1), [working]: price(2) },
        providerServiceApiProtocols: { [failing]: services, [working]: services },
      } as PeerInfo
      const router = makeRoutingPeer('d')
      const h = await startHarness(t, [seller, router], { modelRoutingClient: routerClient(seller) as any })
      h.node.router = {
        [hook]: (req: SerializedHttpRequest) => {
          if (req.headers['x-antseed-provider'] === failing) throw new Error('missing provider options')
          return true
        },
        onResult: () => {},
      }
      const pinned = { 'x-antseed-pin-peer': seller.peerId }
      for (const [headers, model] of [[{}, 'gpt-5'], [pinned, 'gpt-5'], [{}, `${router.peerId}@alpha-route`]] as Array<[Record<string, string>, string]>) {
        const res = await chat(h, headers, model)
        assert.equal(res.status, 200, `${model}: ${await res.text()}`)
        const last = h.dispatched.at(-1)
        assert.deepEqual([last?.peerId, last?.headers['x-antseed-provider']], [seller.peerId, working])
      }

      // A provider the router fails on is refused, never allowed and never swapped.
      const sent = h.dispatched.length
      const named = await chat(h, { ...pinned, 'x-antseed-provider': failing })
      assert.equal(named.status, 502)
      assert.match(await named.text(), /outside your buyer routing policy/)
      assert.notEqual((await chat(h, { 'x-antseed-provider': failing })).status, 200)
      assert.equal(h.dispatched.length, sent)
    })
  }
}

for (const [voices, allowed] of [
  [['a', null, 'nova'], 'nova'],
  [['a', 7, 'nova'], 'nova'],
  [['', 'nova', 'nova'], 'nova'],
  // Without a usable voice the list counts as not announced, so the default is asked about.
  [{ a: 'nova' }, 'alloy'],
  [7, 'alloy'],
  ['nova', 'alloy'],
  [null, 'alloy'],
  [[null], 'alloy'],
] as Array<[unknown, string]>) {
  test(`a saved speech offer with the voices ${JSON.stringify(voices)} is listed after a restart beside the other models`, async (t) => {
    const h = await startHarness(t, [])
    const saved = { ...makeSpeechPeer('a', 0.00001, 80), providerServiceCapabilities: { openai: { services: { 'tts-model': { speech: { voices } } } } } }
    const proxy = h.proxy as any
    await writeFile(proxy._stateFile, JSON.stringify({ peersUpdatedAt: Date.now(), discoveredPeers: [saved, makePeer('c', { input: 1, output: 1, trust: 80 })] }))
    await proxy._hydratePeersFromStateFile()
    delete proxy._getPeers
    h.node.router = {
      allowsPeerForPolicy: (req: SerializedHttpRequest) =>
        req.path !== '/v1/audio/speech' || JSON.parse(Buffer.from(req.body).toString('utf8')).voice === allowed,
      onResult: () => {},
    }
    const list = await fetch(`${h.url}/v1/models`)
    assert.equal(list.status, 200, await list.clone().text())
    const { data } = await list.json() as { data: Array<{ id: string; voices?: string[] }> }
    assert.deepEqual(data.map((entry) => entry.id).sort(), ['gpt-5', 'tts-model'])
    const usable = allowed === 'nova' ? (voices as unknown[]).includes('a') ? ['a', 'nova'] : ['nova'] : undefined
    assert.deepEqual(data.find((entry) => entry.id === 'tts-model')?.voices, usable)
    assert.deepEqual(await previewed(h, 'tts-model'), [true])
  })
}

for (const hook of ['allowsPeerForPolicy', 'allowsPeerForPricing']) {
  /** A seller whose dearer provider is refused, and whose cheaper one the router throws on the first time only. */
  const flaky = () => {
    const seller = {
      ...makePeer('a', { input: 1, output: 1, trust: 80 }),
      providers: ['openai', 'dearer'],
      providerPricing: Object.fromEntries([['openai', 1], ['dearer', 2]].map(([provider, usd]) => [provider, { defaults: { inputUsdPerMillion: usd, outputUsdPerMillion: usd } }])),
      providerServiceApiProtocols: Object.fromEntries(['openai', 'dearer'].map((provider) => [provider, { services: { 'gpt-5': ['openai-chat-completions'] } }])),
    } as PeerInfo
    const asked: Array<string | undefined> = []
    const router = {
      [hook]: (req: SerializedHttpRequest, peer: PeerInfo) => {
        if (peer.peerId !== seller.peerId) return true
        const provider = req.headers['x-antseed-provider']
        asked.push(provider)
        if (provider !== 'openai') return false
        if (asked.filter((name) => name === 'openai').length === 1) throw new Error('not ready')
        return true
      },
      onResult: () => {},
    }
    return { seller, router, asked }
  }

  test(`a provider ${hook} threw on is not asked about or used again in the same request`, async (t) => {
    for (const headers of [
      { 'x-antseed-prefer-peer': 'a'.repeat(40) }, { 'x-antseed-pin-peer': 'a'.repeat(40) },
      { ...withPolicy({}), 'x-antseed-prefer-peer': 'a'.repeat(40) }, { ...withPolicy({}), 'x-antseed-pin-peer': 'a'.repeat(40) },
    ] as Array<Record<string, string>>) {
      const { seller, router, asked } = flaky()
      const other = makePeer('c', { input: 5, output: 5, trust: 80 })
      const h = await startHarness(t, [seller, other])
      h.node.router = router
      const pinned = 'x-antseed-pin-peer' in headers
      const res = await chat(h, headers)
      assert.equal(res.status, pinned ? 502 : 200, await res.text())
      assert.deepEqual(h.dispatched.map((entry) => entry.peerId), pinned ? [] : [other.peerId])
      assert.equal(asked.filter((name) => name === 'openai').length, 1)
      // The next request asks again.
      assert.equal((await chat(h, { 'x-antseed-pin-peer': seller.peerId })).status, 200)
      assert.equal(h.dispatched.at(-1)?.headers['x-antseed-provider'], 'openai')
    }
  })

  test(`a service ${hook} threw on is not offered to a paid router in the same request`, async (t) => {
    // One model under two names: the router refuses the second and throws on the first, the first time only.
    const services = (names: string[]) => ({ openai: { services: Object.fromEntries(names.map((name) => [name, ['openai-chat-completions']])) } })
    const seller = { ...makePeer('a', { input: 1, output: 1, trust: 80 }), providerServiceApiProtocols: services(['glm-5.3', 'glm-5-3']) } as PeerInfo
    const other = { ...makePeer('c', { input: 5, output: 5, trust: 80 }), providerServiceApiProtocols: services(['glm-5.3']) } as PeerInfo
    const ranker = makeRoutingPeer('d')
    const contexts: Array<{ candidates: Array<{ peerId?: string }> }> = []
    const h = await startHarness(t, [seller, other, ranker], { modelRoutingClient: routerClient(other, contexts, 'glm-5.3') as any })
    let asked = 0
    h.node.router = {
      [hook]: (req: SerializedHttpRequest, peer: PeerInfo) => {
        if (peer.peerId !== seller.peerId) return true
        if (JSON.parse(Buffer.from(req.body).toString('utf8')).model !== 'glm-5.3') return false
        asked += 1
        if (asked === 1) throw new Error('not ready')
        return true
      },
      onResult: () => {},
    }
    const res = await chat(h, {}, `${ranker.peerId}@alpha-route`)
    assert.equal(res.status, 200, await res.text())
    assert.deepEqual(contexts[0]?.candidates.map((candidate) => candidate.peerId), [other.peerId])
    assert.equal(asked, 1)
  })
}

test('a router that throws a value no text can be made from fails like any other', async (t) => {
  const services = { services: { 'gpt-5': ['openai-chat-completions'] } }
  const price = (usd: number) => ({ defaults: { inputUsdPerMillion: usd, outputUsdPerMillion: usd } })
  const seller = {
    ...makePeer('a', { input: 1, output: 1, trust: 80 }),
    providers: ['cheaper', 'openai'], providerPricing: { cheaper: price(1), openai: price(2) },
    providerServiceApiProtocols: { cheaper: services, openai: services },
  } as PeerInfo
  const refused = makePeer('b', { input: 1, output: 1, trust: 80 })
  const ranker = makeRoutingPeer('d')
  const fail = () => { throw Object.create(null) }
  for (const checks of [
    { allowsPeerForPolicy: (req: SerializedHttpRequest) => req.headers['x-antseed-provider'] !== 'cheaper' || fail() },
    { allowsPeerForPricing: (req: SerializedHttpRequest) => req.headers['x-antseed-provider'] !== 'cheaper' || fail() },
    { allowsPeerForPolicy: (_req: SerializedHttpRequest, peer: PeerInfo) => peer.peerId !== refused.peerId, explainPolicyRejection: fail },
  ]) {
    const h = await startHarness(t, [seller, refused, ranker], { modelRoutingClient: routerClient(seller) as any })
    h.node.router = { ...checks, onResult: () => {} }
    const list = await fetch(`${h.url}/v1/models`)
    assert.equal(list.status, 200, await list.clone().text())
    assert.ok((await previewed(h, 'gpt-5')).includes(true))
    for (const [headers, model] of [[{}, 'gpt-5'], [{ 'x-antseed-pin-peer': seller.peerId }, 'gpt-5'], [{}, `${ranker.peerId}@alpha-route`]] as Array<[Record<string, string>, string]>) {
      const res = await chat(h, headers, model)
      assert.equal(res.status, 200, `${model}: ${await res.text()}`)
    }
  }
})

test('a router whose explanation hook cannot be read still lists, previews and routes to the seller it allows', async (t) => {
  const refused = makePeer('a', { input: 1, output: 1, trust: 80 })
  const allowed = makePeer('b', { input: 1, output: 1, trust: 80 })
  const allowsPeerForPolicy = (_req: SerializedHttpRequest, peer: PeerInfo) => peer.peerId === allowed.peerId
  const unreadable = { allowsPeerForPolicy, get explainPolicyRejection(): never { throw new Error('explanation unavailable') }, onResult: () => {} }
  // One that works is still called on the router itself.
  const working = { allowsPeerForPolicy, text: 'refused by the test', explainPolicyRejection() { return this.text }, onResult: () => {} }
  for (const peers of [[refused, allowed], [allowed, refused]]) {
    const live = await startHarness(t, peers)
    const reloaded = parsePersistedPeers(JSON.parse(JSON.stringify(live.proxy['_peersStatePatch']())))
    assert.deepEqual(reloaded.map((peer) => peer.peerId), peers.map((peer) => peer.peerId))
    for (const h of [live, await startHarness(t, reloaded)]) {
      for (const [router, reason] of [[unreadable, 'buyer config: outside pricing/reputation limits'], [working, 'buyer config: refused by the test']] as const) {
        h.node.router = router
        h.dispatched.length = 0
        const list = await fetch(`${h.url}/v1/models`)
        assert.equal(list.status, 200, await list.clone().text())
        assert.deepEqual((await list.json() as { data: Array<{ id: string }> }).data.map((entry) => entry.id), ['gpt-5'])
        const preview = await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, { headers: withPolicy({}) })
        assert.equal(preview.status, 200, await preview.clone().text())
        const { candidates } = await preview.json() as { candidates: Array<{ peerId: string; eligible: boolean; reasons: string[] }> }
        assert.deepEqual(candidates.filter((entry) => entry.eligible).map((entry) => entry.peerId), [allowed.peerId])
        assert.deepEqual(candidates.find((entry) => entry.peerId === refused.peerId)?.reasons, [reason])
        const res = await chat(h)
        assert.equal(res.status, 200, await res.text())
        assert.deepEqual(h.dispatched.map((sent) => sent.peerId), [allowed.peerId])
      }
    }
  }
})

test('a speech model is listed and previewed when the buyer\'s router allows any of its voices', async (t) => {
  const listing = (voices: unknown) => ({
    ...makeSpeechPeer('a', 0.00001, 80),
    providerServiceCapabilities: { openai: { services: { 'tts-model': { speech: { voices } } } } },
  }) as PeerInfo
  const chatSeller = makePeer('c', { input: 1, output: 1, trust: 80 })
  for (const [voices, allowed, listed] of [
    [['alloy', 'nova'], 'nova', true],
    [['alloy', 'nova'], 'alloy', true],
    [['alloy', 'nova'], 'echo', false],
  ] as Array<[unknown, string, boolean]>) {
    const seller = listing(voices)
    const h = await startHarness(t, [seller, chatSeller])
    h.node.router = {
      allowsPeerForPolicy: (req: SerializedHttpRequest) =>
        req.path !== '/v1/audio/speech' || JSON.parse(Buffer.from(req.body).toString('utf8')).voice === allowed,
      onResult: () => {},
    }
    const { data } = await (await fetch(`${h.url}/v1/models`)).json() as { data: Array<{ id: string }> }
    assert.deepEqual(data.map((entry) => entry.id).sort(), listed ? ['gpt-5', 'tts-model'] : ['gpt-5'], `${voices} ${allowed}`)
    assert.deepEqual(await previewed(h, 'tts-model'), [listed], `${voices} ${allowed}`)
    if (allowed !== 'nova') continue
    const speakAs = (voice: string) => fetch(`${h.url}/v1/audio/speech`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'tts-model', input: 'Hello there.', voice }),
    })
    assert.equal((await speakAs('nova')).status, 200)
    assert.notEqual((await speakAs('alloy')).status, 200)
    assert.equal(h.dispatched.length, 1)
  }
})

/** What a chat request holds beside its model and `stream`, per chat API. */
const chatBodies = {
  '/v1/chat/completions': { messages: [{ role: 'user', content: 'Hi' }] },
  '/v1/responses': { input: 'Hi' },
  '/v1/messages': { max_tokens: 9, messages: [{ role: 'user', content: 'Hi' }] },
}

for (const spoken of ['openai-chat-completions', 'openai-responses', 'anthropic-messages'] as const) {
  test(`a model served over ${spoken} is listed, previewed and offered to paid routers when the buyer's router allows any chat API`, async (t) => {
    const seller: PeerInfo = { ...cheap, providerServiceApiProtocols: { openai: { services: { 'gpt-5': [spoken] } } } }
    const ranker = makeRoutingPeer('d')
    const policy = withPolicy({ allowedModels: ['gpt-5', 'alpha-route'] })
    for (const hook of ['allowsPeerForPolicy', 'allowsPeerForPricing']) {
      for (const path of [...Object.keys(chatBodies) as Array<keyof typeof chatBodies>, null]) {
        const h = await startHarness(t, [seller, ranker], { modelRoutingClient: routerClient(seller) as any })
        h.node.sendRequestStream = (peer: PeerInfo, request: SerializedHttpRequest) => h.node.sendRequest(peer, request)
        const asked = new Set<string>()
        h.node.router = {
          [hook]: (req: SerializedHttpRequest, peer: PeerInfo) => {
            if (peer.peerId !== seller.peerId) return true
            // Complete and streamed, as a real request of that API is.
            const body = JSON.parse(Buffer.from(req.body).toString('utf8'))
            for (const field of Object.keys(chatBodies[req.path as keyof typeof chatBodies])) assert.ok(body[field], `${req.path} ${field}`)
            assert.equal(body.stream, true)
            asked.add(req.path)
            return req.path === path
          },
          onResult: () => {},
        }
        const list = async (query = '') => (await (await fetch(`${h.url}/v1/models${query}`, { headers: policy })).json() as any).data as any[]
        const allowed = path !== null
        assert.deepEqual((await list('?type=router')).map((entry) => entry.peers[0].models), [allowed ? ['gpt-5'] : []], `${hook} ${path}`)
        // Chat Completions comes first, and nothing more is asked once one is allowed.
        assert.deepEqual([...asked], path === '/v1/chat/completions' ? [path] : Object.keys(chatBodies).slice(0, path === '/v1/responses' ? 2 : 3))
        assert.equal((await list()).some((entry) => entry.id === 'gpt-5'), allowed, `${hook} ${path}`)
        assert.deepEqual(await previewed(h, 'gpt-5'), [allowed], `${hook} ${path}`)
        // Every API is served exactly when the router allows it: by name, and by a paid router's pick.
        for (const [sent, fields] of Object.entries(chatBodies)) {
          for (const model of ['gpt-5', `${ranker.peerId}@alpha-route`]) {
            h.dispatched.length = 0
            const res = await fetch(`${h.url}${sent}`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', ...policy },
              body: JSON.stringify({ model, stream: true, ...fields }),
            })
            const text = await res.text()
            assert.equal(res.status === 200, sent === path, `${hook} ${path}: ${sent} ${model}: ${res.status} ${text}`)
            assert.equal(h.dispatched.some((entry) => entry.peerId === seller.peerId), sent === path)
          }
        }
      }
    }
  })
}

/** Image sellers that each list `img-model` under these names, the first one cheapest. */
function makeAliasedImagePeers(seeds: string, names: string[]): PeerInfo[] {
  const each = <T>(value: (index: number) => T) => ({ openai: { services: Object.fromEntries(names.map((name, index) => [name, value(index)])) } })
  return [...seeds].map((seed): PeerInfo => ({
    ...makeImagePeer(seed, 0.04, 1),
    providerServiceApiProtocols: each(() => ['openai-images' as const]),
    providerServiceCapabilities: each(() => ({ supportedParameters: ['image'] })),
    providerServiceUnitBillingModels: each((index) => images(0.04 + index / 100).services['img-model']),
  }))
}
const aliases = [...'uvwxyz'].map((prefix) => `${prefix}/img-model`)

test('with no check to ask in the buyer\'s router, an upload is copied as often for many names of a model as for one', async (t) => {
  const image = Buffer.alloc(256 * 1024, 1)
  let copies = 0
  const concat = Buffer.concat
  t.mock.method(Buffer, 'concat', (...args: Parameters<typeof concat>) => {
    const joined = concat(...args)
    if (joined.length > image.length) copies += 1
    return joined
  })
  for (const router of [null, { onResult: () => {} }]) {
    for (const pinned of [false, true]) {
      const counts: number[] = []
      for (const names of [aliases.slice(0, 1), aliases]) {
        const peers = makeAliasedImagePeers('a', names)
        const h = await startHarness(t, peers)
        h.node.router = router
        copies = 0
        const res = await edit(h, pinned ? { 'x-antseed-pin-peer': peers[0]!.peerId } : {}, 'model', image)
        assert.equal(res.status, 200, await res.text())
        assert.ok(Buffer.from(h.dispatched[0]!.body!).includes('u/img-model'))
        counts.push(copies)
      }
      assert.ok(counts[0]! > 0)
      assert.equal(counts[1], counts[0], `pinned: ${pinned}`)
    }
  }
})

test('the copies of an upload kept while sellers are judged stay within a few MB, and sellers still share them', async (t) => {
  const MB = 1024 * 1024
  for (const [size, names, shared] of [
    [1024, aliases, aliases.length], // small ones are all kept
    [3 * MB, aliases, 0], // each one makes room for the next
    [3 * MB, ['img-model', ...aliases], 1], // the name the body already has needs no copy
    [MB, aliases.slice(0, 3), 3],
    [6 * MB, aliases.slice(0, 1), 1], // one name needs one copy, whatever its size
  ] as const) {
    const peers = makeAliasedImagePeers('ab', [...names])
    const h = await startHarness(t, peers)
    const first = new Map<string, Uint8Array>()
    const reused = new Set<string>()
    h.node.router = {
      allowsPeerForPolicy: (req: SerializedHttpRequest, peer: PeerInfo) => {
        const name = requestBodyService(req)!
        if (peer.peerId === peers[0]!.peerId) {
          if (!first.has(name)) first.set(name, req.body)
        } else if (first.get(name) === req.body) reused.add(name)
        return true
      },
      onResult: () => {},
    }
    const res = await edit(h, {}, 'model', Buffer.alloc(size, 1))
    assert.equal(res.status, 200, await res.text())
    assert.deepEqual([...first.keys()].sort(), [...names])
    assert.equal(reused.size, shared, `${size} bytes under ${names.length} names`)
  }
})

test('a large upload is copied once for another name of its model, also beside sellers\' offers of the name it has', async (t) => {
  for (const names of [['img-model', 'u/img-model'], ['u/img-model', 'img-model'], ['u/img-model']]) {
    const h = await startHarness(t, makeAliasedImagePeers('abc', names))
    const copies = new Set<Uint8Array>()
    h.node.router = {
      allowsPeerForPolicy: (req: SerializedHttpRequest) => {
        if (requestBodyService(req) !== 'u/img-model') return false
        copies.add(req.body)
        return true
      },
      onResult: () => {},
    }
    const res = await edit(h, {}, 'model', Buffer.alloc(4 * 1024 * 1024, 1))
    assert.equal(res.status, 200, await res.text())
    assert.equal(copies.size, 1, names.join(', '))
  }
})

/** A seller whose providers each serve `tts-model` over `protocols`, free but for the `paid` one. */
function makeMixedPeer(protocols: ServiceApiProtocol[], paid: ServiceApiProtocol, providers = ['openai']): PeerInfo {
  const each = <T>(value: T) => Object.fromEntries(providers.map((provider) => [provider, value]))
  return {
    ...makePeer('7', { input: 0, output: 0, trust: 95 }),
    providers,
    providerPricing: each({ defaults: tokenPrice(0, 0) }),
    providerServiceApiProtocols: each({ services: { 'tts-model': protocols } }),
    providerServiceUnitBillingModels: each({ services: { 'tts-model': {
      [paid]: { version: 1, components: [{ unit: paid === 'openai-audio-speech' ? 'input_characters' : 'output_images', priceUsd: 0.001 }] },
    } } }),
  }
}

test('under free-only price caps the route preview finds the API a seller serves free, in any order of its APIs', async (t) => {
  const post = (h: Harness, path: keyof typeof chatBodies) => fetch(`${h.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...withPolicy(FREE_ONLY_PRICE_CAPS) },
    body: JSON.stringify({ model: 'tts-model', ...chatBodies[path] }),
  })
  for (const [free, paid, paths] of [
    ['openai-chat-completions', 'openai-audio-speech', ['/v1/chat/completions', '/v1/responses']],
    ['openai-responses', 'openai-audio-speech', ['/v1/responses']],
    ['anthropic-messages', 'openai-audio-speech', ['/v1/messages', '/v1/responses']],
    // Chat Completions, which is asked about first, is the paid one.
    ['anthropic-messages', 'openai-chat-completions', ['/v1/messages']],
  ] as const) {
    for (const protocols of [[free, paid], [paid, free]]) {
      const label = `${protocols.join(', ')}, paid ${paid}`
      const seller = makeMixedPeer(protocols, paid)
      for (const path of [null, ...paths]) {
        const h = await startHarness(t, [seller])
        h.node.router = { allowsPeerForPolicy: (req: SerializedHttpRequest) => path === null || req.path === path, onResult: () => {} }
        assert.deepEqual(await previewed(h, 'tts-model', FREE_ONLY_PRICE_CAPS), [true], `${label}, only ${path}`)
        const listed = await fetch(`${h.url}/v1/models`, { headers: withPolicy(FREE_ONLY_PRICE_CAPS) })
        assert.equal((await listed.json() as { data: unknown[] }).data.length, 1, label)
        const res = await post(h, path ?? paths[0])
        assert.equal(res.status, 200, `${label}: ${await res.text()}`)
        // A plan for the paid API itself, and a router that refuses them all, still find no route.
        const { verdicts } = (h.proxy as any)._planChatModelRoutes([seller], 'tts-model', FREE_ONLY_PRICE_CAPS, paid)
        assert.deepEqual(verdicts.map((verdict: { eligible: boolean }) => verdict.eligible), [false], label)
        h.node.router = { allowsPeerForPolicy: () => false, onResult: () => {} }
        assert.deepEqual(await previewed(h, 'tts-model', FREE_ONLY_PRICE_CAPS), [false], label)
      }
    }
  }
  // Through the provider that serves it free, when another one only bills it.
  const split = makeMixedPeer(['openai-audio-speech'], 'openai-audio-speech', ['speech', 'chat'])
  split.providerServiceApiProtocols!['chat'] = { services: { 'tts-model': ['openai-audio-speech', 'openai-chat-completions'] } }
  const h = await startHarness(t, [split])
  assert.deepEqual(await previewed(h, 'tts-model', FREE_ONLY_PRICE_CAPS), [true])
  // A seller that serves nothing free is still named, as paid.
  const res = await fetch(`${(await startHarness(t, [dearSpeech])).url}/_antseed/route-preview?model=tts-model`, { headers: withPolicy(FREE_ONLY_PRICE_CAPS) })
  const [refused] = (await res.json() as { candidates: Array<{ eligible: boolean; reasons: string[] }> }).candidates
  assert.equal(refused!.eligible, false)
  assert.ok(refused!.reasons.some((reason) => reason.includes('free sellers only')), refused!.reasons.join('; '))
})

for (const speech of [true, false]) {
  for (const providers of [['billed', 'free'], ['free', 'billed']]) {
    for (const hook of ['allowsPeerForPolicy', 'allowsPeerForPricing']) {
      test(`under free-only price caps the route preview finds the provider that serves chat free, ${providers.join(' then ')}${speech ? ', speech first' : ''}, with ${hook}`, async (t) => {
        const chatApi = 'openai-chat-completions'
        const seller = makeMixedPeer([chatApi], chatApi, providers)
        seller.providerServiceApiProtocols!['billed'] = { services: { 'tts-model': [...(speech ? ['openai-audio-speech' as const] : []), chatApi, 'anthropic-messages'] } }
        seller.providerServiceUnitBillingModels = { billed: { services: { 'tts-model': {
          [chatApi]: { version: 1, components: [{ unit: 'output_images', priceUsd: 0.001 }] },
          ...(speech ? { 'openai-audio-speech': { version: 1, components: [{ unit: 'input_characters', priceUsd: 0.01 }] } } : {}),
        } } } }
        const policy = withPolicy(FREE_ONLY_PRICE_CAPS)
        const router = { [hook]: (req: SerializedHttpRequest) => req.path === '/v1/chat/completions', onResult: () => {} }
        const h = await startHarness(t, [seller])
        h.node.router = router
        const listed = await (await fetch(`${h.url}/v1/models`, { headers: policy })).json() as { data: unknown[] }
        assert.equal(listed.data.length, 1)
        const res = await chat(h, policy, 'tts-model')
        assert.equal(res.status, 200, await res.text())
        assert.deepEqual(h.dispatched.map((entry) => entry.headers['x-antseed-provider']), ['free'])
        assert.deepEqual(await previewed(h, 'tts-model', FREE_ONLY_PRICE_CAPS), [true])
        // With only the provider that bills it, the seller is still named, as paid.
        const alone = await startHarness(t, [{ ...seller, providers: ['billed'] }])
        alone.node.router = router
        const preview = await (await fetch(`${alone.url}/_antseed/route-preview?model=tts-model`, { headers: policy })).json() as { candidates: Array<{ eligible: boolean; reasons: string[] }> }
        assert.deepEqual(preview.candidates.map((entry) => [entry.eligible, entry.reasons.some((reason) => reason.includes('free sellers only'))]), [[false, true]])
      })
    }
  }
}

for (const [listedAs, path] of [
  ['openai-images', '/v1/images/generations'],
  ['openai-audio-speech', '/v1/audio/speech'],
  ['typesafe-systemone', '/v1/systemone'],
  ['fal-video', '/fal/v1/video/queue'],
  ['venice-video', '/api/v1/video/queue'],
] as const) {
  test(`a model served over ${listedAs} and chat is listed and previewed when the buyer's router allows either`, async (t) => {
    for (const protocols of [[listedAs, 'openai-chat-completions'], ['openai-chat-completions', listedAs]] as ServiceApiProtocol[][]) {
      for (const hook of ['allowsPeerForPolicy', 'allowsPeerForPricing']) {
        for (const allowed of ['/v1/chat/completions', '/v1/messages', path, null]) {
          const seller: PeerInfo = { ...makePeer('a', { input: 1, output: 1, trust: 80 }), providerServiceApiProtocols: { openai: { services: { 'some-model': protocols } } } }
          const h = await startHarness(t, [seller])
          h.node.router = { [hook]: (req: SerializedHttpRequest) => req.path === allowed, onResult: () => {} }
          const label = `${protocols.join(', ')}: only ${allowed}`
          const listed = await (await fetch(`${h.url}/v1/models`)).json() as { data: unknown[] }
          assert.equal(listed.data.length, allowed ? 1 : 0, label)
          assert.deepEqual(await previewed(h, 'some-model'), [allowed !== null], label)
          const res = await chat(h, {}, 'some-model')
          assert.equal(res.status === 200, allowed === '/v1/chat/completions', `${label}: ${await res.text()}`)
        }
      }
    }
  })
}

test('a model only another API of which is allowed is listed, but not offered to paid routers, which send chat', async (t) => {
  const seller: PeerInfo = { ...cheap, providerServiceApiProtocols: { openai: { services: { 'gpt-5': ['openai-chat-completions', 'openai-audio-speech'] } } } }
  const h = await startHarness(t, [seller, makeRoutingPeer('d')], { modelRoutingClient: routerClient(seller) as any })
  for (const [path, models] of [['/v1/audio/speech', []], ['/v1/chat/completions', ['gpt-5']]] as const) {
    h.node.router = { allowsPeerForPolicy: (req: SerializedHttpRequest, peer: PeerInfo) => peer.peerId !== seller.peerId || req.path === path, onResult: () => {} }
    const list = async (query = '') => (await (await fetch(`${h.url}/v1/models${query}`, { headers: withPolicy({ allowedModels: ['gpt-5', 'alpha-route'] }) })).json() as any).data as any[]
    assert.equal((await list()).some((entry) => entry.id === 'gpt-5'), true, path)
    assert.deepEqual((await list('?type=router')).map((entry) => entry.peers[0].models), [models], path)
  }
})

test('another API of a model does not get it past the price caps, and bad options of one do not hide the other', async (t) => {
  const over: PeerInfo = { ...makeImagePeer('a', 0.04, 9), providerServiceApiProtocols: { openai: { services: { 'img-model': ['openai-images', 'openai-chat-completions'] } } } }
  const capped = await startHarness(t, [over])
  capped.node.router = { allowsPeerForPolicy: (req: SerializedHttpRequest) => req.path === '/v1/chat/completions', onResult: () => {} }
  for (const [cap, listed] of [[10, true], [5, false]] as const) {
    const policy = { maxInputUsdPerMillion: cap }
    const res = await fetch(`${capped.url}/v1/models`, { headers: withPolicy(policy) })
    assert.equal((await res.json() as { data: unknown[] }).data.length === 1, listed)
    assert.deepEqual(await previewed(capped, 'img-model', policy), [listed])
    assert.equal((await chat(capped, withPolicy(policy), 'img-model')).status === 200, listed)
  }
  const damaged = {
    ...makePeer('b', { input: 1, output: 1, trust: 80 }),
    providerServiceApiProtocols: { openai: { services: { 'some-model': ['fal-video', 'openai-chat-completions'] } } },
    providerServiceCapabilities: { openai: { services: { 'some-model': { video: { durationsSeconds: [-1] } } } } },
  } as PeerInfo
  const h = await startHarness(t, [damaged])
  const res = await fetch(`${h.url}/v1/models`)
  assert.equal((await res.json() as { data: unknown[] }).data.length, 1)
  assert.deepEqual(await previewed(h, 'some-model'), [true])
})

test('a model only its chat API of which is allowed is listed only when a chat request could be routed to it', async (t) => {
  const makeSeller = (seed: string, trust: number, protocols: ServiceApiProtocol[], cached?: number): PeerInfo => ({
    ...makePeer(seed, { input: 1, output: 1, trust, ...(cached !== undefined ? { cached } : {}) }),
    providerServiceApiProtocols: { openai: { services: { 'some-model': protocols } } },
  })
  const only = (path: string) => ({ allowsPeerForPolicy: (req: SerializedHttpRequest) => req.path === path, onResult: () => {} })
  const listed = async (h: Harness) => (await (await fetch(`${h.url}/v1/models`)).json() as { data: unknown[] }).data.length === 1
  // Halved for its missing cached-input price, the trusted seller is below the buyer's minimum, as the other one is.
  const mixed: ServiceApiProtocol[] = ['openai-images', 'openai-chat-completions']
  const both = await startHarness(t, [makeSeller('a', 80, mixed), makeSeller('b', 30, mixed, 0.1)], { routingPreferences: prefs60 })
  both.node.router = only('/v1/chat/completions')
  assert.equal(await listed(both), false)
  assert.deepEqual(await previewed(both, 'some-model'), [false, false])
  assert.equal((await chat(both, {}, 'some-model')).status, 502)
  assert.equal(both.dispatched.length, 0)
  for (const other of ['openai-images', 'openai-audio-speech'] as const) {
    const seller = makeSeller('a', 80, [other, 'openai-chat-completions'])
    const alone = await startHarness(t, [seller], { routingPreferences: prefs60 })
    alone.node.router = only('/v1/chat/completions')
    assert.equal(await listed(alone), true, other)
    ;(alone.proxy as any)._flaggedSellers.flag(seller.peerId, 'reported usage it could not have served')
    assert.equal(await listed(alone), false, `flagged, ${other}`)
    assert.deepEqual(await previewed(alone, 'some-model'), [false], other)
  }
  // Without any chat route the other API is enough.
  const speech = await startHarness(t, [makeSeller('a', 80, ['openai-chat-completions', 'openai-audio-speech'])], { routingPreferences: prefs60 })
  speech.node.router = only('/v1/audio/speech')
  assert.equal(await listed(speech), true)
  assert.equal((await speak(speech, {}, 'some-model')).status, 200)
})

test('a model is listed as what it can be used for, not as the API a router refuses', async (t) => {
  const perCharacter = { version: 1 as const, components: [{ unit: 'input_characters' as const, priceUsd: 0.00001 }] }
  const makeSeller = (protocols: ServiceApiProtocol[]): PeerInfo => ({
    ...makePeer('a', { input: 1, output: 2, trust: 80 }),
    providerServiceApiProtocols: { openai: { services: { 'some-model': protocols } } },
    providerServiceUnitBillingModels: { openai: { services: { 'some-model': { 'openai-audio-speech': perCharacter, ...images(0.04).services['img-model'] } } } },
  })
  const types = { text: '/v1/chat/completions', speech: '/v1/audio/speech', images: '/v1/images/generations' }
  const only = (path: string) => ({ allowsPeerForPolicy: (req: SerializedHttpRequest) => req.path === path, onResult: () => {} })
  const list = async (h: Harness, type: string) => (await (await fetch(`${h.url}/v1/models?type=${type}`)).json() as { data: Array<{ type: string; supported_protocols: string[]; peers: Array<Record<string, unknown>> }> }).data
  for (const [announced, allowed, protocol] of [
    [['openai-chat-completions', 'openai-audio-speech'], 'speech', 'openai-audio-speech'],
    [['openai-chat-completions', 'openai-audio-speech'], 'text', 'openai-chat-completions'],
    [['openai-audio-speech', 'openai-chat-completions'], 'text', 'openai-chat-completions'],
    [['openai-images', 'openai-chat-completions'], 'text', 'openai-chat-completions'],
  ] as Array<[ServiceApiProtocol[], keyof typeof types, ServiceApiProtocol]>) {
    const h = await startHarness(t, [makeSeller(announced)])
    h.node.router = only(types[allowed])
    const label = `${announced}, only ${allowed}`
    for (const type of Object.keys(types)) assert.equal((await list(h, type)).length, type === allowed ? 1 : 0, `${label}: ${type}`)
    const [model] = await list(h, '')
    const isPrimary = announced[0] === protocol
    assert.equal(model!.type, allowed, label)
    assert.deepEqual(model!.supported_protocols, isPrimary ? [...announced].sort() : [protocol], label)
    const [peer] = model!.peers
    assert.equal(peer!.inputUsdPerMillion, allowed === 'text' ? 1 : undefined, label)
    if (!isPrimary) assert.equal(peer!.minImageUsdPerImage, undefined, label)
    assert.equal((await chat(h, {}, 'some-model')).status === 200, allowed === 'text', label)
    assert.equal((await speak(h, {}, 'some-model')).status === 200, allowed === 'speech', label)
  }
  // Another provider of the seller still serves it over chat.
  const two: PeerInfo = {
    ...makeSeller(['openai-chat-completions', 'openai-audio-speech']),
    providers: ['openai', 'other'],
    providerPricing: { openai: { defaults: tokenPrice(1, 2) }, other: { defaults: tokenPrice(2, 3) } },
    providerServiceApiProtocols: { openai: { services: { 'some-model': ['openai-chat-completions', 'openai-audio-speech'] } }, other: { services: { 'some-model': ['openai-chat-completions'] } } },
  }
  const h = await startHarness(t, [two])
  h.node.router = { allowsPeerForPolicy: (req: SerializedHttpRequest) => req.path === (req.headers['x-antseed-provider'] === 'other' ? types.text : types.speech), onResult: () => {} }
  assert.deepEqual((await list(h, 'text')).map((entry) => entry.peers.map((peer) => peer.provider)), [['other']])
  assert.equal((await chat(h, {}, 'some-model')).status, 200)
})

const CHAT = 'openai-chat-completions' as const
/** One seller of `some-model` at a token price, and a small one per image, character or second, unless `unpriced`, over the APIs each of its providers announces. */
type MixedProvider = { protocols: ServiceApiProtocol[]; price: number; perImage?: number; perCharacter?: number; unpriced?: boolean; outputs?: Array<'text' | 'image'> }
const makeMixedSeller = (providers: Record<string, MixedProvider>): PeerInfo => {
  const each = <T>(value: (provider: MixedProvider) => T) =>
    Object.fromEntries(Object.entries(providers).map(([name, provider]) => [name, value(provider)]))
  const perUnit = (unit: 'input_characters' | 'output_images' | 'video_seconds', priceUsd = 0.001) => ({ version: 1 as const, components: [{ unit, priceUsd }] })
  return {
    ...makePeer('a', { input: 1, output: 1, trust: 80 }),
    providers: Object.keys(providers),
    providerPricing: each(({ price }) => ({ defaults: tokenPrice(price, price) })),
    providerServiceApiProtocols: each(({ protocols }) => ({ services: { 'some-model': protocols } })),
    providerServiceCapabilities: each(({ outputs }) => ({ services: { 'some-model': outputs ? { outputs } : {} } })),
    providerServiceUnitBillingModels: each(({ protocols, perImage, perCharacter, unpriced }) => ({ services: { 'some-model': unpriced ? {} : {
      ...(protocols.includes('openai-audio-speech') ? { 'openai-audio-speech': perUnit('input_characters', perCharacter) } : {}),
      ...Object.fromEntries(protocols.filter((protocol) => protocol === 'fal-video' || protocol === 'venice-video').map((protocol) => [protocol, perUnit('video_seconds')])),
      ...(protocols.includes('openai-images') ? { 'openai-images': perUnit('output_images', perImage) } : {}),
    } } })),
  }
}
const onlyChat = { allowsPeerForPolicy: (req: SerializedHttpRequest) => req.path === '/v1/chat/completions', onResult: () => {} }
type ListedModel = { id: string; type: string; peers: Array<{ provider: string; inputUsdPerMillion?: number }> }
const listModels = async (h: Harness, policy?: RoutingPolicy, query = ''): Promise<ListedModel[]> =>
  (await (await fetch(`${h.url}/v1/models${query}`, policy ? { headers: withPolicy(policy) } : {})).json() as { data: ListedModel[] }).data

/** What a preview without a protocol quotes for each seller: whether it is eligible, and its input price. */
const quoted = async (h: Harness, policy: RoutingPolicy = {}): Promise<Array<[boolean, number | null]>> => {
  const res = await fetch(`${h.url}/_antseed/route-preview?model=some-model`, { headers: withPolicy(policy) })
  return (await res.json() as { candidates: Array<{ eligible: boolean; inputUsdPerMillion: number | null }> }).candidates.map((entry) => [entry.eligible, entry.inputUsdPerMillion])
}

for (const other of ['openai-audio-speech', 'fal-video', 'openai-images'] as const) {
  test(`chat with a model also served over ${other} is judged by its token prices, whichever API is announced first`, async (t) => {
    for (const protocols of [[other, CHAT], [CHAT, other]] as ServiceApiProtocol[][]) {
      for (const [policy, usable] of [
        [{ maxCachedInputUsdPerMillion: 5 }, false],
        [{ maxCachedInputUsdPerMillion: 10 }, true],
        [{ maxInputUsdPerMillion: 12, maxOutputUsdPerMillion: 12 }, true],
        [{ maxInputUsdPerMillion: 5, maxOutputUsdPerMillion: 12 }, false],
      ] as Array<[RoutingPolicy, boolean]>) {
        const seller = makeMixedSeller({ openai: { protocols, price: 9 } })
        const h = await startHarness(t, [seller])
        h.node.router = onlyChat
        const label = `${protocols[0]} first, ${JSON.stringify(policy)}`
        assert.deepEqual((await listModels(h, policy)).map((model) => [model.type, model.peers[0]!.inputUsdPerMillion]), usable ? [['text', 9]] : [], label)
        assert.deepEqual(await quoted(h, policy), [[usable, 9]], label)
        assert.equal((await chat(h, withPolicy(policy), 'some-model')).status, usable ? 200 : 502, label)
        assert.equal((await chat(h, withPolicy(policy), `${seller.peerId}@some-model`)).status, usable ? 200 : 403, label)
        assert.equal(h.dispatched.length, usable ? 2 : 0, label)
      }
    }
  })
}

for (const [other, path, body] of [
  ['openai-audio-speech', '/v1/audio/speech', { input: 'Hi', voice: 'alloy' }],
  ['fal-video', '/fal/v1/video/queue', { prompt: 'An ant', duration: 5 }],
  ['venice-video', '/api/v1/video/queue', { prompt: 'An ant', duration: '5s' }],
] as Array<[ServiceApiProtocol, string, object]>) {
  // As a routing policy, and as the buyer's own limits in its router.
  for (const source of ['policy', 'buyer'] as const) test(`${other} requests are not held to the token prices their model has over chat by the ${source}'s limits, whichever API is announced first`, async (t) => {
    for (const protocols of [[CHAT, other], [other, CHAT]] as ServiceApiProtocol[][]) {
      for (const limits of [{ maxCachedInputUsdPerMillion: 1 }, { maxInputUsdPerMillion: 10, maxOutputUsdPerMillion: 10, maxCachedInputUsdPerMillion: 1 }, { maxInputUsdPerMillion: 1 }] as RoutingPolicy[]) {
        const seller = makeMixedSeller({ openai: { protocols, price: 9 } })
        const h = await startHarness(t, [seller])
        if (source === 'buyer') h.node.router = await buyerRouter({ defaults: { ...tokenPrice(limits.maxInputUsdPerMillion ?? 100, limits.maxOutputUsdPerMillion ?? 100), ...(limits.maxCachedInputUsdPerMillion ? { cachedInputUsdPerMillion: limits.maxCachedInputUsdPerMillion } : {}) } })
        const headers = source === 'policy' ? withPolicy(limits) : {}
        const label = `${protocols[0]} first, ${source} ${JSON.stringify(limits)}`
        const sent = async (model: string) => (await fetch(`${h.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ model, ...body }) })).status
        assert.deepEqual([await sent('some-model'), await sent(`${seller.peerId}@some-model`)], [200, 200], label)
        assert.equal(h.dispatched.length, 2, label)
        // Chat is billed by its tokens, so it stays refused, and the model is listed for what it can be used for.
        assert.notEqual((await chat(h, headers, 'some-model')).status, 200, label)
        assert.notEqual((await chat(h, headers, `${seller.peerId}@some-model`)).status, 200, label)
        assert.equal(h.dispatched.length, 2, label)
        const listed = await (await fetch(`${h.url}/v1/models`, { headers })).json() as { data: ListedModel[] }
        assert.deepEqual(listed.data.map((model) => model.type), [other === 'openai-audio-speech' ? 'speech' : 'video'], label)
        const preview = await (await fetch(`${h.url}/_antseed/route-preview?model=some-model`, { headers: source === 'policy' ? headers : withPolicy({}) })).json() as { candidates: Array<{ eligible: boolean }> }
        assert.deepEqual(preview.candidates.map((entry) => entry.eligible), [true], label)
      }
    }
  })
}

for (const [other, path, body] of [
  ['openai-audio-speech', '/v1/audio/speech', { input: 'Hi', voice: 'alloy' }],
  ['fal-video', '/fal/v1/video/queue', { prompt: 'An ant', duration: 5 }],
  ['venice-video', '/api/v1/video/queue', { prompt: 'An ant', duration: '5s' }],
] as Array<[ServiceApiProtocol, string, object]>) {
  for (const source of ['policy', 'buyer'] as const) test(`under the ${source}'s token price limits a ${other} request skips a seller that states no unit price for it`, async (t) => {
    for (const protocols of [[CHAT, other], [other, CHAT]] as ServiceApiProtocol[][]) {
      for (const cached of [false, true]) {
        const seller = (seed: string, provider: MixedProvider) => ({ ...makeMixedSeller({ openai: provider }), peerId: seed.repeat(40) as PeerInfo['peerId'] })
        const incomplete = seller('a', { protocols, price: 9, unpriced: true })
        const billable = seller('b', { protocols, price: 1 })
        const h = await startHarness(t, [incomplete, billable])
        // As the buyer's node does.
        const sendRequest = h.node.sendRequest
        h.node.sendRequest = async (peer, ...rest) => {
          if (peer.peerId === incomplete.peerId) throw new Error('Video requests require advertised unit pricing')
          return sendRequest(peer, ...rest)
        }
        const limits: RoutingPolicy = cached ? { maxCachedInputUsdPerMillion: 5 } : { maxInputUsdPerMillion: 5, maxOutputUsdPerMillion: 5 }
        if (source === 'buyer') h.node.router = await buyerRouter({ defaults: cached ? { ...tokenPrice(100, 100), cachedInputUsdPerMillion: 5 } : tokenPrice(5, 5) })
        const headers = withPolicy({ ...(source === 'policy' ? limits : {}), modelRoutes: { 'some-model': { peerIds: [incomplete.peerId, billable.peerId] } } })
        const label = `${protocols[0]} first, ${JSON.stringify(limits)}`
        const send = async (model: string) => (await fetch(`${h.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ model, ...body }) })).status
        assert.equal(await send('some-model'), 200, label)
        assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [billable.peerId], label)
        assert.notEqual(await send(`${incomplete.peerId}@some-model`), 200, label)
        assert.equal(h.dispatched.length, 1, label)
        const listed = await (await fetch(`${h.url}/v1/models`, { headers })).json() as { data: Array<{ peers: Array<{ peerId: string }> }> }
        assert.deepEqual(listed.data.map((model) => model.peers.map((peer) => peer.peerId)), [[billable.peerId]], label)
      }
    }
  })
}

test('speech goes to the cheaper seller, and to its cheaper provider, by the price per character, whichever API each announces first', async (t) => {
  const speechOnly = { allowsPeerForPolicy: (req: SerializedHttpRequest) => req.path === '/v1/audio/speech', onResult: () => {} }
  // By token price the dearer one would win.
  const cheaper: MixedProvider = { protocols: [CHAT, 'openai-audio-speech'], price: 9, perCharacter: 0.00001 }
  const dearer: MixedProvider = { protocols: ['openai-audio-speech', CHAT], price: 1, perCharacter: 0.00003 }
  const first = { ...makeMixedSeller({ openai: dearer }), peerId: 'a'.repeat(40) as PeerInfo['peerId'] }
  const second = { ...makeMixedSeller({ openai: cheaper }), peerId: 'b'.repeat(40) as PeerInfo['peerId'] }
  for (const sellers of [[first, second], [second, first]]) {
    const h = await startHarness(t, sellers)
    h.node.router = speechOnly
    assert.equal((await speak(h, withPolicy({ sort: 'price' }), 'some-model')).status, 200)
    assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [second.peerId])
    const res = await fetch(`${h.url}/_antseed/route-preview?model=some-model`, { headers: withPolicy({ sort: 'price' }) })
    const { candidates } = await res.json() as { candidates: Array<{ peerId: string; rank: number | null; inputUsdPerMillion: number | null; outputUsdPerMillion: number | null }> }
    // Ranked the same, and no token price is shown, since none applies.
    assert.deepEqual(candidates.map((entry) => [entry.peerId, entry.rank, entry.inputUsdPerMillion, entry.outputUsdPerMillion]), [[second.peerId, 1, null, null], [first.peerId, 2, null, null]])
  }
  for (const providers of [{ one: dearer, two: cheaper }, { two: cheaper, one: dearer }]) {
    const h = await startHarness(t, [makeMixedSeller(providers)])
    assert.equal((await speak(h, {}, 'some-model')).status, 200)
    assert.equal(h.dispatched[0]?.headers['x-antseed-provider'], 'two')
  }
})

/** One seller of a model over chat and one other API. Each provider has a token price, and unit prices for that API or none. */
type PricedProvider = { protocols: ServiceApiProtocol[]; tokens: number; units?: UnitBillingComponentV1[] }
const makePricedSeller = (seed: string, trust: number, providers: Record<string, PricedProvider>): PeerInfo => ({
  ...makePeer(seed, { input: 1, output: 1, trust }),
  providers: Object.keys(providers),
  providerPricing: Object.fromEntries(Object.entries(providers).map(([name, { tokens }]) => [name, { defaults: tokenPrice(tokens, tokens) }])),
  providerServiceApiProtocols: Object.fromEntries(Object.entries(providers).map(([name, { protocols }]) => [name, { services: { 'some-model': protocols } }])),
  providerServiceUnitBillingModels: Object.fromEntries(Object.entries(providers).flatMap(([name, { protocols, units }]) => (units
    ? [[name, { services: { 'some-model': Object.fromEntries(protocols.filter((protocol) => protocol !== CHAT).map((protocol) => [protocol, { version: 1, components: units }])) } }]]
    : []))),
})
const perSecond = (priceUsd: number, resolution?: string): UnitBillingComponentV1[] => [{ unit: 'video_seconds', priceUsd, ...(resolution ? { match: { resolution } } : {}) }]
const perCharacter = (priceUsd: number): UnitBillingComponentV1[] => [{ unit: 'input_characters', priceUsd }]
const mediaPaths = { 'openai-audio-speech': '/v1/audio/speech', 'fal-video': '/fal/v1/video/queue', 'venice-video': '/api/v1/video/queue' } as const
const sendMedia = (h: Harness, protocol: keyof typeof mediaPaths, headers: Record<string, string>, fields: object = {}) => fetch(`${h.url}${mediaPaths[protocol]}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify({ model: 'some-model', ...(protocol === 'openai-audio-speech' ? { input: 'Hello there.', voice: 'alloy' } : { prompt: 'An ant', duration: protocol === 'venice-video' ? '5s' : 5 }), ...fields }),
})
/** The sellers a preview ranks, first to last, when the buyer's router allows only `protocol`. */
const rankedFor = async (h: Harness, protocol: keyof typeof mediaPaths, policy: RoutingPolicy): Promise<string[]> => {
  const router = h.node.router
  h.node.router = { allowsPeerForPolicy: (req: SerializedHttpRequest) => req.path === mediaPaths[protocol], onResult: () => {} }
  const res = await fetch(`${h.url}/_antseed/route-preview?model=some-model`, { headers: withPolicy(policy) })
  h.node.router = router
  return (await res.json() as { candidates: Array<{ peerId: string; rank: number | null }> }).candidates.filter((entry) => entry.rank !== null).map((entry) => entry.peerId)
}
const bothOrders = (other: ServiceApiProtocol): ServiceApiProtocol[][] => [[CHAT, other], [other, CHAT]]

for (const [name, protocol, free, paid] of [
  ['a speech seller free by its token price', 'openai-audio-speech', { tokens: 0 }, { tokens: 1, units: perCharacter(0.00003) }],
  ['a speech seller free by its unit price', 'openai-audio-speech', { tokens: 0, units: perCharacter(0) }, { tokens: 1, units: perCharacter(0.00003) }],
  ['a free fal video seller', 'fal-video', { tokens: 0, units: perSecond(0) }, { tokens: 1, units: perSecond(0.5) }],
  ['a free Venice video seller', 'venice-video', { tokens: 0, units: perSecond(0) }, { tokens: 1, units: perSecond(0.5) }],
] as Array<[string, keyof typeof mediaPaths, Omit<PricedProvider, 'protocols'>, Omit<PricedProvider, 'protocols'>]>) {
  for (const protocols of bothOrders(protocol)) {
    const freeSeller = makePricedSeller('b', 70, { openai: { protocols, ...free } })
    const paidSeller = makePricedSeller('a', 95, { openai: { protocols, ...paid } })
    const first = `announced for ${protocols[0] === CHAT ? 'chat' : 'it'} first`
    for (const policy of [{ sort: 'price' }, { sort: 'price', preferFreePeers: true }, { sort: 'trust', preferFreePeers: true }] as RoutingPolicy[]) {
      test(`${name} goes before a paid one, in requests and the preview: ${first}, ${JSON.stringify(policy)}`, async (t) => {
        const h = await startHarness(t, [paidSeller, freeSeller])
        assert.equal((await sendMedia(h, protocol, withPolicy(policy))).status, 200)
        assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [freeSeller.peerId])
        assert.deepEqual(await rankedFor(h, protocol, policy), [freeSeller.peerId, paidSeller.peerId])
      })
    }
    test(`${name} goes before a paid one in the buyer's own order by expected cost: ${first}`, async (t) => {
      // That order shares out requests that cost nearly the same, so this speech is long.
      const fields = protocol === 'openai-audio-speech' ? { input: 'a'.repeat(50_000) } : {}
      const h = await startHarness(t, [{ ...paidSeller, onChainReputationScore: 80 }, { ...freeSeller, onChainReputationScore: 80 }], { adaptiveRouting: { explorationRate: 0 }, routingPreferences: { preferFreePeers: false, maxInputUsdPerMillion: 100, minTrustScore: 0, allowedPeerIds: [], blockedPeerIds: [] } })
      assert.equal((await sendMedia(h, protocol, {}, fields)).status, 200)
      assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [freeSeller.peerId])
    })
    test(`${name} uses its free provider, not its paid one: ${first}`, async (t) => {
      const h = await startHarness(t, [makePricedSeller('a', 80, { aaa: { protocols, ...paid }, bbb: { protocols, ...free } })])
      assert.equal((await sendMedia(h, protocol, {})).status, 200)
      assert.equal(h.dispatched[0]?.headers['x-antseed-provider'], 'bbb')
    })
  }
}

for (const protocol of ['fal-video', 'venice-video'] as const) {
  for (const protocols of bothOrders(protocol)) {
    const first = `${protocol}, announced for ${protocols[0] === CHAT ? 'chat' : 'it'} first`
    for (const [name, worse, better, fields, previewed] of [
      ['one with a unit price, not one without', { tokens: 9 }, { tokens: 1, units: perSecond(0.5) }, {}, true],
      ['the cheaper one per second, whatever their token prices', { tokens: 1, units: perSecond(5) }, { tokens: 9, units: perSecond(0.5) }, {}, true],
      ['one whose prices cover it', { tokens: 1, units: perSecond(0.1, '1080p') }, { tokens: 9, units: perSecond(0.5) }, {}, false],
      ['the cheaper one at the resolution asked for', { tokens: 1, units: perSecond(5, '1080p') }, { tokens: 9, units: [...perSecond(9, '480p'), ...perSecond(0.5, '1080p')] }, { resolution: '1080p' }, false],
      ['the cheaper one, counting a price per video', { tokens: 1, units: [{ unit: 'video_generations', priceUsd: 3 }] }, { tokens: 9, units: perSecond(0.5) }, {}, true],
    ] as Array<[string, Omit<PricedProvider, 'protocols'>, Omit<PricedProvider, 'protocols'>, object, boolean]>) {
      test(`of one seller's providers a video goes to ${name}: ${first}`, async (t) => {
        const h = await startHarness(t, [makePricedSeller('a', 80, { aaa: { protocols, ...worse }, bbb: { protocols, ...better } })])
        assert.equal((await sendMedia(h, protocol, {}, fields)).status, 200)
        assert.equal(h.dispatched[0]?.headers['x-antseed-provider'], 'bbb')
      })
      test(`of several sellers a video goes to ${name}: ${first}`, async (t) => {
        const last = makePricedSeller('a', 80, { openai: { protocols, ...worse } })
        const best = makePricedSeller('b', 80, { openai: { protocols, ...better } })
        const h = await startHarness(t, [last, best])
        assert.equal((await sendMedia(h, protocol, withPolicy({ sort: 'price' }), fields)).status, 200)
        assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [best.peerId])
        // A preview has no request: it asks for a video the seller has a price for.
        if (previewed) assert.deepEqual(await rankedFor(h, protocol, { sort: 'price' }), [best.peerId, last.peerId])
      })
    }
    for (const source of ['a routing policy', 'the buyer'] as const) {
      const partial = makePricedSeller('a', 80, { openai: { protocols, tokens: 9, units: perSecond(0.1, '1080p') } })
      const full = makePricedSeller('b', 80, { openai: { protocols, tokens: 1, units: perSecond(0.5) } })
      const capped = async (t: TestContext) => {
        const h = await startHarness(t, [partial, full])
        if (source === 'the buyer') h.node.router = await buyerRouter({ defaults: tokenPrice(5, 5) })
        const headers = withPolicy({ ...(source === 'the buyer' ? {} : { maxInputUsdPerMillion: 5, maxOutputUsdPerMillion: 5 }), modelRoutes: { 'some-model': { peerIds: [partial.peerId, full.peerId] } } })
        return { h, headers }
      }
      test(`under token price limits of ${source} a seller whose unit prices do not cover the video is skipped: ${first}`, async (t) => {
        const { h, headers } = await capped(t)
        assert.equal((await sendMedia(h, protocol, headers)).status, 200)
        assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [full.peerId])
        assert.notEqual((await sendMedia(h, protocol, { ...headers, 'x-antseed-pin-peer': partial.peerId })).status, 200)
      })
      test(`under token price limits of ${source} that seller is still used and listed for the videos its prices cover: ${first}`, async (t) => {
        const { h, headers } = await capped(t)
        assert.equal((await sendMedia(h, protocol, headers, { resolution: '1080p' })).status, 200)
        assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [partial.peerId])
        const listed = await (await fetch(`${h.url}/v1/models`, { headers })).json() as { data: Array<{ peers: Array<{ peerId: string }> }> }
        assert.deepEqual(listed.data.flatMap((model) => model.peers.map((peer) => peer.peerId)).sort(), [partial.peerId, full.peerId].sort())
      })
    }
  }
}

for (const protocol of ['fal-video', 'venice-video'] as const) {
  for (const protocols of bothOrders(protocol)) {
    const first = `${protocol}, announced for ${protocols[0] === CHAT ? 'chat' : 'it'} first`
    const surcharged = [...perSecond(0.5), { unit: 'video_seconds', priceUsd: 0.2, match: { reference_video: 'true' } }] as UnitBillingComponentV1[]
    const takesReferences = (peer: PeerInfo): PeerInfo => ({ ...peer, providerServiceCapabilities: Object.fromEntries(peer.providers.map((provider) => [provider, { services: { 'some-model': { supportedParameters: ['reference_video_urls'] } } }])) })
    /** As the buyer's node and the seller do: a create they have no price for gets a 400. */
    const refuseUnpriced = (h: Harness) => {
      const sendRequest = h.node.sendRequest
      h.node.sendRequest = async (peer, request, options) => {
        const sent = await sendRequest(peer, request, options)
        const components = peer.providerServiceUnitBillingModels?.[request.headers['x-antseed-provider'] ?? 'openai']?.services?.['some-model']?.[protocol]?.components ?? []
        const usd = unitRequestUsd(unitPriceFacts(request)!, 'some-model', components)
        return usd === null || referenceVideoPriceProblem(request, 'some-model', components) ? { ...sent, statusCode: 400, body: Buffer.from('{"error":{"message":"no price for this video"}}') } : sent
      }
    }
    const reference = { reference_video_urls: ['https://example.com/clip.mp4'] }
    const priced = takesReferences(makePricedSeller('a', 80, { openai: { protocols, tokens: 1, units: surcharged } }))
    const unpriced = takesReferences(makePricedSeller('b', 80, { openai: { protocols, tokens: 1, units: perSecond(0.5) } }))
    const caps = { maxInputUsdPerMillion: 5, maxOutputUsdPerMillion: 5 }
    for (const [name, policy] of [['sorted by price', { sort: 'price' }], ['sorted by price under token price limits', { sort: 'price', ...caps }], ['in the buyer\'s own order', null]] as Array<[string, RoutingPolicy | null]>) {
      test(`a reference video goes to the seller with a price for it, not to a cheaper one without, ${name}: ${first}`, async (t) => {
        const h = await startHarness(t, [unpriced, priced], policy ? {} : { routingPreferences: { preferFreePeers: false, maxInputUsdPerMillion: 100, minTrustScore: 0, allowedPeerIds: [], blockedPeerIds: [] } })
        refuseUnpriced(h)
        assert.equal((await sendMedia(h, protocol, policy ? withPolicy(policy) : {}, reference)).status, 200)
        assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [priced.peerId])
      })
    }
    test(`a reference video goes to its seller's provider with a price for it, not to a cheaper one without: ${first}`, async (t) => {
      const h = await startHarness(t, [takesReferences(makePricedSeller('a', 80, { aaa: { protocols, tokens: 1, units: perSecond(0.5) }, bbb: { protocols, tokens: 1, units: surcharged } }))])
      refuseUnpriced(h)
      assert.equal((await sendMedia(h, protocol, {}, reference)).status, 200)
      assert.equal(h.dispatched[0]?.headers['x-antseed-provider'], 'bbb')
    })
    const reference0 = [...perSecond(0), { unit: 'video_seconds', priceUsd: 0, match: { reference_video: 'true' } }] as UnitBillingComponentV1[]
    const orders: Array<[string, RoutingPolicy | null]> = [
      ['sorted by price', { sort: 'price' }], ['sorted by price under token price limits', { sort: 'price', ...caps }],
      ['sorted by price with free sellers preferred', { sort: 'price', preferFreePeers: true }], ['sorted by trust with free sellers preferred', { sort: 'trust', preferFreePeers: true }],
      ['in the buyer\'s own order', null],
    ]
    for (const [name, policy] of orders) {
      for (const [what, paidUnits, freeUnits, fields, wins] of [
        ['a reference video goes to a paid seller with a price for it, not to a free one without', surcharged, perSecond(0), reference, 'paid'],
        ['a reference video goes to a free seller with a $0 price for it', surcharged, reference0, reference, 'free'],
        ['a video without a resolution goes to a paid seller, not to a free one that prices only 1080p', perSecond(0.5), perSecond(0, '1080p'), {}, 'paid'],
        ['a video goes to a free seller also when that has no price for reference videos', surcharged, perSecond(0), {}, 'free'],
      ] as Array<[string, UnitBillingComponentV1[], UnitBillingComponentV1[], object, 'paid' | 'free']>) {
        test(`${what}, ${name}: ${first}`, async (t) => {
          // Both have token price 0, as the seller setup suggests. Trust speaks against the one that should win, except when sorted by it.
          const freeTrust = (wins === 'paid') === (policy?.sort !== 'trust') ? 90 : 70
          const paid = takesReferences(makePricedSeller('a', 80, { openai: { protocols, tokens: 0, units: paidUnits } }))
          const free = takesReferences(makePricedSeller('b', freeTrust, { openai: { protocols, tokens: 0, units: freeUnits } }))
          const h = await startHarness(t, [free, paid], policy ? {} : { routingPreferences: { preferFreePeers: false, maxInputUsdPerMillion: 100, minTrustScore: 0, allowedPeerIds: [], blockedPeerIds: [] } })
          refuseUnpriced(h)
          assert.equal((await sendMedia(h, protocol, policy ? withPolicy(policy) : {}, fields)).status, 200)
          assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [(wins === 'paid' ? paid : free).peerId])
        })
      }
    }
    for (const [what, units, policy] of [['a paid provider with a price for it', surcharged, {}], ['a free provider with a $0 price for it, under a free-only policy', reference0, { maxInputUsdPerMillion: 0, maxOutputUsdPerMillion: 0 }]] as Array<[string, UnitBillingComponentV1[], RoutingPolicy]>) {
      test(`a reference video goes to its seller's ${what.slice(2)}, not to a free one without: ${first}`, async (t) => {
        const h = await startHarness(t, [takesReferences(makePricedSeller('a', 80, { aaa: { protocols, tokens: 0, units: perSecond(0) }, bbb: { protocols, tokens: 0, units } }))])
        refuseUnpriced(h)
        assert.equal((await sendMedia(h, protocol, withPolicy(policy), reference)).status, 200)
        assert.equal(h.dispatched[0]?.headers['x-antseed-provider'], 'bbb')
      })
    }
    for (const [name, units, fields, refused] of [
      ['without a length', perSecond(0.5), { duration: undefined }, 502],
      ['without the resolution its seller prices', perSecond(0.5, '1080p'), {}, 502],
      ['with a reference video its seller has no price for', perSecond(0.5), reference, 422],
    ] as Array<[string, UnitBillingComponentV1[], object, number]>) {
      test(`under token price limits a video ${name} gets the reason from a seller within them, and never reaches one over them: ${first}`, async (t) => {
        for (const [tokens, status] of [[1, 400], [9, refused]] as const) {
          const seller = takesReferences(makePricedSeller('a', 80, { openai: { protocols, tokens, units } }))
          const h = await startHarness(t, [seller])
          refuseUnpriced(h)
          assert.equal((await sendMedia(h, protocol, withPolicy(caps), fields)).status, status)
          assert.equal(h.dispatched.length, tokens === 1 ? 1 : 0)
        }
      })
    }
    for (const source of ['a routing policy', 'the buyer'] as const) {
      test(`under token price limits of ${source} an accepted video is retrieved while its seller states unit prices, and refused without being sent after that: ${first}`, async (t) => {
        const seller = makePricedSeller('a', 80, { openai: { protocols, tokens: 9, units: perSecond(0.1, '1080p') } })
        const h = await startHarness(t, [seller])
        if (source === 'the buyer') h.node.router = await buyerRouter({ defaults: tokenPrice(5, 5) })
        const headers = withPolicy(source === 'the buyer' ? {} : caps)
        const job = JSON.stringify({ [protocol === 'fal-video' ? 'request_id' : 'queue_id']: 'job-1' })
        const sent: string[] = []
        h.node.sendRequest = async (_peer, request) => {
          sent.push(request.path)
          return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(job) }
        }
        h.node.sendRequestStream = h.node.sendRequest
        assert.equal((await sendMedia(h, protocol, headers, { resolution: '1080p' })).status, 200)
        const retrievePath = mediaPaths[protocol].replace('/queue', '/retrieve')
        const retrieve = () => fetch(`${h.url}${retrievePath}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: job })
        const retrieved = await retrieve()
        assert.equal(retrieved.status, 200, await retrieved.text())
        // The buyer's node sends no video request to a seller without unit prices.
        delete seller.providerServiceUnitBillingModels
        assert.ok((await retrieve()).status >= 400)
        assert.deepEqual(sent, [mediaPaths[protocol], retrievePath])
      })
    }
    for (const source of ['a routing policy', 'a routing policy, with no check of the buyer\'s router', 'the buyer'] as const) {
      test(`a model that needs a reference video, priced only with one at 1080p, is listed, previewed and used under token price limits of ${source}: ${first}`, async (t) => {
        const match = { reference_video: 'true', resolution: '1080p' }
        const required = ['reference_video']
        const withUnits = (units: UnitBillingComponentV1[]) => {
          const seller = makePricedSeller('a', 80, { openai: { protocols, tokens: 9, units } })
          return { ...seller, providerServiceCapabilities: { openai: { services: { 'some-model': { supportedParameters: ['reference_video_urls'], video: { inputs: required, requiredInputs: required } } } } } } as PeerInfo
        }
        for (const [units, usable] of [[[{ unit: 'video_seconds', priceUsd: 0.1, match }], true], [perSecond(0.1, '1080p'), false]] as Array<[UnitBillingComponentV1[], boolean]>) {
          const h = await startHarness(t, [withUnits(units)])
          if (source === 'the buyer') h.node.router = await buyerRouter({ defaults: tokenPrice(5, 5) })
          else if (source !== 'a routing policy') h.node.router = { onResult: () => {} }
          const policy = source === 'the buyer' ? {} : caps
          assert.deepEqual((await listModels(h, policy)).map((model) => model.id), usable ? ['some-model'] : [])
          assert.deepEqual(await previewed(h, 'some-model', policy), [usable])
          assert.equal((await sendMedia(h, protocol, withPolicy(policy), { ...reference, resolution: '1080p' })).status === 200, usable)
        }
      })
    }
  }
}

/** `seller` with the video options each of its providers announces. */
const announcingVideo = (seller: PeerInfo, video: Record<string, object>): PeerInfo => ({
  ...seller,
  providerServiceCapabilities: Object.fromEntries(Object.entries(video).map(([provider, options]) => [provider, { services: { 'some-model': { video: options } } }])),
})
const ownOrder = { preferFreePeers: false, maxInputUsdPerMillion: 100, minTrustScore: 0, allowedPeerIds: [], blockedPeerIds: [] }

for (const protocol of ['fal-video', 'venice-video'] as const) {
  for (const protocols of bothOrders(protocol)) {
    const first = `${protocol}, announced for ${protocols[0] === CHAT ? 'chat' : 'it'} first`
    const cheap = { protocols, tokens: 1, units: perSecond(0.1) }
    const dear = { protocols, tokens: 1, units: perSecond(0.5) }
    for (const [asked, fields, narrow, wide, capable] of [
      ['a 1080p video', { resolution: '1080p' }, { resolutions: ['720p'] }, { resolutions: ['720p', '1080p'] }, 'dear'],
      ['a 1080p video', { resolution: '1080p' }, { resolutions: ['720p'] }, {}, 'dear'],
      ['a 9:16 video', { aspect_ratio: '9:16' }, { aspectRatios: ['16:9'] }, { aspectRatios: ['16:9', '9:16'] }, 'dear'],
      ['a 10 second video', { duration: protocol === 'venice-video' ? '10s' : 10 }, { durationsSeconds: [5] }, { durationsSeconds: [5, 10] }, 'dear'],
      ['a video with sound', { audio: true }, { audio: false }, { audio: true }, 'dear'],
      ['a 720p video', { resolution: '720p' }, { resolutions: ['720p'] }, { resolutions: ['720p', '1080p'] }, 'cheap'],
      ['a video with no resolution', {}, { resolutions: ['720p'] }, { resolutions: ['720p', '1080p'] }, 'cheap'],
      ['a 1080p video when the cheaper one announces no options', { resolution: '1080p' }, {}, { resolutions: ['720p', '1080p'] }, 'cheap'],
      ['a 1080p video when neither announces it', { resolution: '1080p' }, { resolutions: ['720p'] }, { resolutions: ['480p'] }, 'cheap'],
    ] as Array<[string, object, object, object, 'dear' | 'cheap']>) {
      const label = `${asked}, which ${JSON.stringify(narrow)} and ${JSON.stringify(wide)} are announced for: ${first}`
      test(`one seller's provider that announces the options asked for gets ${label}`, async (t) => {
        const h = await startHarness(t, [announcingVideo(makePricedSeller('a', 80, { cheap, dear }), { cheap: narrow, dear: wide })])
        assert.equal((await sendMedia(h, protocol, {}, fields)).status, 200)
        assert.equal(h.dispatched[0]?.headers['x-antseed-provider'], capable)
      })
      test(`the seller that announces the options asked for gets ${label}`, async (t) => {
        const sellers = { cheap: announcingVideo(makePricedSeller('a', 80, { openai: cheap }), { openai: narrow }), dear: announcingVideo(makePricedSeller('b', 80, { openai: dear }), { openai: wide }) }
        const h = await startHarness(t, Object.values(sellers))
        assert.equal((await sendMedia(h, protocol, withPolicy({ sort: 'price' }), fields)).status, 200)
        assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [sellers[capable].peerId])
      })
    }

    const mixedUnits = [...perSecond(0, '480p'), ...perSecond(0.1, '1080p')]
    /** As the buyer's node does: a paid create needs a channel, and it opens none for a create that costs nothing. */
    const refuseZeroChannels = (h: Harness) => {
      const sendRequest = h.node.sendRequest
      h.node.sendRequest = async (peer, request, options) => {
        const sent = await sendRequest(peer, request, options)
        const provider = request.headers['x-antseed-provider'] ?? 'openai'
        const components = peer.providerServiceUnitBillingModels?.[provider]?.services?.['some-model']?.[protocol]?.components ?? []
        const usd = unitRequestUsd(unitPriceFacts(request)!, 'some-model', components)
        return usd === 0 && !isRouteFreeByPrice(peer, provider, 'some-model', protocol) ? { ...sent, statusCode: 400, body: Buffer.from('{"error":{"message":"no channel for a free video"}}') } : sent
      }
    }
    for (const [name, policy] of [['sorted by price', { sort: 'price' }], ['sorted by price with free sellers preferred', { sort: 'price', preferFreePeers: true }], ['sorted by trust with free sellers preferred', { sort: 'trust', preferFreePeers: true }], ['in the buyer\'s own order', null]] as Array<[string, RoutingPolicy | null]>) {
      for (const [other, units, sortedByTrust] of [['a free seller', perSecond(0), true], ['a seller that bills it', perSecond(0.5), false]] as Array<[string, UnitBillingComponentV1[], boolean]>) {
        if (policy?.sort === 'trust' && !sortedByTrust) continue
        test(`a 480p video goes to ${other}, not to a more trusted one whose $0 price for it is beside paid ones, ${name}: ${first}`, async (t) => {
          const mixed = makePricedSeller('a', 90, { openai: { protocols, tokens: 0, units: mixedUnits } })
          const servable = makePricedSeller('b', 70, { openai: { protocols, tokens: 0, units } })
          const h = await startHarness(t, [mixed, servable], policy ? {} : { adaptiveRouting: { explorationRate: 0 }, routingPreferences: ownOrder })
          refuseZeroChannels(h)
          const headers = policy ? withPolicy(policy) : {}
          assert.equal((await sendMedia(h, protocol, headers, { resolution: '480p' })).status, 200)
          assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [servable.peerId])
        })
      }
    }
    test(`a 480p video goes to its seller's free provider, not to one whose $0 price for it is beside paid ones: ${first}`, async (t) => {
      const h = await startHarness(t, [makePricedSeller('a', 80, { aaa: { protocols, tokens: 0, units: mixedUnits }, bbb: { protocols, tokens: 0, units: perSecond(0) } })])
      refuseZeroChannels(h)
      assert.equal((await sendMedia(h, protocol, {}, { resolution: '480p' })).status, 200)
      assert.equal(h.dispatched[0]?.headers['x-antseed-provider'], 'bbb')
    })
    test(`a seller with a $0 price beside paid ones still gets the videos it bills, and the reason for the others when it is the only one: ${first}`, async (t) => {
      const h = await startHarness(t, [makePricedSeller('a', 80, { openai: { protocols, tokens: 0, units: mixedUnits } })])
      refuseZeroChannels(h)
      assert.equal((await sendMedia(h, protocol, {}, { resolution: '1080p' })).status, 200)
      const refused = await sendMedia(h, protocol, {}, { resolution: '480p' })
      assert.deepEqual([refused.status, h.dispatched.length], [400, 2])
      assert.match(await refused.text(), /no channel for a free video/)
    })

    for (const [name, units, video, field, wanted] of [
      ['the resolution its seller prices second', [...perSecond(0.1, '720p'), ...perSecond(0.5, '1080p')], {}, 'resolution', '1080p'],
      ['a resolution its seller announces beside one price for all', perSecond(0.1), { resolutions: ['720p', '1080p'] }, 'resolution', '1080p'],
      ['an aspect ratio its seller announces beside prices by resolution', [...perSecond(0.1, '720p'), ...perSecond(0.5, '1080p')], { aspectRatios: ['16:9', '9:16'] }, 'aspect_ratio', '9:16'],
      ['the one resolution its seller bills', mixedUnits, {}, 'resolution', '1080p'],
    ] as Array<[string, UnitBillingComponentV1[], object, string, string]>) {
      test(`a video model is listed and eligible when the buyer's router allows only ${name}: ${first}`, async (t) => {
        const h = await startHarness(t, [announcingVideo(makePricedSeller('a', 80, { openai: { protocols, tokens: 1, units } }), { openai: video })])
        h.node.router = { allowsPeerForPolicy: (req: SerializedHttpRequest) => req.path === mediaPaths[protocol] && JSON.parse(Buffer.from(req.body).toString('utf8'))[field] === wanted, onResult: () => {} }
        assert.deepEqual((await listModels(h)).map((model) => model.id), ['some-model'])
        assert.deepEqual(await previewed(h, 'some-model'), [true])
        assert.equal((await sendMedia(h, protocol, {}, { [field]: wanted })).status, 200)
        assert.notEqual((await sendMedia(h, protocol, {}, { [field]: 'another' })).status, 200)
      })
    }
  }
  const sampled = async (t: TestContext, count: number, video: object, units: UnitBillingComponentV1[], allows: (body: Record<string, unknown>) => boolean, supportedParameters?: string[]) => {
    const sellers = Array.from({ length: count }, (_, index): PeerInfo => ({
      ...makePricedSeller('a', 80, { openai: { protocols: [protocol], tokens: 1, units } }),
      providerServiceCapabilities: { openai: { services: { 'some-model': { video, ...(supportedParameters ? { supportedParameters } : {}) } } } },
      peerId: index.toString(16).padStart(40, '0') as PeerInfo['peerId'],
    }))
    const h = await startHarness(t, sellers)
    const asked: Array<Record<string, unknown>> = []
    const askedOf = new Map<string, Array<Record<string, unknown>>>()
    let bytes = 0
    h.node.router = {
      allowsPeerForPolicy: (req: SerializedHttpRequest, peer: PeerInfo) => {
        const body = JSON.parse(Buffer.from(req.body).toString('utf8')) as Record<string, unknown>
        asked.push(body)
        askedOf.set(peer.peerId, [...(askedOf.get(peer.peerId) ?? []), body])
        bytes += req.body.length
        return allows(body)
      },
      onResult: () => {},
    }
    const listed = (await listModels(h)).map((model) => model.id)
    return { h, asked, askedOf, listed, bytes }
  }
  test(`refused video models with many lengths and options are each asked about in all of them once, before other combinations can use up the room: ${protocol}`, async (t) => {
    const durationsSeconds = Array.from({ length: 28 }, (_, index) => index + 3)
    const resolutions = ['480p', '720p', '1080p']
    const aspectRatios = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9']
    const { askedOf, listed, bytes } = await sampled(t, 40, { durationsSeconds, resolutions, aspectRatios, audio: true, inputs: ['video'], requiredInputs: ['video'] }, perSecond(0.1), () => false)
    // There is no room for every combination, and the router may allow one that was not asked about.
    assert.deepEqual(listed, ['some-model'])
    assert.ok(bytes <= 8 * 1024 * 1024)
    assert.equal(askedOf.size, 40)
    for (const asked of askedOf.values()) {
      // 28 lengths, then 3 resolutions, 6 aspect ratios, and with and without sound.
      const first = asked.slice(0, 39)
      assert.deepEqual(first.slice(0, 28).map((body) => Number.parseInt(String(body['duration']), 10)), durationsSeconds)
      assert.deepEqual([...new Set(first.map((body) => body['resolution']))], [undefined, ...resolutions])
      assert.deepEqual([...new Set(first.map((body) => body['aspect_ratio']))], [undefined, ...aspectRatios])
      assert.equal(first.length, 39)
    }
  })
  const small = { durationsSeconds: [5, 10], resolutions: ['720p', '1080p'], aspectRatios: ['16:9', '9:16'] }
  test(`a video model is asked about in every combination of its lengths and options once, and not listed when all are refused: ${protocol}`, async (t) => {
    const { h, asked, listed } = await sampled(t, 1, small, perSecond(0.1), () => false)
    assert.deepEqual(listed, [])
    // 2 lengths, with either resolution or none, and either aspect ratio or none.
    assert.equal(asked.length, 2 * 3 * 3)
    assert.equal(new Set(asked.map((body) => JSON.stringify([body['duration'], body['resolution'], body['aspect_ratio']]))).size, asked.length)
    assert.deepEqual(await previewed(h, 'some-model'), [false])
  })
  test(`video models of sellers the default router refuses by trust are not listed, however many options they have: ${protocol}`, async (t) => {
    const video = { durationsSeconds: Array.from({ length: 28 }, (_, index) => index + 3), resolutions: ['480p', '720p', '1080p'], aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'], audio: true }
    const { h } = await sampled(t, 60, video, perSecond(0.1), () => false)
    h.node.router = await localPlugin.createRouter({ ANTSEED_MIN_REPUTATION: '90' })
    assert.deepEqual((await listModels(h)).map((model) => model.id), [])
    const { candidates } = await (await fetch(`${h.url}/_antseed/route-preview?model=some-model`, { headers: withPolicy({}) })).json() as { candidates: Array<{ reasons: string[] }> }
    assert.deepEqual([...new Set(candidates.map(({ reasons }) => reasons.join()))], ['buyer config: reputation 80 below 90'])
  })
  for (const [what, wanted] of [['10 second 1080p', { resolution: '1080p' }], ['10 second 1080p 9:16', { resolution: '1080p', aspect_ratio: '9:16' }]] as const) {
    test(`a video model is listed, eligible and used when the buyer's router allows only its ${what} videos: ${protocol}`, async (t) => {
      const duration = protocol === 'venice-video' ? '10s' : 10
      const { h, listed } = await sampled(t, 1, small, perSecond(0.1), (body) => Object.entries({ duration, ...wanted }).every(([name, value]) => body[name] === value))
      assert.deepEqual(listed, ['some-model'])
      assert.deepEqual(await previewed(h, 'some-model'), [true])
      assert.equal((await sendMedia(h, protocol, {}, { duration, ...wanted })).status, 200)
      assert.notEqual((await sendMedia(h, protocol, {}, wanted)).status, 200)
    })
  }
  test(`a seller stays eligible in the preview behind many refused ones with more combinations than there is room for: ${protocol}`, async (t) => {
    const lengths = Array.from({ length: 28 }, (_, index) => index + 3)
    const video = { ...small, durationsSeconds: lengths, aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'], inputs: ['video'], requiredInputs: ['video'] }
    const { h } = await sampled(t, 40, video, perSecond(0.1), () => false)
    const last = (39).toString(16).padStart(40, '0')
    h.node.router = { allowsPeerForPolicy: (req: SerializedHttpRequest, peer: PeerInfo) => peer.peerId === last && JSON.parse(Buffer.from(req.body).toString('utf8')).resolution === '1080p', onResult: () => {} }
    const { candidates } = await (await fetch(`${h.url}/_antseed/route-preview?model=some-model`, { headers: withPolicy({}) })).json() as { candidates: Array<{ peerId: string; eligible: boolean }> }
    assert.deepEqual(candidates.filter((entry) => entry.eligible).map((entry) => entry.peerId), [last])
  })
  test(`a video model stays listed, and is not called refused, when its lengths leave no room for the options the buyer's router allows: ${protocol}`, async (t) => {
    const required = ['audio', 'reference_image']
    const { h, asked, listed, bytes } = await sampled(t, 1, { durationsSeconds: long, resolutions: ['720p', '1080p'], inputs: required, requiredInputs: required }, perSecond(0.1),
      (body) => body['resolution'] === '1080p', ['audio_url', 'reference_image_urls', 'reference_image_url', 'ref_image_urls', 'image_urls', 'elements'])
    assert.ok(asked.length > 64 && asked.every((body) => body['resolution'] === undefined))
    assert.deepEqual(listed, ['some-model'])
    assert.ok(bytes <= 2 * 1024 * 1024)
    const { candidates } = await (await fetch(`${h.url}/_antseed/route-preview?model=some-model`, { headers: withPolicy({}) })).json() as { candidates: Array<{ eligible: boolean; reasons: string[] }> }
    assert.deepEqual(candidates.map(({ eligible, reasons }) => [eligible, reasons]), [[false, ['not checked against the buyer\'s limits: too many sample videos for one preview']]])
  })

  // What a seller announces may be out of date or spelled otherwise, so it may take the video all the same.
  const spread = { adaptiveRouting: { explorationRate: 0 }, routingPreferences: ownOrder }
  test(`a seller that rules the video out is never probed while one that takes it is ready, but is when none does: ${protocol}`, async (t) => {
    const offer = (units: UnitBillingComponentV1[]) => ({ openai: { protocols: [protocol], tokens: 1, units } })
    const capable = announcingVideo(makePricedSeller('a', 80, offer(perSecond(0.5))), { openai: { aspectRatios: ['9:16'] } })
    const narrow = announcingVideo(makePricedSeller('b', 80, offer(perSecond(5))), { openai: { aspectRatios: ['16:9'] } })
    // A video is never sent to a second seller after one refused it, so a probe of the wrong one would fail the request.
    for (const [aspect_ratio, tried] of [['9:16', capable], ['1:1', narrow]] as const) {
      const h = await startHarness(t, [capable, narrow], { adaptiveRouting: { random: () => 0, explorationRate: 1 }, routingPreferences: ownOrder })
      Object.assign(h.node, { getActiveBuyerChannels: () => [capable, narrow].map(({ peerId }) => ({ peerId })) })
      // Only the capable seller has recent data, so the other one is due for a probe.
      ;(h.proxy as any)._recordSellerSuccess(capable.peerId, 'some-model', { firstTokenMs: 1000, outputTokens: 0, streamed: false })
      assert.equal((await sendMedia(h, protocol, {}, { aspect_ratio })).status, 200)
      assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [tried.peerId])
    }
  })
  for (const [what, idle, fields] of [
    ['has no price for it', announcingVideo(makePricedSeller('b', 95, { openai: { protocols: [protocol], tokens: 1, units: perSecond(0.1, '720p') } }), { openai: {} }), { resolution: '1080p' }],
    ['announces other options', announcingVideo(makePricedSeller('b', 95, { openai: { protocols: [protocol], tokens: 1, units: perSecond(0.1) } }), { openai: { resolutions: ['720p'] } }), { resolution: '1080p' }],
  ] as Array<[string, PeerInfo, object]>) {
    test(`a video goes to the one seller that bills it while that has no room, not to an idle one that ${what}: ${protocol}`, async (t) => {
      const busy = { ...announcingVideo(makePricedSeller('a', 70, { openai: { protocols: [protocol], tokens: 1, units: perSecond(0.5) } }), { openai: { resolutions: ['1080p'] } }), maxConcurrency: 1 }
      const roomy = { ...busy, peerId: 'c'.repeat(40) as PeerInfo['peerId'], maxConcurrency: 2 }
      for (const [peers, second] of [[[idle, busy], busy], [[idle, busy, roomy], roomy]] as Array<[PeerInfo[], PeerInfo]>) {
        const h = await startHarness(t, peers, { adaptiveRouting: { random: () => 0, spreadTolerance: 0, explorationRate: 0 }, routingPreferences: ownOrder })
        const sendRequest = h.node.sendRequest
        let finish = () => {}
        const held = new Promise<void>((resolve) => { finish = resolve })
        let started = () => {}
        const sent = new Promise<void>((resolve) => { started = resolve })
        h.node.sendRequest = async (peer, request, options) => {
          const answer = await sendRequest(peer, request, options)
          if (h.dispatched.length === 1) { started(); await held }
          return answer
        }
        const first = sendMedia(h, protocol, { 'x-antseed-pin-peer': busy.peerId }, fields)
        await sent
        assert.equal((await sendMedia(h, protocol, {}, fields)).status, 200)
        finish()
        assert.equal((await first).status, 200)
        assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [busy.peerId, second.peerId])
      }
    })
  }
  for (const [name, policy] of [['in the buyer\'s own order', null], ['sorted by price', { sort: 'price' }]] as Array<[string, RoutingPolicy | null]>) {
    test(`a video goes to a seller whose price for it comes to some USDC, not to one whose price rounds to none, ${name}: ${protocol}`, async (t) => {
      const perVideo = (seed: string, priceUsd: number) => makePricedSeller(seed, 80, { openai: { protocols: [protocol], tokens: 1, units: [{ unit: 'video_generations', priceUsd }] } })
      const unpayable = perVideo('a', 0.0000004)
      const payable = perVideo('b', 0.000001)
      const headers = policy ? withPolicy(policy) : {}
      // Both cost next to nothing, so the order by expected cost shares videos between them unless one has no price.
      for (const draw of [0, 0.999]) {
        const h = await startHarness(t, [unpayable, payable], { adaptiveRouting: { random: () => draw, explorationRate: 0 }, routingPreferences: ownOrder })
        assert.equal((await sendMedia(h, protocol, headers)).status, 200)
        assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [payable.peerId])
      }
    })
  }
  for (const [what, units, priced, fields] of [
    ['has no price for its reference video', perSecond(0.1), [{ unit: 'video_seconds', priceUsd: 0.5, match: { reference_video: 'true' } }], { reference_video_urls: ['https://example.com/clip.mp4'] }],
    ['lists it at $0 beside paid ones', [...perSecond(0, '480p'), ...perSecond(0.1, '1080p')], perSecond(0.5), { resolution: '480p' }],
  ] as Array<[string, UnitBillingComponentV1[], UnitBillingComponentV1[], object]>) {
    test(`a seller that ${what} is never probed for a video while one with a price is ready, and still gets it when none has one: ${protocol}`, async (t) => {
      const seller = (seed: string, components: UnitBillingComponentV1[]): PeerInfo => ({
        ...makePricedSeller(seed, 80, { openai: { protocols: [protocol], tokens: 1, units: components } }),
        providerServiceCapabilities: { openai: { services: { 'some-model': { supportedParameters: ['reference_video_urls'] } } } },
      })
      const unpriced = seller('b', units)
      for (const [known, tried] of [[seller('a', priced), ['a']], [seller('a', units), ['a', 'b']]] as const) {
        const h = await startHarness(t, [known, unpriced], { adaptiveRouting: { random: () => 0, explorationRate: 1 }, routingPreferences: ownOrder })
        Object.assign(h.node, { getActiveBuyerChannels: () => [known, unpriced].map(({ peerId }) => ({ peerId })) })
        ;(h.proxy as any)._recordSellerSuccess(known.peerId, 'some-model', { firstTokenMs: 1000, outputTokens: 0, streamed: false })
        assert.equal((await sendMedia(h, protocol, {}, fields)).status, 200)
        assert.equal(h.dispatched.length, 1)
        assert.ok((tried as readonly string[]).includes(h.dispatched[0]!.peerId[0]!), h.dispatched[0]!.peerId)
      }
    })
  }
  // Every seller can only be asked for a video made from another one.
  const fromVideo = (peer: PeerInfo, video: object = {}): PeerInfo => ({
    ...peer,
    providerServiceCapabilities: { openai: { services: { 'some-model': { supportedParameters: ['reference_video_urls'], video: { inputs: ['reference_video'], requiredInputs: ['reference_video'], ...video } } } } },
  } as PeerInfo)
  const reference = { reference_video_urls: ['https://example.com/clip.mp4'], resolution: '1080p' }
  const referenceUnits: UnitBillingComponentV1[] = [{ unit: 'video_seconds', priceUsd: 0.5, match: { reference_video: 'true' } }]
  const billing = fromVideo(makePricedSeller('b', 70, { openai: { protocols: [protocol], tokens: 1, units: referenceUnits } }))
  for (const [what, refusing] of [
    ['has no price for its reference video', fromVideo(makePricedSeller('a', 95, { openai: { protocols: [protocol], tokens: 1, units: perSecond(0.1) } }))],
    ['announces other options', fromVideo(makePricedSeller('a', 95, { openai: { protocols: [protocol], tokens: 1, units: referenceUnits } }), { resolutions: ['720p'] })],
  ] as Array<[string, PeerInfo]>) {
    const chain = (peerIds: string[], strict = false): RoutingPolicy => ({ modelRoutes: { 'some-model': { peerIds, strict } } })
    for (const [name, policy] of [
      ['without a policy', null],
      ['sorted by trust', { sort: 'trust' }],
      ['sorted by latency', { sort: 'latency' }],
      ['sorted by trust with free sellers preferred', { sort: 'trust', preferFreePeers: true }],
      ['with a route chain that starts with the other one', chain([refusing.peerId, billing.peerId])],
      ['with a route chain of only the other one', chain([refusing.peerId])],
    ] as Array<[string, RoutingPolicy | null]>) {
      test(`a video goes to the ready seller that bills it, not to a more trusted one that ${what}, ${name}: ${protocol}`, async (t) => {
        const h = await startHarness(t, [refusing, billing], { adaptiveRouting: { random: () => 0, explorationRate: 0 } })
        // Only the other one has been measured, so a sort by latency would put it first.
        ;(h.proxy as any)._recordSellerSuccess(refusing.peerId, 'some-model', { firstTokenMs: 10, outputTokens: 0, streamed: true })
        assert.equal((await sendMedia(h, protocol, policy ? withPolicy(policy) : {}, reference)).status, 200)
        assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [billing.peerId])
        // A preview asks for no resolution, so there only a missing price rules a seller out.
        if (policy && what.startsWith('has no price')) {
          assert.deepEqual(await rankedFor(h, protocol, policy), [billing.peerId, refusing.peerId])
        }
      })
    }
    test(`a conversation does not keep a video at a seller that ${what} while a ready one bills it: ${protocol}`, async (t) => {
      for (const policy of [null, { sort: 'trust' }] as Array<RoutingPolicy | null>) {
        const h = await startHarness(t, [refusing, billing], { adaptiveRouting: { random: () => 0, explorationRate: 0 }, routingPreferences: ownOrder })
        const headers = { ...(policy ? withPolicy(policy) : {}), 'x-antseed-prefer-peer': refusing.peerId }
        const res = await sendMedia(h, protocol, headers, reference)
        assert.equal(res.status, 200)
        assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [billing.peerId])
        assert.notEqual(decodeServedSelection(res.headers.get(ROUTE_SELECTION_HEADER) ?? undefined)?.pick, 'conversation')
        // While the one that bills it is failing, the conversation's seller is asked as before.
        for (let index = 0; index < 10; index += 1) (h.proxy as any)._recordSellerFailure(billing.peerId, 'some-model', 'failed', 1)
        assert.equal((await sendMedia(h, protocol, headers, reference)).status, 200)
        assert.equal(h.dispatched[1]?.peerId, refusing.peerId)
      }
    })
    test(`a strict route of sellers that can't take a video keeps its order and lets in no other, when its first one ${what}: ${protocol}`, async (t) => {
      const other = { ...refusing, peerId: 'c'.repeat(40) as PeerInfo['peerId'] }
      for (const order of [[refusing, other], [other, refusing]]) {
        const h = await startHarness(t, [refusing, other, billing])
        const policy = chain(order.map(({ peerId }) => peerId), true)
        assert.equal((await sendMedia(h, protocol, withPolicy(policy), reference)).status, 200)
        assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [order[0]!.peerId])
        assert.deepEqual(await rankedFor(h, protocol, policy), order.map(({ peerId }) => peerId))
      }
    })
  }
  const sound = protocol === 'fal-video' ? { generate_audio: true } : { audio: true }
  const cheapUnits = { protocols: [protocol], tokens: 1, units: perSecond(0.1) }
  const dearUnits = { protocols: [protocol], tokens: 1, units: perSecond(0.5) }
  for (const [asked, fields, excludes, takes] of [
    ['sound', sound, { audio: false }, { audio: true }],
    ['an aspect ratio of 1:1', { aspect_ratio: '1:1' }, { aspectRatios: ['16:9', '9:16'] }, { aspectRatios: ['1:1'] }],
    ['the resolution spelled 720P', { resolution: '720P' }, { resolutions: ['720p'] }, { resolutions: ['720P'] }],
  ] as Array<[string, object, object, object]>) {
    const cheapest = announcingVideo(makePricedSeller('a', 80, { openai: cheapUnits }), { openai: excludes })
    const dearest = announcingVideo(makePricedSeller('b', 95, { openai: dearUnits }), { openai: excludes })
    const capable = announcingVideo(makePricedSeller('c', 70, { openai: dearUnits }), { openai: takes })
    const sentTo = async (h: Harness, policy: RoutingPolicy | null) => {
      for (let index = 0; index < 12; index += 1) assert.equal((await sendMedia(h, protocol, policy ? withPolicy(policy) : {}, fields)).status, 200)
      return [...new Set(h.dispatched.map((entry) => entry.peerId))]
    }
    for (const [name, policy] of [['in the buyer\'s own order', null], ['sorted by price', { sort: 'price' }]] as Array<[string, RoutingPolicy | null]>) {
      test(`a video with ${asked}, which every seller rules out, goes to the cheapest one ${name}: ${protocol}`, async (t) => {
        assert.deepEqual(await sentTo(await startHarness(t, [dearest, cheapest], spread), policy), [cheapest.peerId])
      })
      test(`a video with ${asked} goes to the one seller that announces it, ${name}: ${protocol}`, async (t) => {
        assert.deepEqual(await sentTo(await startHarness(t, [dearest, cheapest, capable], spread), policy), [capable.peerId])
      })
      for (const [why, mark] of [
        ['is cooling down', (h: Harness) => { (h.proxy as any)._peerHealth.set(capable.peerId, { failureStreak: 3, cooldownUntil: Date.now() + 60_000, lastFailureAt: Date.now(), lastReason: 'seller-5xx', windowStartedAt: 0, episodeStartedAt: 0, lastSuccessAt: 0 }) }],
        ['keeps failing', (h: Harness) => { for (let index = 0; index < 10; index += 1) (h.proxy as any)._recordSellerFailure(capable.peerId, 'some-model', 'failed', 1) }],
      ] as Array<[string, (h: Harness) => void]>) {
        test(`a video with ${asked} goes to the cheapest seller ${name} while the one that announces it ${why}: ${protocol}`, async (t) => {
          const h = await startHarness(t, [dearest, cheapest, capable], spread)
          mark(h)
          assert.deepEqual(await sentTo(h, policy), [cheapest.peerId])
        })
      }
      test(`a video with ${asked} goes to the cheapest seller ${name} when the one that announces it is blocked: ${protocol}`, async (t) => {
        const blocked = { blockedPeerIds: [capable.peerId] }
        const h = await startHarness(t, [dearest, cheapest, capable], { ...spread, routingPreferences: { ...ownOrder, ...(policy ? {} : blocked) } })
        assert.deepEqual(await sentTo(h, policy && { ...policy, ...blocked }), [cheapest.peerId])
      })
    }
    test(`a video with ${asked} goes to its seller's cheapest provider when all rule it out, and to one that announces it: ${protocol}`, async (t) => {
      for (const [video, chosen] of [[{ cheap: excludes, dear: excludes }, 'cheap'], [{ cheap: excludes, dear: takes }, 'dear']] as const) {
        const h = await startHarness(t, [announcingVideo(makePricedSeller('a', 80, { dear: dearUnits, cheap: cheapUnits }), video)])
        assert.equal((await sendMedia(h, protocol, {}, fields)).status, 200)
        assert.equal(h.dispatched[0]?.headers['x-antseed-provider'], chosen)
      }
    })
  }
  for (const [name, policy] of [['in the buyer\'s own order', null], ['sorted by price', { sort: 'price' }], ['with free sellers preferred', { sort: 'price', preferFreePeers: true }]] as Array<[string, RoutingPolicy | null]>) {
    test(`a $0 price beside paid ones counts as none ${name} also when no seller announces the resolution asked for, or all have such a price: ${protocol}`, async (t) => {
      const units = [...perSecond(0, '480p'), ...perSecond(0.1, '1080p')]
      const resolutions = { openai: { resolutions: ['1080p'] } }
      const mixed = (seed: string, trust: number) => announcingVideo(makePricedSeller(seed, trust, { openai: { protocols: [protocol], tokens: 0, units } }), resolutions)
      const billing = announcingVideo(makePricedSeller('b', 70, { openai: { protocols: [protocol], tokens: 0, units: perSecond(0.5) } }), resolutions)
      const headers = policy ? withPolicy(policy) : {}
      const h = await startHarness(t, [mixed('a', 90), billing], spread)
      assert.equal((await sendMedia(h, protocol, headers, { resolution: '480p' })).status, 200)
      assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [billing.peerId])
      const all = await startHarness(t, [mixed('a', 90), mixed('c', 70)], spread)
      const sent = await sendMedia(all, protocol, headers, { resolution: '480p' })
      assert.notEqual(decodeServedSelection(sent.headers.get(ROUTE_SELECTION_HEADER) ?? undefined)?.channel, 'free')
    })
  }
}

test('a router check that can\'t be read for one seller refuses that seller alone, and the request goes to the next one', async (t) => {
  for (const check of ['allowsPeerForPolicy', 'allowsPeerForPricing'] as const) {
    for (const policy of [null, { sort: 'price' }] as Array<RoutingPolicy | null>) {
      const sellers = [makePeer('a', { input: 1, output: 1, trust: 90 }), makePeer('b', { input: 2, output: 2, trust: 80 })]
      const h = await startHarness(t, sellers)
      let reads = 0
      h.node.router = Object.defineProperty({ onResult: () => {} }, check, { get: () => {
        reads += 1
        if (reads === 1) throw new Error('not ready')
        return () => true
      } })
      const res = await chat(h, policy ? withPolicy(policy) : {})
      assert.equal(res.status, 200, await res.text())
      assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [sellers[1]!.peerId])
      // The next request asks about the first seller again.
      assert.equal((await chat(h, policy ? withPolicy(policy) : {})).status, 200)
      assert.equal(h.dispatched[1]?.peerId, sellers[0]!.peerId)
    }
  }
})

test('a preview shows no token price for a model only its video can be used of, whichever API is announced first', async (t) => {
  for (const other of ['fal-video', 'venice-video'] as const) {
    for (const protocols of [[CHAT, other], [other, CHAT]] as ServiceApiProtocol[][]) {
      const h = await startHarness(t, [makeMixedSeller({ openai: { protocols, price: 9 } })])
      h.node.router = { allowsPeerForPolicy: (req: SerializedHttpRequest) => req.path.endsWith('/video/queue'), onResult: () => {} }
      assert.deepEqual(await quoted(h), [[true, null]], protocols.join())
    }
  }
})

test('the list and the preview show the provider chat goes through, by its token price, whichever API each is announced as first', async (t) => {
  for (const other of ['openai-audio-speech', 'openai-images'] as const) {
    for (const protocols of [[other, CHAT], [CHAT, other]] as ServiceApiProtocol[][]) {
      for (const [mixedPrice, chatPrice] of [[1, 9], [9, 1]] as const) {
        const mixed = { protocols, price: mixedPrice }
        const plain = { protocols: [CHAT], price: chatPrice }
        for (const providers of [{ mixed, plain }, { plain, mixed }]) {
          const h = await startHarness(t, [makeMixedSeller(providers)])
          h.node.router = onlyChat
          const label = `${protocols}, $${mixedPrice} and $${chatPrice}, ${Object.keys(providers)[0]} first`
          const cheapest = mixedPrice < chatPrice ? 'mixed' : 'plain'
          assert.deepEqual((await listModels(h)).map((model) => [model.type, model.peers.map((peer) => [peer.provider, peer.inputUsdPerMillion])]), [['text', [[cheapest, 1]]]], label)
          for (const policy of [{}, { maxInputUsdPerMillion: 12 }]) assert.deepEqual(await quoted(h, policy), [[true, 1]], label)
          assert.equal((await chat(h, {}, 'some-model')).status, 200, label)
          assert.equal(h.dispatched[0]!.headers['x-antseed-provider'], cheapest, label)
        }
      }
    }
  }
})

test('chat with a model that answers in text and images goes to its cheapest provider by token price', async (t) => {
  const plain: MixedProvider = { protocols: [CHAT], price: 9 }
  for (const protocols of [['openai-images', CHAT], [CHAT, 'openai-images'], [CHAT]] as ServiceApiProtocol[][]) {
    for (const price of [0, 1]) {
      const mixed: MixedProvider = { protocols, price, outputs: ['text', 'image'] }
      for (const providers of [{ mixed, plain }, { plain, mixed }]) {
        for (const policy of [undefined, {}, { sort: 'price', preferFreePeers: true }, { maxInputUsdPerMillion: 12 }, ...(price === 0 ? [FREE_ONLY_PRICE_CAPS] : [])] as Array<RoutingPolicy | undefined>) {
          const seller = makeMixedSeller(providers)
          const h = await startHarness(t, [seller])
          h.node.router = onlyChat
          const label = `${protocols}, $${price}, ${Object.keys(providers)[0]} first, ${JSON.stringify(policy)}`
          assert.deepEqual(await quoted(h, policy), [[true, price]], label)
          const headers = policy ? withPolicy(policy) : {}
          for (const model of ['some-model', `${seller.peerId}@some-model`]) assert.equal((await chat(h, headers, model)).status, 200, label)
          assert.deepEqual(h.dispatched.map((sent) => sent.headers['x-antseed-provider']), ['mixed', 'mixed'], label)
          assert.deepEqual((await listModels(h, policy)).map((model) => model.peers.map((peer) => [peer.provider, peer.inputUsdPerMillion])), [[['mixed', price]]], label)
        }
      }
    }
  }
  // Its images keep their own API, type and price.
  for (const protocols of [['openai-images', CHAT], [CHAT, 'openai-images']] as ServiceApiProtocol[][]) {
    const h = await startHarness(t, [makeMixedSeller({ mixed: { protocols, price: 1, outputs: ['text', 'image'] } })])
    for (const [cap, usable] of [[0.01, true], [0.0001, false]] as const) {
      const policy = { maxImageUsdPerImage: cap }
      assert.deepEqual((await listModels(h, policy)).map((model) => model.type), [usable ? 'image' : 'text'])
      const sent = await fetch(`${h.url}/v1/images/generations`, { method: 'POST', headers: { 'content-type': 'application/json', ...withPolicy(policy) }, body: JSON.stringify({ model: 'some-model', prompt: 'An ant' }) })
      assert.equal(sent.status === 200, usable)
    }
  }
})

const textAndImages: MixedProvider['outputs'] = ['text', 'image']
const imagesAndChat: ServiceApiProtocol[][] = [['openai-images', CHAT], [CHAT, 'openai-images']]
const chatOnPaidOnly = (req: SerializedHttpRequest): boolean =>
  req.path === '/v1/images/generations' || (req.path === '/v1/chat/completions' && req.headers['x-antseed-provider'] === 'paid')
const previewCases: Array<{ name: string; free: Partial<MixedProvider>; paid: Partial<MixedProvider>; allows: (req: SerializedHttpRequest) => boolean; through: 'free' | 'paid' }> = [
  { name: 'chat is refused on the free provider', free: { perImage: 0.001 }, paid: { perImage: 0.05 }, allows: chatOnPaidOnly, through: 'paid' },
  { name: 'the free provider has the dearer images', free: { perImage: 0.05 }, paid: { perImage: 0.001 }, allows: () => true, through: 'free' },
  { name: 'only the free provider makes images', free: {}, paid: { protocols: [CHAT], outputs: undefined }, allows: () => true, through: 'free' },
]
for (const { name, allows, through, ...prices } of previewCases) {
  test(`the preview quotes the provider chat goes through when images are allowed too: ${name}`, async (t) => {
    for (const protocols of imagesAndChat) {
      const free: MixedProvider = { protocols, price: 0, outputs: textAndImages, ...prices.free }
      const paid: MixedProvider = { protocols, price: 9, outputs: textAndImages, ...prices.paid }
      for (const providers of [{ free, paid }, { paid, free }]) {
        for (const policy of [{}, { maxInputUsdPerMillion: 12, maxImageUsdPerImage: 0.1 }]) {
          const seller = makeMixedSeller(providers)
          const h = await startHarness(t, [seller])
          h.node.router = { allowsPeerForPolicy: allows, onResult: () => {} }
          const label = `${protocols[0]} first, ${Object.keys(providers)[0]} first, ${JSON.stringify(policy)}`
          assert.deepEqual(await quoted(h, policy), [[true, through === 'paid' ? 9 : 0]], label)
          for (const model of ['some-model', `${seller.peerId}@some-model`]) assert.equal((await chat(h, withPolicy(policy), model)).status, 200, label)
          assert.deepEqual(h.dispatched.map((sent) => sent.headers['x-antseed-provider']), [through, through], label)
        }
      }
    }
  })
}

test('the preview falls back to images when no chat route is allowed', async (t) => {
  for (const protocols of imagesAndChat) {
    for (const [allowsChat, policy, usable] of [[false, {}, true], [true, { maxInputUsdPerMillion: 5 }, false]] as Array<[boolean, RoutingPolicy, boolean]>) {
      const h = await startHarness(t, [makeMixedSeller({ paid: { protocols, price: 9, outputs: textAndImages } })])
      h.node.router = { allowsPeerForPolicy: (req: SerializedHttpRequest) => allowsChat || req.path === '/v1/images/generations', onResult: () => {} }
      assert.deepEqual((await quoted(h, policy)).map(([eligible]) => eligible), [usable], `${protocols[0]} first`)
    }
  }
})

const listedPeers = (models: ListedModel[]) => models.map((model) => [model.type, model.peers.map((peer) => [peer.provider, peer.inputUsdPerMillion])])
test('the list shows the cheapest chat provider of a model that answers in text and images', async (t) => {
  const a: MixedProvider = { protocols: [CHAT], price: 9, outputs: textAndImages }
  const b: MixedProvider = { ...a, price: 0 }
  for (const providers of [{ a, b }, { b, a }]) {
    const h = await startHarness(t, [makeMixedSeller(providers)])
    h.node.router = onlyChat
    assert.deepEqual(listedPeers(await listModels(h)), [['image', [['b', 0]]]], `${Object.keys(providers)[0]} first`)
    assert.deepEqual(await quoted(h), [[true, 0]])
    assert.equal((await chat(h, {}, 'some-model')).status, 200)
    assert.equal(h.dispatched[0]!.headers['x-antseed-provider'], 'b')
  }
})

// Each API sends the model to another provider: an image to the one with the lower price per image, chat to the one with the lower token price.
for (const [other, outputs] of [['openai-images'], ['openai-images', ['text', 'image']], ['openai-audio-speech']] as Array<[ServiceApiProtocol, MixedProvider['outputs']?]>) {
  test(`the list shows the provider chat goes through when ${other}${outputs ? ` of a model that answers in ${outputs.join(' and ')}` : ''} is allowed too`, async (t) => {
    for (const protocols of [[other, CHAT], [CHAT, other]] as ServiceApiProtocol[][]) {
      for (const [mixedPrice, plainPrice] of [[9, 1], [1, 9]] as const) {
        const mixed: MixedProvider = { protocols, price: mixedPrice, perImage: 0.04, ...(outputs ? { outputs } : {}) }
        const plain: MixedProvider = { protocols: [CHAT], price: plainPrice }
        for (const providers of [{ mixed, plain }, { plain, mixed }]) {
          for (const policy of [undefined, { maxInputUsdPerMillion: 12, maxImageUsdPerImage: 0.1 }] as Array<RoutingPolicy | undefined>) {
            const seller = makeMixedSeller(providers)
            const h = await startHarness(t, [seller])
            h.node.router = { allowsPeerForPolicy: () => true, onResult: () => {} }
            const label = `${protocols[0]} first, ${Object.keys(providers)[0]} first, $${mixedPrice} and $${plainPrice}, ${JSON.stringify(policy)}`
            const through = mixedPrice < plainPrice ? 'mixed' : 'plain'
            const expected = [['text', [[through, 1]]]]
            for (const query of ['', '?type=text']) assert.deepEqual(listedPeers(await listModels(h, policy, query)), expected, `${label} ${query}`)
            assert.deepEqual(await quoted(h, policy), [[true, 1]], label)
            for (const model of ['some-model', `${seller.peerId}@some-model`]) assert.equal((await chat(h, policy ? withPolicy(policy) : {}, model)).status, 200, label)
            assert.deepEqual(h.dispatched.map((sent) => sent.headers['x-antseed-provider']), [through, through], label)
          }
        }
      }
    }
    // A provider whose chat is refused stays out of it, however cheap.
    const h = await startHarness(t, [makeMixedSeller({ mixed: { protocols: [other, CHAT], price: 1, ...(outputs ? { outputs } : {}) }, plain: { protocols: [CHAT], price: 9 } })])
    h.node.router = {
      allowsPeerForPolicy: (req: SerializedHttpRequest) => ['/v1/images/generations', '/v1/audio/speech'].includes(req.path)
        || (req.path === '/v1/chat/completions' && req.headers['x-antseed-provider'] === 'plain'),
      onResult: () => {},
    }
    assert.deepEqual(listedPeers(await listModels(h)), [['text', [['plain', 9]]]])
    assert.equal((await chat(h, {}, 'some-model')).status, 200)
    assert.equal(h.dispatched[0]!.headers['x-antseed-provider'], 'plain')
  })
}

test('a listed model keeps the names of its seller\'s dearer chat offers', async (t) => {
  const names = ['some-model-20260101', 'some-model']
  const each = <T>(value: (name: string) => T) => Object.fromEntries(names.map((name) => [name, value(name)])) as Record<string, T>
  const h = await startHarness(t, [{
    ...makePeer('a', { input: 1, output: 1, trust: 80 }),
    providerPricing: { openai: { defaults: tokenPrice(1, 1), services: each((name) => (name === names[0] ? tokenPrice(9, 9) : tokenPrice(1, 1))) } },
    providerServiceApiProtocols: { openai: { services: each(() => [CHAT]) } },
  }])
  const [model] = await listModels(h) as Array<ListedModel & { aliases: string[] }>
  assert.equal(model!.peers[0]!.inputUsdPerMillion, 1)
  for (const name of names) assert.ok(model!.aliases.includes(name), name)
})

test('the list shows the cheapest of two names of a model that answers in text and images', async (t) => {
  for (const names of [['some-model', 'Some-Model'], ['Some-Model', 'some-model']]) {
    const each = <T>(value: (name: string) => T) => Object.fromEntries(names.map((name) => [name, value(name)])) as Record<string, T>
    const h = await startHarness(t, [{
      ...makePeer('a', { input: 1, output: 1, trust: 80 }),
      providerPricing: { openai: { defaults: tokenPrice(1, 1), services: each((name) => (name === 'Some-Model' ? tokenPrice(1, 1) : tokenPrice(9, 9))) } },
      providerServiceApiProtocols: { openai: { services: each(() => [CHAT]) } },
      providerServiceCapabilities: { openai: { services: each(() => ({ outputs: textAndImages })) } },
    }])
    h.node.router = onlyChat
    assert.deepEqual(listedPeers(await listModels(h)), [['image', [['openai', 1]]]], `${names[0]} first`)
    assert.equal((await chat(h, {}, 'some-model')).status, 200)
    assert.equal(JSON.parse(Buffer.from(h.dispatched[0]!.body!).toString('utf8')).model, 'Some-Model')
  }
})

test('a model that is free over chat and billed per image is a text model where only chat can be used, under free-only limits too', async (t) => {
  for (const protocols of imagesAndChat) {
    const h = await startHarness(t, [makeMixedSeller({ openai: { protocols, price: 0, outputs: textAndImages } })])
    h.node.router = onlyChat
    for (const policy of [{}, FREE_ONLY_PRICE_CAPS]) assert.deepEqual(listedPeers(await listModels(h, policy)), [['text', [['openai', 0]]]], `${protocols[0]} first, ${JSON.stringify(policy)}`)
  }
})

test('a list of routers without a policy offers a router only the models chat is allowed for', async (t) => {
  for (const path of ['/v1/images/generations', '/v1/chat/completions']) {
    const seller = makeMixedSeller({ openai: { protocols: ['openai-images', CHAT], price: 1, outputs: ['text', 'image'] } })
    const contexts: any[] = []
    const router = makeRoutingPeer('d')
    const h = await startHarness(t, [seller, router], { modelRoutingClient: routerClient(seller, contexts, 'some-model') as any })
    h.node.router = { allowsPeerForPolicy: (req: SerializedHttpRequest, peer: PeerInfo) => peer.peerId === router.peerId || req.path === path, onResult: () => {} }
    const usable = path === '/v1/chat/completions'
    const offered = async (policy?: RoutingPolicy, query = '?type=router') =>
      (await listModels(h, policy, query) as unknown as Array<{ peers: Array<{ models: string[] }> }>).map((entry) => entry.peers[0]!.models)
    for (const policy of [undefined, {}]) assert.deepEqual(await offered(policy), [usable ? ['some-model'] : []], path)
    // Browsing the whole network shows what is there, usable or not.
    assert.deepEqual(await offered(undefined, '?type=router&scope=network'), [['some-model']], path)
    assert.equal((await chat(h, {}, `${router.peerId}@alpha-route`)).status, usable ? 200 : 422, path)
    assert.equal(contexts.length, usable ? 1 : 0, path)
  }
})

test('a paid router is offered a model for chat whichever API it is announced as first', async (t) => {
  for (const [other, outputs] of [['openai-audio-speech'], ['openai-images'], ['openai-images', ['text', 'image']]] as Array<[ServiceApiProtocol, MixedProvider['outputs']?]>) {
    for (const protocols of [[other, CHAT], [CHAT, other]] as ServiceApiProtocol[][]) {
      for (const [caps, usable] of [
        [{ maxInputUsdPerMillion: 12 }, true], [{ maxInputUsdPerMillion: 5 }, false],
        [{ maxCachedInputUsdPerMillion: 12 }, true], [{ maxCachedInputUsdPerMillion: 5 }, false],
      ] as Array<[RoutingPolicy, boolean]>) {
        const seller = makeMixedSeller({ openai: { protocols, price: 9, ...(outputs ? { outputs } : {}) } })
        const contexts: any[] = []
        const router = makeRoutingPeer('d')
        const h = await startHarness(t, [seller, router], { modelRoutingClient: routerClient(seller, contexts, 'some-model') as any })
        h.node.router = { allowsPeerForPolicy: (req: SerializedHttpRequest, peer: PeerInfo) => peer.peerId === router.peerId || onlyChat.allowsPeerForPolicy(req), onResult: () => {} }
        const policy = { allowedModels: ['some-model', 'alpha-route'], ...caps }
        const label = `${protocols[0]} first, ${outputs}, ${JSON.stringify(caps)}`
        const [entry] = await listModels(h, policy, '?type=router') as unknown as Array<{ peers: Array<{ models: string[] }> }>
        assert.deepEqual(entry!.peers[0]!.models, usable ? ['some-model'] : [], label)
        const sent = await chat(h, withPolicy(policy), `${router.peerId}@alpha-route`)
        assert.equal(sent.status, usable ? 200 : 422, `${label}: ${await sent.text()}`)
        assert.deepEqual(contexts.map((context) => context.candidates.map((candidate: any) => [candidate.serviceId, candidate.inputUsdPerMillion])), usable ? [[['some-model', 9]]] : [], label)
        assert.deepEqual(h.dispatched.map((entry) => entry.peerId), usable ? [router.peerId, seller.peerId] : [], label)
      }
    }
  }
})

test('an image model is judged by the token prices of the exact name a request is sent under', async (t) => {
  const policy = { maxImageUsdPerImage: 1, maxInputUsdPerMillion: 5, maxOutputUsdPerMillion: 5 }
  const names = ['Img-Model', 'img-model']
  for (const within of names) {
    for (const order of [names, [...names].reverse()]) {
      const each = <T>(value: (name: string) => T) => Object.fromEntries(order.map((name) => [name, value(name)])) as Record<string, T>
      const seller: PeerInfo = {
        ...makeImagePeer('a', 0.04, 1),
        providerPricing: { openai: { defaults: tokenPrice(1, 1), services: each((name) => (name === within ? tokenPrice(1, 2) : tokenPrice(900, 900))) } },
        providerServiceApiProtocols: { openai: { services: each(() => ['openai-images' as const]) } },
        providerServiceUnitBillingModels: { openai: { services: each(() => images(0.04).services['img-model']!) } },
      }
      const label = `${within} within the caps, ${order[0]} first`
      const h = await startHarness(t, [seller])
      const list = await (await fetch(`${h.url}/v1/models`, { headers: withPolicy(policy) })).json() as { data: Array<{ peers: Array<{ serviceId: string }> }> }
      assert.deepEqual(list.data.map((entry) => entry.peers.map((peer) => peer.serviceId)), [[within]], label)
      assert.deepEqual(await previewed(h, 'img-model', policy), [true], label)
      const sent = await draw(h, withPolicy(policy))
      assert.equal(sent.status, 200, `${label}: ${await sent.text()}`)
      assert.equal(JSON.parse(Buffer.from(h.dispatched[0]!.body!).toString('utf8')).model, within, label)
    }
  }
})

test('a model served over images and chat is judged by the prices of the API the router allows', async (t) => {
  const protocols: ServiceApiProtocol[] = ['openai-images', 'openai-chat-completions']
  const seller: PeerInfo = { ...makeImagePeer('a', 0.04, 1), providerServiceApiProtocols: { openai: { services: { 'img-model': protocols } } } }
  // Its images are priced, its tokens are not.
  const { providerPricing: _, ...unquoted } = seller
  const twoProviders: PeerInfo = {
    ...seller,
    providers: ['unquoted', 'openai'],
    providerPricing: { openai: { defaults: tokenPrice(1, 1) } },
    providerServiceApiProtocols: { unquoted: { services: { 'img-model': protocols } }, openai: { services: { 'img-model': ['openai-chat-completions'] } } },
    providerServiceUnitBillingModels: { unquoted: images(0.04) },
  }
  for (const [name, peer, policy, allowed, usable] of [
    ['no token price under an input cap', unquoted, { maxInputUsdPerMillion: 5 }, '/v1/chat/completions', false],
    ['another provider with a token price', twoProviders, { maxInputUsdPerMillion: 5 }, '/v1/chat/completions', true],
    ['an image price over the cap', seller, { maxImageUsdPerImage: 0.01 }, '/v1/chat/completions', true],
    ['images with no token price under an input cap', unquoted, { maxInputUsdPerMillion: 5 }, '/v1/images/generations', true],
    ['images over the cap', seller, { maxImageUsdPerImage: 0.01 }, '/v1/images/generations', false],
  ] as Array<[string, PeerInfo, RoutingPolicy, string, boolean]>) {
    const h = await startHarness(t, [peer])
    h.node.router = { allowsPeerForPolicy: (req: SerializedHttpRequest) => req.path === allowed, onResult: () => {} }
    const res = await fetch(`${h.url}/v1/models`, { headers: withPolicy(policy) })
    assert.equal((await res.json() as { data: unknown[] }).data.length === 1, usable, name)
    assert.deepEqual(await previewed(h, 'img-model', policy), [usable], name)
    const sent = allowed === '/v1/chat/completions' ? await chat(h, withPolicy(policy), 'img-model') : await draw(h, withPolicy(policy))
    assert.equal(sent.status === 200, usable, `${name}: ${await sent.text()}`)
    assert.equal(h.dispatched.length, usable ? 1 : 0, name)
  }
})

test('a model served over images and chat stays usable over chat when only its images are over the price cap', async (t) => {
  const chatModel = (protocols: ServiceApiProtocol[], perToken: number): PeerInfo => ({
    ...makeImagePeer('a', 0.04, perToken), providerServiceApiProtocols: { openai: { services: { 'img-model': protocols } } },
  })
  const policy = { maxImageUsdPerImage: 0.01, maxInputUsdPerMillion: 5, maxOutputUsdPerMillion: 5 }
  for (const protocols of [['openai-images', 'openai-chat-completions'], ['openai-chat-completions', 'openai-images']] as ServiceApiProtocol[][]) {
    for (const hooks of [{ allowsPeerForPolicy: () => true }, { allowsPeerForPricing: () => true }, {}]) {
      for (const [perToken, usable] of [[1, true], [9, false]] as const) {
        const h = await startHarness(t, [chatModel(protocols, perToken)])
        h.node.router = { ...hooks, onResult: () => {} }
        const label = `${protocols[0]}, $${perToken}, ${Object.keys(hooks)}`
        const list = await (await fetch(`${h.url}/v1/models`, { headers: withPolicy(policy) })).json() as { data: unknown[] }
        assert.equal(list.data.length === 1, usable, label)
        const preview = await fetch(`${h.url}/_antseed/route-preview?model=img-model`, { headers: withPolicy(policy) })
        const { candidates } = await preview.json() as { candidates: Array<{ eligible: boolean; reasons: string[] }> }
        assert.deepEqual(candidates.map((entry) => entry.eligible), [usable], label)
        assert.equal(candidates[0]!.reasons.includes('image price $0.04 over cap $0.01'), !usable, label)
        assert.equal((await draw(h, withPolicy(policy))).status === 200, false, label)
        assert.equal((await chat(h, withPolicy(policy), 'img-model')).status === 200, usable, label)
        assert.equal(h.dispatched.length, usable ? 1 : 0, label)
      }
    }
  }
})

const MiB = 1024 * 1024
const makeVideoSeller = (index: number, service: string, durationsSeconds: number[], protocols: ServiceApiProtocol[] = ['fal-video']) => ({
  ...makePeer('a', { input: 1, output: 1, trust: 80 }),
  peerId: index.toString(16).padStart(40, '0') as PeerInfo['peerId'],
  providerServiceApiProtocols: { openai: { services: { [service]: protocols } } },
  providerServiceCapabilities: { openai: { services: { [service]: {
    video: { inputs: ['audio', 'reference_image'], requiredInputs: ['audio', 'reference_image'], durationsSeconds },
    supportedParameters: ['prompt', 'duration', 'audio_url', 'reference_image_urls', 'reference_image_url', 'ref_image_urls', 'image_urls', 'image_url', 'elements'],
  } } } },
}) as PeerInfo
/** As many lengths as a seller can announce, all long. */
const long = Array.from({ length: 64 }, (_, index) => 3600 - index)
const refused = (count: number, service: string) => Array.from({ length: count }, (_, index) => makeVideoSeller(index + 1, service, long))
const usual = makeVideoSeller(99, 'clip', [5, 10])

/** The buyer's router allows chat, unless told not to, and of videos only the usual seller's of 10 seconds. Counts what it is sent. */
async function startVideoHarness(t: TestContext, peers: PeerInfo[], allowsChat = true, extra: Partial<BuyerProxyConfig> = {}) {
  const h = await startHarness(t, peers, extra)
  const asked = { bytes: 0, requests: [] as string[], paths: new Set<string>(), explained: [] as string[] }
  h.node.router = {
    allowsPeerForPolicy: (req: SerializedHttpRequest, peer: PeerInfo) => {
      if (!req.path.endsWith('/video/queue')) return allowsChat
      const { duration, audio_url, ...fields } = JSON.parse(Buffer.from(req.body).toString('utf8'))
      const seconds = typeof duration === 'string' ? Number.parseInt(duration, 10) : duration
      // Small, and still as long as the duration beside it.
      if (audio_url !== 'a') assert.equal(audioSourceLengthProblem(audio_url, duration), null)
      asked.bytes += req.body.length
      asked.paths.add(req.path)
      asked.requests.push(`${peer.peerId} ${req.path} ${duration} ${Object.keys(fields)}`)
      return seconds === 10 && peer.peerId === usual.peerId
    },
    explainPolicyRejection: (req: SerializedHttpRequest) => {
      asked.bytes += req.body.length
      asked.explained.push(Buffer.from(req.body).toString('utf8'))
      return 'refused by the test'
    },
    onResult: () => {},
  }
  const list = async () => (await (await fetch(`${h.url}/v1/models`)).json() as { data: Array<{ id: string }> }).data.map((entry) => entry.id).sort()
  const within = async <T>(limit: number, run: () => Promise<T>): Promise<T> => {
    Object.assign(asked, { bytes: 0, requests: [], paths: new Set(), explained: [] })
    const started = performance.now()
    const result = await run()
    assert.ok(asked.bytes <= limit, `${asked.bytes} bytes of samples`)
    assert.equal(new Set(asked.requests).size, asked.requests.length, 'no sample is asked about twice')
    assert.ok(performance.now() - started < 5_000)
    return result
  }
  return { h, asked, list, within }
}

test('the sample videos made for one list or preview stay small, however many lengths and fields refused sellers announce', async (t) => {
  // Refused as far as there was room to ask, so it may still be allowed: listed, and not eligible in the preview.
  const one = await startVideoHarness(t, refused(1, 'clip'))
  assert.deepEqual(await one.within(2 * MiB, one.list), ['clip'])
  assert.deepEqual(await one.within(2 * MiB, () => previewed(one.h, 'clip')), [false])
  // Refused for every sample: left out.
  const all = await startVideoHarness(t, [makeVideoSeller(1, 'clip', [5, 10])])
  assert.deepEqual(await all.within(2 * MiB, all.list), [])
  // Both video APIs share what one offer gets, and both are asked about.
  const twoApis = await startVideoHarness(t, [makeVideoSeller(1, 'clip', long, ['fal-video', 'venice-video'])])
  for (const run of [twoApis.list, () => previewed(twoApis.h, 'clip')]) {
    await twoApis.within<unknown>(2 * MiB, run)
    assert.equal(twoApis.asked.paths.size, 2)
  }
  // The sellers after refused ones are still asked about each of their lengths.
  for (const count of [2, 8]) {
    const { h, list, within } = await startVideoHarness(t, [...refused(count, 'clip'), usual, cheap])
    assert.deepEqual(await within(8 * MiB, list), ['clip', 'gpt-5'])
    assert.deepEqual((await within(8 * MiB, () => previewed(h, 'clip'))).filter(Boolean), [true])
    const res = await fetch(`${h.url}/fal/v1/video/queue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'clip', prompt: 'An ant', duration: 10, audio_url: 'a', reference_image_urls: ['b'] }),
    })
    assert.equal(res.status, 200, await res.text())
    assert.deepEqual(h.dispatched.map((sent) => sent.peerId), [usual.peerId])
  }
  // What there was no room to ask about was not refused, so it stays listed.
  const many = await startVideoHarness(t, [...refused(300, 'clip'), cheap])
  assert.deepEqual(await many.within(8 * MiB, many.list), ['clip', 'gpt-5'])
  assert.equal((await many.within(8 * MiB, () => previewed(many.h, 'clip'))).includes(true), false)
})

test('a video model is listed, and not called refused, when the room for its samples runs out before the one the router allows', async (t) => {
  for (const protocol of ['fal-video', 'venice-video'] as const) {
    // The last length the seller lists is allowed, after more samples of the others than one offer gets.
    const last = long.at(-1)!
    const h = await startHarness(t, [makeVideoSeller(1, 'clip', long, [protocol])])
    const lengths = new Set<number>()
    h.node.router = {
      allowsPeerForPolicy: (req: SerializedHttpRequest) => {
        const seconds = Number.parseInt(JSON.parse(Buffer.from(req.body).toString('utf8')).duration, 10)
        lengths.add(seconds)
        return seconds === last
      },
      onResult: () => {},
    }
    assert.deepEqual((await listModels(h)).map((model) => model.id), ['clip'], protocol)
    assert.ok(lengths.size > 1 && !lengths.has(last), protocol)
    assert.equal((await fetch(`${h.url}/v1/models/clip`)).status, 200, protocol)
    const preview = await (await fetch(`${h.url}/_antseed/route-preview?model=clip`, { headers: withPolicy({}) })).json() as { candidates: Array<{ eligible: boolean; reasons: string[] }> }
    assert.deepEqual(preview.candidates.map(({ eligible, reasons }) => [eligible, reasons]), [[false, ['not checked against the buyer\'s limits: too many sample videos for one preview']]], protocol)
    // The request itself is still judged.
    for (const [seconds, allowed] of [[last, true], [long[0]!, false]] as const) {
      const res = await fetch(`${h.url}${protocol === 'fal-video' ? '/fal/v1/video/queue' : '/api/v1/video/queue'}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'clip', prompt: 'An ant', duration: protocol === 'venice-video' ? `${seconds}s` : seconds, audio_url: 'a', reference_image_urls: ['b'] }),
      })
      assert.equal(res.status === 200, allowed, `${protocol} ${seconds}: ${await res.text()}`)
      assert.equal(h.dispatched.length, 1, protocol)
    }
  }
})

test('one list of routers asks about each sample video once, within the limits of one list', async (t) => {
  for (const [count, limit] of [[1, 2 * MiB], [4, 8 * MiB], [24, 8 * MiB]] as const) {
    const sellers = Array.from({ length: count }, (_, index) => makeVideoSeller(index + 1, 'clip', long, ['openai-chat-completions', 'fal-video']))
    for (const allowsChat of [false, true]) {
      const { h, asked, within } = await startVideoHarness(t, [...sellers, makeRoutingPeer('d')], allowsChat, { modelRoutingClient: routerClient(sellers[0]!, [], 'clip') as any })
      const list = async () => (await (await fetch(`${h.url}/v1/models?type=router`, { headers: withPolicy({ allowedModels: ['clip', 'alpha-route'] }) })).json() as any).data as any[]
      const routers = await within(limit, list)
      assert.deepEqual(routers.map((entry) => [entry.id, entry.peers[0].models]), [['alpha-route', allowsChat ? ['clip'] : []]])
      assert.equal(asked.requests.length > 0, !allowsChat)
      assert.equal(h.dispatched.length, 0)
    }
  }
})

test('a preview has the router explain only refused sample videos it has room to send again', async (t) => {
  const preview = async (h: Harness) => (await (await fetch(`${h.url}/_antseed/route-preview?model=clip`, { headers: withPolicy({}) })).json() as { candidates: Array<{ eligible: boolean; reasons: string[] }> })
    .candidates.flatMap((candidate) => candidate.reasons)
  const generic = 'buyer config: outside pricing/reputation limits'
  const explained = 'buyer config: refused by the test'
  const notChecked = 'not checked against the buyer\'s limits: too many sample videos for one preview'

  // One length each, in six fields, and no room for all of them.
  const many = await startVideoHarness(t, Array.from({ length: 200 }, (_, index) => makeVideoSeller(index + 1, 'clip', long.slice(0, 1))))
  const reasons = await many.within(8 * MiB, () => preview(many.h))
  const count = (wanted: string) => reasons.filter((reason) => reason === wanted).length
  for (const reason of [explained, notChecked]) assert.ok(count(reason) > 0, `${reason}: ${reasons.length}`)
  assert.equal(count(generic) + count(explained) + count(notChecked), 200)
  assert.equal(many.asked.explained.length, count(explained))
  // Only what the router refused is explained, never a stand-in without the media the model requires.
  assert.ok(many.asked.explained.every((sent) => 'audio_url' in JSON.parse(sent)))
  // Only a seller asked about in all six fields was refused.
  const askedOf = new Map<string, number>()
  for (const sent of many.asked.requests) askedOf.set(sent.split(' ')[0]!, (askedOf.get(sent.split(' ')[0]!) ?? 0) + 1)
  assert.equal([...askedOf.values()].filter((samples) => samples === 6).length, count(explained) + count(generic))

  // One offer with more samples than an offer gets room for, one whose samples just fit, and one with a few.
  const over = await startVideoHarness(t, refused(1, 'clip'))
  assert.deepEqual(await over.within(2 * MiB, () => preview(over.h)), [notChecked])
  const full = await startVideoHarness(t, [makeVideoSeller(1, 'clip', [...long.slice(0, 35), 1000])])
  assert.deepEqual(await full.within(2 * MiB, () => preview(full.h)), [generic])
  for (const { asked } of [over, full]) assert.equal(asked.explained.length, 0)
  const small = await startVideoHarness(t, [makeVideoSeller(1, 'clip', [5, 10])])
  assert.deepEqual(await small.within(2 * MiB, () => preview(small.h)), [explained])
  assert.equal(small.asked.explained.length, 1)
})

test('a list holds every model of a large video catalog whose first sample is allowed, and finds the last one', async (t) => {
  const ids = Array.from({ length: 450 }, (_, index) => `clip${1000 + index}`)
  const each = <T>(value: T) => ({ openai: { services: Object.fromEntries(ids.map((id) => [id, value])) } })
  const seller = {
    ...makePeer('a', { input: 1, output: 1, trust: 80 }),
    providerServiceApiProtocols: each(['fal-video']),
    providerServiceCapabilities: each({ video: { inputs: ['audio'], requiredInputs: ['audio'], durationsSeconds: [3600] } }),
  } as PeerInfo
  let bytes = 0
  const allow = (req: SerializedHttpRequest) => {
    bytes += req.body.length
    return true
  }
  for (const hooks of [{ allowsPeerForPolicy: allow }, {}]) {
    const h = await startHarness(t, [seller])
    h.node.router = { ...hooks, onResult: () => {} }
    bytes = 0
    const list = await (await fetch(`${h.url}/v1/models`)).json() as { data: Array<{ id: string }> }
    assert.deepEqual(list.data.map((entry) => entry.id).sort(), ids)
    assert.ok(bytes <= 8 * MiB, `${bytes} bytes of samples`)
    assert.equal((await fetch(`${h.url}/v1/models/${ids.at(-1)}`)).status, 200)
    assert.deepEqual(await previewed(h, ids.at(-1)!), [true])
  }
})

test('a list keeps video models it has no room to ask about, and needs no room without a check to ask', async (t) => {
  const ids = Array.from({ length: 1500 }, (_, index) => `clip${1000 + index}`)
  const each = <T>(value: T) => ({ openai: { services: Object.fromEntries(ids.map((id) => [id, value])) } })
  for (const protocols of [['fal-video'], ['openai-chat-completions', 'fal-video']] as ServiceApiProtocol[][]) {
    const seller = {
      ...makePeer('a', { input: 1, output: 1, trust: 80 }),
      providerServiceApiProtocols: each(protocols),
      providerServiceCapabilities: each({ video: { inputs: ['audio'], requiredInputs: ['audio'], durationsSeconds: [3600] } }),
    } as PeerInfo
    const asked = { bytes: 0, models: new Set<string>() }
    const first = ids[0]!
    const hook = (req: SerializedHttpRequest) => {
      if (!req.path.endsWith('/video/queue')) return false
      const body = JSON.parse(Buffer.from(req.body).toString('utf8'))
      assert.equal(audioSourceLengthProblem(body.audio_url, body.duration), null)
      asked.bytes += req.body.length
      asked.models.add(body.model)
      return body.model !== first
    }
    for (const hooks of [{}, { allowsPeerForPolicy: hook }, { allowsPeerForPricing: hook }]) {
      const h = await startHarness(t, [seller])
      h.node.router = { ...hooks, onResult: () => {} }
      Object.assign(asked, { bytes: 0, models: new Set() })
      const hooked = Object.keys(hooks).length > 0
      const label = `${protocols[0]}, ${Object.keys(hooks)}`
      const { data } = await (await fetch(`${h.url}/v1/models`)).json() as { data: Array<{ id: string; type: string }> }
      // Only the one the router refused is left out.
      assert.deepEqual(data.map((entry) => entry.id).sort(), hooked ? ids.slice(1) : ids, label)
      assert.deepEqual([...new Set(data.map((entry) => entry.type))], [hooked || protocols.length === 1 ? 'video' : 'text'], label)
      assert.ok(asked.bytes <= 8 * MiB, `${asked.bytes} bytes of samples`)
      assert.equal(asked.models.size > 0 && asked.models.size < ids.length, hooked, label)
      // Its own preview has room to ask.
      assert.deepEqual(await previewed(h, ids.at(-1)!), [true], label)
      assert.deepEqual(await previewed(h, first), [!hooked], label)
    }
  }
})

test('a video offer the list has no room to ask about does not hide the seller\'s provider confirmed for chat', async (t) => {
  const video = makeVideoSeller(200, 'clip', long)
  for (const protocols of [['openai-audio-speech', 'openai-chat-completions'], ['openai-chat-completions']] as ServiceApiProtocol[][]) {
    const seller: PeerInfo = {
      ...video,
      providers: ['openai', 'other'],
      providerPricing: { ...video.providerPricing, other: { defaults: tokenPrice(2, 3) } },
      providerServiceApiProtocols: { ...video.providerServiceApiProtocols, other: { services: { clip: protocols } } },
    }
    const { h, asked } = await startVideoHarness(t, [...refused(50, 'elsewhere'), seller])
    const router = h.node.router as { allowsPeerForPolicy: (req: SerializedHttpRequest, peer: PeerInfo) => boolean }
    const { allowsPeerForPolicy } = router
    router.allowsPeerForPolicy = (req, peer) => req.path !== '/v1/audio/speech' && allowsPeerForPolicy(req, peer)
    const shown = (model: ListedModel | undefined) => [model?.type, model?.peers.map((peer) => [peer.provider, peer.inputUsdPerMillion])]
    const wanted = ['text', [['other', 2]]]
    const models = await listModels(h)
    assert.equal(asked.requests.some((sent) => sent.startsWith(seller.peerId)), false, 'no room was left for this seller')
    assert.deepEqual(shown(models.find((model) => model.id === 'clip')), wanted)
    assert.deepEqual(shown(await (await fetch(`${h.url}/v1/models/clip`)).json() as ListedModel), wanted)
    assert.equal((await chat(h, {}, 'clip')).status, 200)
    assert.equal(h.dispatched[0]!.headers['x-antseed-provider'], 'other')
  }
})

test('one model is looked up by its own offers, whatever videos other sellers announce before it', async (t) => {
  const seller = makeVideoSeller(50, 'Clip', long)
  const { h, asked } = await startVideoHarness(t, [...refused(8, 'other'), seller])
  const router = h.node.router as { allowsPeerForPolicy: (req: SerializedHttpRequest, peer: PeerInfo) => boolean }
  const { allowsPeerForPolicy: count } = router
  // Only a sample that needs all of what one offer can get.
  router.allowsPeerForPolicy = (req, peer) => {
    count(req, peer)
    const body = JSON.parse(Buffer.from(req.body).toString('utf8'))
    return peer.peerId === seller.peerId && body.duration === 3565 && 'reference_image_url' in body
  }
  for (const id of ['Clip', 'clip', '%20clip%20']) {
    asked.requests.length = 0
    const res = await fetch(`${h.url}/v1/models/${id}`)
    assert.equal(res.status, 200, `${id}: ${await res.clone().text()}`)
    assert.equal((await res.json() as { id: string }).id, 'Clip')
    assert.ok(asked.requests.every((sent) => sent.startsWith(seller.peerId)))
  }
  for (const [id, shown] of [['missing', 'missing'], ['%E0%A4%A', '%E0%A4%A'], ['%20', '']]) {
    const res = await fetch(`${h.url}/v1/models/${id}`)
    assert.equal(res.status, 404, id)
    assert.equal((await res.json() as { error: { message: string } }).error.message, `Model "${shown}" was not found on the network.`)
  }
})

test('a video offer is listed and previewed when the router allows only one of the last samples its limit has room for', async (t) => {
  const { h, asked, list, within } = await startVideoHarness(t, refused(1, 'clip'))
  const router = h.node.router as { allowsPeerForPolicy: (req: SerializedHttpRequest, peer: PeerInfo) => boolean }
  const { allowsPeerForPolicy: count } = router
  // The 212th sample: the second of six fields, for the 36th length.
  router.allowsPeerForPolicy = (req, peer) => {
    count(req, peer)
    const body = JSON.parse(Buffer.from(req.body).toString('utf8'))
    return body.duration === 3565 && 'reference_image_url' in body
  }
  assert.deepEqual(await within(2 * MiB, list), ['clip'])
  assert.equal(asked.requests.length, 212)
  assert.deepEqual(await within(2 * MiB, () => previewed(h, 'clip')), [true])
  assert.equal(asked.explained.length, 0)
})

test('a router that judges requests by path is asked about each kind of model at its own path, and about chat models at the chat one too', async (t) => {
  for (const [protocol, path] of [
    ['openai-images', '/v1/images/generations'],
    ['openai-audio-speech', '/v1/audio/speech'],
    ['typesafe-systemone', '/v1/systemone'],
    ['fal-video', '/fal/v1/video/queue'],
    ['venice-video', '/api/v1/video/queue'],
    // Reached through the chat API too, by translation.
    ['anthropic-messages', '/v1/chat/completions'],
    ['openai-responses', '/v1/chat/completions'],
  ] as const) {
    const seller: PeerInfo = { ...makePeer('a', { input: 1, output: 1, trust: 80 }), providerServiceApiProtocols: { openai: { services: { 'some-model': [protocol] } } } }
    for (const hook of ['allowsPeerForPolicy', 'allowsPeerForPricing']) {
      const h = await startHarness(t, [seller])
      const { node } = h
      node.sendRequestStream = (peer: PeerInfo, request: SerializedHttpRequest) => node.sendRequest(peer, request)
      const stream = path === '/v1/chat/completions' ? true : undefined
      const ownKind = (req: SerializedHttpRequest) => req.path === path && JSON.parse(Buffer.from(req.body).toString('utf8')).stream === stream
      node.router = { [hook]: ownKind, onResult: () => {} }
      const listed = (await (await fetch(`${h.url}/v1/models`)).json()) as { data: Array<{ id: string }> }
      assert.deepEqual(listed.data.map((entry) => entry.id), ['some-model'], protocol)
      assert.deepEqual(await previewed(h, 'some-model'), [true], protocol)
      for (const pin of [{}, { 'x-antseed-pin-peer': seller.peerId }] as Array<Record<string, string>>) {
        const res = await fetch(`${h.url}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...pin },
          body: JSON.stringify({ model: 'some-model', prompt: 'An ant', input: 'An ant', messages: [], stream }),
        })
        assert.equal(res.status, 200, `${protocol}: ${await res.text()}`)
      }
    }
  }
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
