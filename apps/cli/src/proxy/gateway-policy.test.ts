import { DEFAULT_MODEL_ROUTING_PREFERENCES } from '@antseed/node/model-routing'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { describe, type TestContext } from 'node:test'
import { ANTSEED_FAULT_ATTRIBUTION_HEADER, ANTSEED_REQUIRE_TEE_HEADER, ANTSEED_TEE_LEVEL_HEADER, type PeerInfo, type SerializedHttpRequest, type UnitBillingComponentV1 } from '@antseed/node'
import { resolveAttestedDestinations, TEE_MAX_AGE_MS, type AttestedSellerConfig, type AttestedTeeFacts } from '@antseed/node/tee-status'
import { encodeFreeTierCapabilities } from '@antseed/node/free-tier-program'
import localPlugin from '@antseed/router-local'
import { BuyerProxy, sanitizePeerBuyerFaultMarker, type BuyerBalanceReader, type BuyerProxyConfig } from './buyer-proxy.js'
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

interface Harness {
  proxy: BuyerProxy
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
  return { proxy, url: `http://127.0.0.1:${port}`, dispatched, binding }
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

const NODE_CLAIMS = [
  { claim: 'antseed-verifier:seller-node-tee-genuine', ok: true },
  { claim: 'antseed-verifier:seller-bound', ok: true },
]

/** The attested config of a seller sending every service to `baseUrl`. */
function configTo(baseUrl: string): AttestedSellerConfig {
  return { platform: 'dstack', configJson: JSON.stringify({ seller: { providers: { main: { plugin: 'openai', baseUrl } } } }) }
}

/** The node's own claims, with the upstreams its measured config names. */
function claimsFor(sellerConfig: AttestedSellerConfig | undefined): Array<{ claim: string; ok: boolean; detail?: string }> {
  const origins = sellerConfig ? [...new Set(resolveAttestedDestinations(sellerConfig).map((destination) => destination.origin))].sort() : []
  return [...NODE_CLAIMS, ...(origins.length > 0 ? [{ claim: 'antseed-verifier:seller-node-upstreams', ok: true, detail: origins.join(', ') }] : [])]
}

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
      ...(pass ? { claims: claimsFor(configTo('https://api.openai.com')), sellerConfig: configTo('https://api.openai.com') } : {}),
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
  assert.deepEqual(remoteResult, { kind: 'require_tee_forbidden', header: ANTSEED_REQUIRE_TEE_HEADER })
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
  const sellerConfig = configTo('https://api.openai.com')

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
      claims: claimsFor(sellerConfig),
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
  assert.equal(error.prompt_sent, false)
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
  const refusal = ((await refused.json()) as any).error
  assert.equal(refusal.code, 'tee_policy_blocked')
  assert.match(refusal.message, /routing service.*not an approved TEE seller build/)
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

test('a TEE level outranks a required parameter when choosing a seller\'s offer', () => {
  // The offer with the parameter is listed first and cheaper, but runs below the level.
  const offers = { 'plain/gpt-5': { supportedParameters: ['seed'] }, 'tee/gpt-5': { supportedParameters: ['size'] } }
  const prices = { 'plain/gpt-5': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, 'tee/gpt-5': { inputUsdPerMillion: 5, outputUsdPerMillion: 5 } }
  const chat = ['openai-chat-completions' as const]
  const defaults = { inputUsdPerMillion: 5, outputUsdPerMillion: 5 }
  const base = makePeer('2', { input: 5, output: 5, trust: 90 })
  const oneProvider: PeerInfo = {
    ...base,
    providers: ['openai'],
    providerPricing: { openai: { defaults, services: prices } },
    providerServiceApiProtocols: { openai: { services: { 'plain/gpt-5': chat, 'tee/gpt-5': chat } } },
    providerServiceCapabilities: { openai: { services: offers } },
  }
  const twoProviders: PeerInfo = {
    ...base,
    providers: ['alpha', 'beta'],
    providerPricing: {
      alpha: { defaults, services: { 'plain/gpt-5': prices['plain/gpt-5'] } },
      beta: { defaults, services: { 'tee/gpt-5': prices['tee/gpt-5'] } },
    },
    providerServiceApiProtocols: { alpha: { services: { 'plain/gpt-5': chat } }, beta: { services: { 'tee/gpt-5': chat } } },
    providerServiceCapabilities: { alpha: { services: { 'plain/gpt-5': offers['plain/gpt-5'] } }, beta: { services: { 'tee/gpt-5': offers['tee/gpt-5'] } } },
  }
  const requiredParameters = ['seed']
  const teeEligible = (_peer: PeerInfo, offer: { serviceId: string }): boolean => offer.serviceId === 'tee/gpt-5'
  for (const peer of [oneProvider, twoProviders]) {
    for (const protocol of ['openai-chat-completions', null] as const) {
      const chosen = (options: object) => resolvePeerRoutePlan(peer, protocol, 'gpt-5', null, options)?.serviceId
      assert.equal(chosen({ requiredParameters, teeEligible }), 'tee/gpt-5', `${peer.providers.join()} ${protocol}`)
      // Without a level, or with one nothing meets, the parameter decides.
      assert.equal(chosen({ requiredParameters }), 'plain/gpt-5')
      assert.equal(chosen({ requiredParameters, teeEligible: () => false }), 'plain/gpt-5')
    }
  }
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

// ── TEE levels ────────────────────────────────────────────────────────────

const TEE_CAPS = ['verifier.antseed-verifier']
const LAB = 'https://api.openai.com'
const RELAY = 'https://api.together.xyz'
const ENCLAVE = 'https://enclave.example'
const enclaveFacts: AttestedTeeFacts = {
  schemaVersion: 1, nodeVerified: true, providerTeeVerified: true, providerFreshnessBound: true, providerMeasured: true,
  providerGpuCcStatus: 'passed', providerOrigin: ENCLAVE,
}
/** What the verifier reports for a seller in front of an attested, measured provider. */
const enclaveOutcome = {
  sellerConfig: configTo(ENCLAVE),
  teeFacts: enclaveFacts,
  claims: [
    ...NODE_CLAIMS,
    { claim: 'antseed-verifier:seller-node-upstreams', ok: true, detail: ENCLAVE },
    { claim: 'antseed-verifier:seller-provider-tee-genuine', ok: true },
    { claim: 'antseed-verifier:seller-provider-measured-image', ok: true },
    { claim: 'antseed-verifier:seller-provider-gpu-cc', ok: true },
  ],
}

/** The verifier's outcome per seller, behind the buyer's real verdict cache; returns the peers it ran for. */
function attest(h: Harness, outcomes: Record<string, Record<string, unknown>>): string[] {
  const runs: string[] = []
  ;(h.proxy as any)._runVerifier = async (peer: PeerInfo) => {
    runs.push(peer.peerId)
    return {
      ok: true, verified: true, sellerNodeVerified: true, sdk: 'antseed-verifier',
      claims: claimsFor(outcomes[peer.peerId]?.['sellerConfig'] as AttestedSellerConfig | undefined),
      channelBinding: h.binding.current ?? undefined, ...outcomes[peer.peerId],
    }
  }
  return runs
}

const labSeller = makePeer('c', { input: 5, output: 5, trust: 50, capabilities: TEE_CAPS })
const relaySeller = makePeer('d', { input: 1, output: 1, trust: 99, capabilities: TEE_CAPS })
const enclaveSeller = makePeer('e', { input: 7, output: 7, trust: 40, capabilities: TEE_CAPS })
const everySeller = {
  [labSeller.peerId]: { sellerConfig: configTo(LAB) },
  [relaySeller.peerId]: { sellerConfig: configTo(RELAY) },
  [enclaveSeller.peerId]: enclaveOutcome,
}
const teeError = async (res: Response): Promise<any> => ((await res.json()) as any).error

test('sealed sends nothing to a genuine TEE seller behind an unapproved relay, automatic or pinned', async (t) => {
  const h = await startHarness(t, [relaySeller], { verifier: { require: false } })
  attest(h, everySeller)
  for (const policy of [{ teeLevel: 'sealed' as const }, { requireTee: true }]) {
    for (const pin of [{}, { 'x-antseed-pin-peer': relaySeller.peerId }] as Array<Record<string, string>>) {
      const res = await chat(h, { ...withPolicy(policy), ...pin })
      assert.ok(res.status === 502 || res.status === 403)
      assert.equal(res.headers.get(ANTSEED_FAULT_ATTRIBUTION_HEADER), 'buyer')
      assert.equal(res.headers.get('x-should-retry'), 'false')
      const { message, ...error } = await teeError(res)
      assert.match(message, /api\.together\.xyz/)
      assert.deepEqual(error, {
        type: 'tee_policy_blocked', code: 'tee_policy_blocked', teeLevel: 'sealed',
        blockedReason: 'unapproved_upstream', availableTier: 'none', upstreams: ['api.together.xyz'],
      })
    }
  }
  assert.deepEqual(h.dispatched, [])
  // Without a level the same seller serves as before.
  assert.equal((await chat(h, { 'x-antseed-pin-peer': relaySeller.peerId })).status, 200)
})

test('sealed passes over the relay seller for a sealed or private one, on the attested connection', async (t) => {
  const h = await startHarness(t, [relaySeller, labSeller], { verifier: { require: false } })
  attest(h, everySeller)
  assert.equal((await chat(h, withPolicy({ teeLevel: 'sealed', sort: 'trust' }))).status, 200)
  assert.deepEqual(h.dispatched.map((entry) => [entry.peerId, entry.channelBinding]), [[labSeller.peerId, 'c'.repeat(64)]])

  const enclave = await startHarness(t, [enclaveSeller], { verifier: { require: false } })
  attest(enclave, everySeller)
  assert.equal((await chat(enclave, withPolicy({ teeLevel: 'sealed' }))).status, 200)
})

test('private refuses a sealed lab seller before sending, and says sealed is available', async (t) => {
  const h = await startHarness(t, [labSeller, relaySeller], { verifier: { require: false } })
  const runs = attest(h, everySeller)
  const expected = {
    type: 'tee_policy_blocked', code: 'tee_policy_blocked', teeLevel: 'private',
    blockedReason: 'private_hardware_required_sealed_available', availableTier: 'sealed', upstreams: ['api.openai.com'],
  }
  // The first request finds out by checking, the second from the verdict it left.
  for (const status of [502, 502]) {
    const res = await chat(h, withPolicy({ teeLevel: 'private' }))
    assert.equal(res.status, status)
    const { message, ...error } = await teeError(res)
    assert.match(message, /Private \(TEE\) requires end-to-end confidential inference/)
    assert.deepEqual(error, expected)
  }
  assert.equal(runs.length, 2)
  const pinned = await chat(h, { ...withPolicy({ teeLevel: 'private' }), 'x-antseed-pin-peer': labSeller.peerId })
  assert.equal(pinned.status, 403)
  const { message: _message, ...error } = await teeError(pinned)
  assert.deepEqual(error, expected)
  assert.deepEqual(h.dispatched, [])
})

test('private serves from a measured, round-bound provider and from nothing weaker', async (t) => {
  const h = await startHarness(t, [labSeller, enclaveSeller], { verifier: { require: false } })
  attest(h, everySeller)
  assert.equal((await chat(h, withPolicy({ teeLevel: 'private' }))).status, 200)
  assert.deepEqual(h.dispatched.map((entry) => [entry.peerId, entry.channelBinding]), [[enclaveSeller.peerId, 'c'.repeat(64)]])

  for (const weaker of [
    { teeFacts: { ...enclaveFacts, providerFreshnessBound: false } },
    { teeFacts: { ...enclaveFacts, providerMeasured: false } },
    { teeFacts: undefined },
    { teeFacts: { ...enclaveFacts, malformedPolicy: true } },
    { sellerConfig: { ...enclaveOutcome.sellerConfig, bodyInject: '{"store":true}' } },
    { sellerConfig: undefined },
  ]) {
    const weak = await startHarness(t, [enclaveSeller], { verifier: { require: false } })
    attest(weak, { [enclaveSeller.peerId]: { ...enclaveOutcome, ...weaker } })
    assert.equal((await teeError(await chat(weak, withPolicy({ teeLevel: 'private' })))).code, 'tee_policy_blocked')
    assert.deepEqual(weak.dispatched, [])
  }
})

test('failover never reaches a seller below the level', async (t) => {
  const h = await startHarness(t, [labSeller, relaySeller, cheap], { verifier: { require: false } })
  attest(h, everySeller)
  const tried: string[] = []
  ;(h.proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    tried.push(peer.peerId)
    return { requestId: request.requestId, statusCode: 500, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"error":{"message":"down"}}') }
  }
  assert.equal((await chat(h, withPolicy({ teeLevel: 'sealed' }))).status, 500)
  assert.deepEqual(tried, [labSeller.peerId])
})

test('a conversation that ran on a relay seller leaves it once the level is sealed', async (t) => {
  const h = await startHarness(t, [relaySeller, labSeller], { verifier: { require: false } })
  attest(h, everySeller)
  const session = { 'x-antseed-chat-session-id': 'thread-tee' }
  assert.equal((await chat(h, { ...session, ...withPolicy({ sort: 'trust' }) })).status, 200)
  assert.equal(h.dispatched[0]?.peerId, relaySeller.peerId)
  await chat(h, { ...session, ...withPolicy({ teeLevel: 'sealed' }) })
  assert.ok(h.dispatched.slice(1).every((entry) => entry.peerId === labSeller.peerId))
})

test('a level is judged for the very service the request goes to', async (t) => {
  const mixed = makePeer('c', { input: 5, output: 5, trust: 50, capabilities: TEE_CAPS })
  mixed.providerServiceApiProtocols = { openai: { services: { 'lab-model': ['openai-chat-completions'], 'open-model': ['openai-chat-completions'] } } }
  const h = await startHarness(t, [mixed], { verifier: { require: false } })
  attest(h, { [mixed.peerId]: { sellerConfig: { platform: 'dstack', configJson: JSON.stringify({ seller: { providers: {
    lab: { plugin: 'openai', services: { 'lab-model': {} } },
    relay: { plugin: 'openai', baseUrl: RELAY, services: { 'open-model': {} } },
  } } }) } } })
  assert.equal((await chat(h, withPolicy({ teeLevel: 'sealed' }), 'lab-model')).status, 200)
  assert.deepEqual((await teeError(await chat(h, withPolicy({ teeLevel: 'sealed' }), 'open-model'))).upstreams, ['api.together.xyz'])
  assert.equal(h.dispatched.length, 1)

  const list = await fetch(`${h.url}/v1/models`, { headers: withPolicy({ teeLevel: 'sealed' }) })
  const models = ((await list.json()) as { data: Array<{ id: string; peers: Array<Record<string, unknown>> }> }).data
  assert.deepEqual(models.map((model) => model.id), ['lab-model'])
  assert.deepEqual(
    [models[0]!.peers[0]!['teeTier'], models[0]!.peers[0]!['teeUpstreams'], models[0]!.peers[0]!['teeDisclosures'], models[0]!.peers[0]!['teePlatform']],
    ['sealed', ['api.openai.com'], ['upstream_receives_plaintext'], 'dstack'],
  )
})

test('routing asks again after five minutes, whatever the day-long badge says', async (t) => {
  const h = await startHarness(t, [labSeller], { verifier: { require: false } })
  attest(h, everySeller)
  let ahead = 0
  ;(h.proxy as any)._teeVerification.now = () => Date.now() + ahead
  assert.equal((await chat(h, withPolicy({ teeLevel: 'sealed' }))).status, 200)
  ahead = TEE_MAX_AGE_MS + 1
  attest(h, { [labSeller.peerId]: { sellerConfig: configTo(RELAY) } })
  assert.equal((h.proxy as any)._teeVerification.teeClassification(labSeller).tier, 'sealed')
  assert.equal((await teeError(await chat(h, withPolicy({ teeLevel: 'sealed' })))).blockedReason, 'unapproved_upstream')
  assert.equal(h.dispatched.length, 1)
  // A seller that mends its config is not shut out by the verdict that caught it.
  ahead = 2 * TEE_MAX_AGE_MS + 2
  attest(h, everySeller)
  assert.equal((await chat(h, withPolicy({ teeLevel: 'sealed' }))).status, 200)
})

test('a check that cannot be completed is no policy block, and still sends nothing', async (t) => {
  const h = await startHarness(t, [labSeller], { verifier: { require: false } })
  attest(h, { [labSeller.peerId]: { ok: false, verified: false, sellerNodeVerified: false, transient: true, reason: 'timed out' } })
  assert.equal((await teeError(await chat(h, withPolicy({ teeLevel: 'sealed' })))).code, 'peer_verification_failed')
  assert.deepEqual(h.dispatched, [])
})

test('x-antseed-tee-level narrows a request, is stripped, and is refused when it names no level', async (t) => {
  const h = await startHarness(t, [labSeller, enclaveSeller], { verifier: { require: false } })
  attest(h, everySeller)
  for (const bad of ['full', '', 'none', 'sealed, private', '1']) {
    const res = await chat(h, { [ANTSEED_TEE_LEVEL_HEADER]: bad })
    assert.equal(res.status, 400, JSON.stringify(bad))
    assert.equal((await teeError(res)).code, 'invalid_tee_level')
  }
  assert.equal(h.dispatched.length, 0)
  assert.equal((await chat(h, { [ANTSEED_TEE_LEVEL_HEADER]: 'private' })).status, 200)
  assert.equal(h.dispatched[0]?.peerId, enclaveSeller.peerId)
  assert.equal(h.dispatched[0]?.headers[ANTSEED_TEE_LEVEL_HEADER], undefined)
  // It cannot loosen the key's own level.
  const loosened = await chat(h, { ...withPolicy({ teeLevel: 'private' }), [ANTSEED_TEE_LEVEL_HEADER]: 'sealed', 'x-antseed-pin-peer': labSeller.peerId })
  assert.equal((await teeError(loosened)).teeLevel, 'private')
  // A page may not set it, unless the key already asks for as much.
  const origin = { origin: 'http://localhost:3000' }
  assert.equal((await teeError(await chat(h, { ...origin, ...withPolicy({ requireTee: true }), [ANTSEED_TEE_LEVEL_HEADER]: 'private' }))).code, 'require_tee_not_allowed')
  assert.equal((await chat(h, { ...origin, ...withPolicy({ teeLevel: 'private' }), [ANTSEED_TEE_LEVEL_HEADER]: 'sealed' })).status, 200)
})

test('a routing service reads the conversation only at the level asked for, and its picks are held to it too', async (t) => {
  const router = { ...makeRoutingPeer('f'), capabilities: TEE_CAPS }
  const h = await startHarness(t, [labSeller, enclaveSeller, router], { modelRoutingClient: routerClient(enclaveSeller) as any, verifier: { require: false } })
  attest(h, { ...everySeller, [router.peerId]: { sellerConfig: configTo(LAB) } })
  const model = `${router.peerId}@alpha-route`
  for (const status of [502, 403]) {
    const res = await chat(h, withPolicy({ teeLevel: 'private' }), model)
    assert.equal(res.status, status)
    assert.equal((await teeError(res)).blockedReason, 'private_hardware_required_sealed_available')
  }
  assert.deepEqual(h.dispatched, [])

  const misled: Harness = await startHarness(t, [relaySeller, router], { modelRoutingClient: routerClient(relaySeller) as any, verifier: { require: false } })
  attest(misled, { ...everySeller, [router.peerId]: { sellerConfig: configTo(LAB) } })
  const blocked = await teeError(await chat(misled, withPolicy({ teeLevel: 'sealed' }), model))
  assert.equal(blocked.code, 'tee_policy_blocked')
  // The ranking was bought and read the conversation, so the refusal does not claim that nothing was sent.
  assert.equal(blocked.promptSent, true)
  assert.equal(blocked.message, 'The router selected a seller that does not meet the required Sealed (TEE) level, so the inference request was not sent: '
    + 'The seller runs in a TEE but sends prompts to api.together.xyz, which is not an approved upstream.')
  assert.deepEqual(misled.dispatched.map((entry) => entry.peerId), [router.peerId])
})

test('a refusal after ranking names the router pick, one before it says nothing was sent', async (t) => {
  const router = { ...makeRoutingPeer('f'), capabilities: TEE_CAPS }
  const h = await startHarness(t, [labSeller, relaySeller, router], { modelRoutingClient: routerClient(labSeller) as any, verifier: { require: false } })
  attest(h, { ...everySeller, [router.peerId]: { sellerConfig: configTo(RELAY) } })
  const before = await teeError(await chat(h, withPolicy({ teeLevel: 'sealed' }), `${router.peerId}@alpha-route`))
  assert.equal(before.message, 'The routing service does not meet the required Sealed (TEE) level, so nothing was sent: '
    + 'The seller runs in a TEE but sends prompts to api.together.xyz, which is not an approved upstream.')
  assert.deepEqual(h.dispatched, [])
  const direct = await teeError(await chat(h, { ...withPolicy({ teeLevel: 'sealed' }), 'x-antseed-pin-peer': relaySeller.peerId }))
  assert.equal(direct.message, `Pinned peer ${relaySeller.peerId.slice(0, 12)}... does not meet the required Sealed (TEE) level, so nothing was sent: `
    + 'The seller runs in a TEE but sends prompts to api.together.xyz, which is not an approved upstream.')
})

test('a router pick refused for its TEE level does not hide the failure of an earlier pick that got the request', async (t) => {
  const router = { ...makeRoutingPeer('f'), capabilities: TEE_CAPS }
  const client = {
    ...routerClient(labSeller),
    async selectRoute(_request: SerializedHttpRequest, _peers: PeerInfo[], context: any) {
      const routes = [labSeller, relaySeller].map((peer) => ({ serviceId: 'gpt-5', peerId: peer.peerId, provider: 'openai' }))
      assert.equal(context.acceptRecommendations(routes), true)
      return routes
    },
  }
  const h = await startHarness(t, [labSeller, relaySeller, router], { modelRoutingClient: client as any, verifier: { require: false } })
  attest(h, { ...everySeller, [router.peerId]: { sellerConfig: configTo(LAB) } })
  ;(h.proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: SerializedHttpRequest) =>
    ({ requestId: request.requestId, statusCode: 503, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"error":{"message":"down"}}') })
  const res = await chat(h, withPolicy({ teeLevel: 'sealed' }), `${router.peerId}@alpha-route`)
  assert.equal(res.status, 503)
  assert.doesNotMatch(await res.text(), /was not sent|nothing was sent/)
})

/** One seller advertising one model under two names: the cheap one relayed, the dear one served by the lab. */
function aliasSeller(seed = 'c', prices = { relayed: 1, lab: 5 }): { peer: PeerInfo; outcome: Record<string, unknown> } {
  const peer = makePeer(seed, { input: 5, output: 5, trust: 50, capabilities: TEE_CAPS })
  peer.providerPricing = { openai: {
    defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 5 },
    services: {
      'glm-5-3': { inputUsdPerMillion: prices.relayed, outputUsdPerMillion: prices.relayed },
      'glm-5.3': { inputUsdPerMillion: prices.lab, outputUsdPerMillion: prices.lab },
    },
  } }
  peer.providerServiceApiProtocols = { openai: { services: { 'glm-5-3': ['openai-chat-completions'], 'glm-5.3': ['openai-chat-completions'] } } }
  return { peer, outcome: { sellerConfig: { platform: 'dstack', configJson: JSON.stringify({ seller: { providers: {
    relay: { plugin: 'openai', baseUrl: RELAY, services: { 'glm-5-3': {} } },
    lab: { plugin: 'openai', baseUrl: LAB, services: { 'glm-5.3': {} } },
  } } }) } } }
}
const sentModels = (h: Harness): string[] => h.dispatched.map((entry) => JSON.parse(Buffer.from(entry.body!).toString()).model)

test('a seller\'s dearer alias serves a level its cheaper one does not meet, checked or not, on every path', async (t) => {
  const { peer, outcome } = aliasSeller()
  const sealed = withPolicy({ teeLevel: 'sealed' })
  for (const pin of [{}, { 'x-antseed-pin-peer': peer.peerId }] as Array<Record<string, string>>) {
    const h = await startHarness(t, [peer], { verifier: { require: false } })
    const runs = attest(h, { [peer.peerId]: outcome })
    // The first request learns it from its own check, the second from the verdict that left.
    for (const asked of ['glm-5.3', 'glm-5-3']) {
      const res = await chat(h, { ...sealed, ...pin }, asked)
      assert.equal(res.status, 200, await res.text())
    }
    assert.deepEqual(sentModels(h), ['glm-5.3', 'glm-5.3'])
    assert.deepEqual(runs, [peer.peerId])
    assert.ok(h.dispatched.every((entry) => entry.channelBinding === 'c'.repeat(64)))

    const models = (await (await fetch(`${h.url}/v1/models`, { headers: sealed })).json() as { data: Array<{ peers: Array<Record<string, unknown>> }> }).data
    assert.deepEqual(models.flatMap((model) => model.peers.map((entry) => [entry['serviceId'], entry['teeTier'], entry['inputUsdPerMillion']])), [['glm-5.3', 'sealed', 5]])
    const preview = await (await fetch(`${h.url}/_antseed/route-preview?model=glm-5-3`, { headers: sealed })).json() as { candidates: Array<Record<string, unknown>> }
    assert.deepEqual(preview.candidates.map((entry) => [entry['eligible'], entry['teeTier'], entry['inputUsdPerMillion']]), [[true, 'sealed', 5]])

    // Without a level the cheapest name serves, as before.
    assert.equal((await chat(h, { ...withPolicy({}), ...pin }, 'glm-5.3')).status, 200)
    assert.equal(sentModels(h).at(-1), 'glm-5-3')
    // Neither name meets private.
    const refused = await teeError(await chat(h, { ...withPolicy({ teeLevel: 'private' }), ...pin }, 'glm-5.3'))
    assert.equal(refused.code, 'tee_policy_blocked')
    assert.equal(h.dispatched.length, 3)
  }
})

test('a routing service\'s pick goes out as the offer it ranked or not at all, and the next pick answers instead of a dearer name of the seller', async (t) => {
  const { peer, outcome } = aliasSeller()
  const other = makePeer('d', { input: 1.5, output: 1.5, trust: 50, capabilities: TEE_CAPS })
  other.providerServiceApiProtocols = { openai: { services: { 'glm-5.3': ['openai-chat-completions'] } } }
  const router = { ...makeRoutingPeer('f'), capabilities: TEE_CAPS }
  const first = { serviceId: 'glm-5-3', provider: 'openai', peerId: peer.peerId }
  const next = { serviceId: 'glm-5.3', provider: 'openai', peerId: other.peerId }
  const pick = async (routes: object[], known: boolean) => {
    const client = {
      // Within this limit only the cheap name is admitted.
      listModels: async () => [{ id: 'glm-5.3', maxPricing: { inputUsdPerMillion: 2, cachedInputUsdPerMillion: 2, outputUsdPerMillion: 2 } }],
      async selectRoute(_request: SerializedHttpRequest, _peers: PeerInfo[], context: any) {
        assert.equal(context.acceptRecommendations(routes), true)
        // The check that shows the cheap name below the level ends after the ranking.
        if (known) await (h.proxy as any)._checkTeeSellers([peer])
        await new Promise((resolve) => setTimeout(resolve, 20))
        return routes
      },
    }
    const h: Harness = await startHarness(t, [peer, other, router], { modelRoutingClient: client as any, verifier: { require: false } })
    attest(h, { [peer.peerId]: outcome, [other.peerId]: { sellerConfig: configTo(LAB) }, [router.peerId]: { sellerConfig: configTo(LAB) } })
    const res = await chat(h, withPolicy({ teeLevel: 'sealed' }), `${router.peerId}@alpha-route`)
    const body = await res.json() as any
    return [res.status, body.error?.code, h.dispatched.map((entry) => [entry.peerId, JSON.parse(Buffer.from(entry.body!).toString()).model])]
  }
  for (const known of [false, true]) {
    assert.deepEqual(await pick([first, next], known), [200, undefined, [[other.peerId, 'glm-5.3']]], `known ${known}`)
    // Refused by its own check, or already by the verdict another one left.
    assert.deepEqual(await pick([first], known), [known ? 403 : 502, 'tee_policy_blocked', []], `alone, known ${known}`)
    // One that names no seller is held to its service the same way.
    assert.deepEqual(await pick([{ serviceId: 'glm-5-3', provider: 'openai' }], known), [502, 'tee_policy_blocked', []], `no seller named, known ${known}`)
  }
})

test('a router\'s pick that its seller reports failing by then is refused as failing, and one it dropped as no longer offered', async (t) => {
  const router = makeRoutingPeer('f')
  const answer = async (change: (peer: PeerInfo) => void) => {
    const { peer } = aliasSeller()
    const client = {
      listModels: async () => [{ id: 'glm-5.3' }],
      async selectRoute(_request: SerializedHttpRequest, _peers: PeerInfo[], context: any) {
        const routes = [{ serviceId: 'glm-5-3', provider: 'openai', peerId: peer.peerId }]
        assert.equal(context.acceptRecommendations(routes), true)
        change(peer)
        return routes
      },
    }
    const h = await startHarness(t, [peer, router], { modelRoutingClient: client as any })
    const res = await chat(h, {}, `${router.peerId}@alpha-route`)
    assert.deepEqual([res.status, h.dispatched], [502, []])
    return res.text()
  }
  assert.equal(await answer((peer) => { peer.providerServiceHealth = { openai: { services: { 'glm-5-3': { status: 'failing', reason: 'timeout' } } } } }),
    'Seller cccccccccccc... reports that "glm-5-3", which the router selected, is failing.')
  assert.equal(await answer((peer) => {
    delete peer.providerServiceApiProtocols!.openai!.services['glm-5-3']
    delete peer.providerPricing!.openai!.services!['glm-5-3']
  }),
    'Seller cccccccccccc... no longer offers "glm-5-3", which the router selected.')
})

test('a router\'s pick whose seller dropped every name of the model by then goes to the next pick, not to the seller\'s other models', async (t) => {
  const router = makeRoutingPeer('f')
  const other = makePeer('d', { input: 5, output: 5, trust: 50 })
  other.providerServiceApiProtocols = { openai: { services: { 'glm-5.3': ['openai-chat-completions'] } } }
  const pick = async (...next: PeerInfo[]) => {
    const { peer } = aliasSeller()
    peer.providerServiceApiProtocols!.openai!.services['another-model'] = ['openai-chat-completions']
    peer.providerPricing!.openai!.services!['another-model'] = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }
    const client = {
      listModels: async () => [{ id: 'glm-5.3' }],
      async selectRoute(_request: SerializedHttpRequest, _peers: PeerInfo[], context: any) {
        const routes = [{ serviceId: 'glm-5-3', provider: 'openai', peerId: peer.peerId }, ...next.map(({ peerId }) => ({ serviceId: 'glm-5.3', provider: 'openai', peerId }))]
        assert.equal(context.acceptRecommendations(routes), true)
        for (const name of ['glm-5-3', 'glm-5.3']) {
          delete peer.providerServiceApiProtocols!.openai!.services[name]
          delete peer.providerPricing!.openai!.services![name]
        }
        return routes
      },
    }
    const h = await startHarness(t, [peer, other, router], { modelRoutingClient: client as any })
    const res = await chat(h, {}, `${router.peerId}@alpha-route`)
    return [res.status, h.dispatched.map((entry) => entry.peerId), res.status === 200 ? '' : await res.text()]
  }
  assert.deepEqual(await pick(other), [200, [other.peerId], ''])
  assert.deepEqual(await pick(), [502, [], 'Seller cccccccccccc... no longer offers "glm-5-3", which the router selected.'])
})

test('a level picks the provider that meets it among one seller\'s, and never leaves the one the request names', async (t) => {
  const peer = makePeer('c', { input: 5, output: 5, trust: 50, capabilities: TEE_CAPS })
  peer.providers = ['relayer', 'openai']
  peer.providerPricing = {
    relayer: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } },
    openai: { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 5 } },
  }
  const services = { 'gpt-5': ['openai-chat-completions' as const] }
  peer.providerServiceApiProtocols = { relayer: { services }, openai: { services } }
  const outcome = { sellerConfig: { platform: 'dstack', configJson: JSON.stringify({ seller: { providers: {
    relay: { plugin: 'relayer', baseUrl: RELAY, services: { 'gpt-5': {} } },
    lab: { plugin: 'openai', baseUrl: LAB, services: { 'gpt-5': {} } },
  } } }) } }
  for (const pin of [{}, { 'x-antseed-pin-peer': peer.peerId }] as Array<Record<string, string>>) {
    const h = await startHarness(t, [peer], { verifier: { require: false } })
    attest(h, { [peer.peerId]: outcome })
    const headers = { ...withPolicy({ teeLevel: 'sealed' }), ...pin }
    for (let turn = 0; turn < 2; turn += 1) {
      const res = await chat(h, headers)
      assert.equal(res.status, 200, await res.text())
    }
    assert.deepEqual(h.dispatched.map((entry) => entry.headers['x-antseed-provider']), ['openai', 'openai'])
    const named = await teeError(await chat(h, { ...headers, 'x-antseed-provider': 'relayer' }))
    assert.deepEqual([named.code, named.upstreams], ['tee_policy_blocked', ['api.together.xyz']])
    assert.equal(h.dispatched.length, 2)

    const cold = await startHarness(t, [peer], { verifier: { require: false } })
    attest(cold, { [peer.peerId]: outcome })
    assert.equal((await teeError(await chat(cold, { ...headers, 'x-antseed-provider': 'relayer' }))).code, 'tee_policy_blocked')
    assert.deepEqual(cold.dispatched, [])
  }
})

type Usd = [input: number, output: number, cached?: number]
/** One seller with one model at two providers: `anthropic` is Sealed, `openai` Private. */
function twoTierSeller(order: string[], usd: Record<string, Usd>, trust = 50): { peer: PeerInfo; outcome: Record<string, unknown> } {
  const peer = makePeer('c', { input: 0, output: 0, trust, capabilities: TEE_CAPS })
  peer.providers = order
  peer.providerPricing = Object.fromEntries(order.map((provider) => {
    const [inputUsdPerMillion, outputUsdPerMillion, cachedInputUsdPerMillion] = usd[provider]!
    return [provider, { defaults: { inputUsdPerMillion, outputUsdPerMillion, ...(cachedInputUsdPerMillion !== undefined ? { cachedInputUsdPerMillion } : {}) } }]
  }))
  peer.providerServiceApiProtocols = Object.fromEntries(order.map((provider) => [provider, { services: { 'gpt-5': ['openai-chat-completions' as const] } }]))
  const sellerConfig: AttestedSellerConfig = { platform: 'dstack', configJson: JSON.stringify({ seller: { providers: {
    sealed: { plugin: 'anthropic', baseUrl: 'https://api.anthropic.com', services: { 'gpt-5': {} } },
    private: { plugin: 'openai', baseUrl: ENCLAVE, services: { 'gpt-5': {} } },
  } } }) }
  return { peer, outcome: { ...enclaveOutcome, sellerConfig, claims: [...claimsFor(sellerConfig), ...enclaveOutcome.claims.filter(({ claim }) => claim.includes('seller-provider'))] } }
}

test('the route preview and a chat take the same one of a seller\'s offers, and the same view of the price cap', async (t) => {
  for (const order of [['openai', 'anthropic'], ['anthropic', 'openai']]) for (const [secret, maxInputUsdPerMillion, by] of [[[2, 7], 2, 'openai'], [[7, 7], 4, 'anthropic'], [[7, 7], 2, null]] as Array<[Usd, number, string | null]>) {
    const served = by !== null
    await t.test(`Private at $${secret.join('/$')}, ${order[0]} first, a cap of $${maxInputUsdPerMillion}`, async (t) => {
      const { peer, outcome } = twoTierSeller(order, { anthropic: [3, 2], openai: secret })
      const h = await startHarness(t, [peer], { verifier: { require: false } })
      attest(h, { [peer.peerId]: outcome })
      await (h.proxy as any)._teeVerification.verifyForDisplay(peer, () => (h.proxy as any)._runVerifier(peer))
      assert.deepEqual(order.map((provider) => [provider, (h.proxy as any)._teeVerification.teeClassification(peer, { provider, serviceId: 'gpt-5' }).tier]).sort(), [['anthropic', 'sealed'], ['openai', 'private']])
      const headers = withPolicy({ teeLevel: 'sealed', maxInputUsdPerMillion })
      const { candidates } = await (await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, { headers })).json() as { candidates: Array<Record<string, unknown>> }
      assert.deepEqual(candidates.map((candidate) => [candidate['eligible'], candidate['inputUsdPerMillion'], candidate['outputUsdPerMillion'], candidate['teeTier']]), [by === 'openai' ? [true, ...secret, 'private'] : [served, 3, 2, 'sealed']])
      // Streamed, as the chat asks.
      ;(h.proxy as any)._node.sendRequestStream = async (to: PeerInfo, request: SerializedHttpRequest, callbacks: any) => {
        const response = { ...await (h.proxy as any)._node.sendRequest(to, request), headers: { 'content-type': 'text/event-stream' } }
        callbacks.onResponseStart(response, { streaming: true })
        return response
      }
      const ask = (pin: Record<string, string>) => fetch(`${h.url}/v1/chat/completions`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers, ...pin }, body: JSON.stringify({ model: 'gpt-5', messages: [], stream: true }),
      })
      const statuses = [(await ask({ 'x-antseed-pin-peer': peer.peerId })).status, (await ask({})).status]
      assert.deepEqual([statuses[0], statuses[1] === 200], [served ? 200 : 403, served])
      assert.deepEqual(h.dispatched.map((entry) => entry.headers['x-antseed-provider']), served ? [by, by] : [])
      const { data } = await (await fetch(`${h.url}/v1/models`, { headers })).json() as { data: unknown[] }
      assert.equal(data.length > 0, served)
    })
  }
})

test('a seller\'s Private offer within the price limits serves beside a cheaper one over them, checked before or not', async (t) => {
  const inputCap = JSON.stringify({ defaults: { inputUsdPerMillion: 2, outputUsdPerMillion: 10 } })
  for (const order of [['openai', 'anthropic'], ['anthropic', 'openai']]) for (const limit of ['the policy\'s', 'the buyer\'s own']) for (const pinned of [false, true]) {
    await t.test(`${order[0]} first, ${limit} input cap, ${pinned ? 'pinned' : 'Auto'}`, async (t) => {
      // The Sealed offer is the cheaper of the two in all, but its input is over the cap; until it is checked it may be Private.
      const { peer, outcome } = twoTierSeller(order, { anthropic: [3, 1], openai: [1, 5] })
      const h = await startHarness(t, [peer], { verifier: { require: false } })
      if (limit !== 'the policy\'s') (h.proxy as any)._node.router = localPlugin.createRouter({ ANTSEED_MAX_PRICING_JSON: inputCap })
      const runs = attest(h, { [peer.peerId]: outcome })
      const policy = withPolicy({ teeLevel: 'private', ...(limit === 'the policy\'s' ? { maxInputUsdPerMillion: 2 } : {}) })
      const headers = { ...policy, ...(pinned ? { 'x-antseed-pin-peer': peer.peerId } : {}) }
      const { candidates } = await (await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, { headers: policy })).json() as { candidates: Array<Record<string, unknown>> }
      assert.deepEqual(candidates.map((candidate) => [candidate['eligible'], candidate['pinRefused'], candidate['inputUsdPerMillion']]), [[true, undefined, 1]])
      assert.deepEqual(runs, [], 'nothing checked yet')
      for (const known of [false, true]) {
        const res = await chat(h, headers)
        assert.equal(res.status, 200, `known ${known}: ${await res.text()}`)
      }
      assert.deepEqual([runs, h.dispatched.map((entry) => entry.headers['x-antseed-provider'])], [[peer.peerId], ['openai', 'openai']])
    })
  }
})

test('the route preview says which sellers a pin can\'t reach either, as a pinned chat finds', async (t) => {
  const prefs = { minTrustScore: 0, preferFreePeers: false, blockedPeerIds: [cheap.peerId], allowedPeerIds: [] } as unknown as NonNullable<BuyerProxyConfig['routingPreferences']>
  const h = await startHarness(t, [cheap, pricey, trust58], { routingPreferences: prefs })
  const judge = async (policy: RoutingPolicy) => {
    const { candidates } = await (await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, { headers: withPolicy(policy) })).json() as { candidates: Array<{ peerId: string; eligible: boolean; pinRefused?: boolean }> }
    return Promise.all([cheap, pricey, trust58].map(async ({ peerId }) => {
      const candidate = candidates.find((entry) => entry.peerId === peerId)!
      const pinned = await chat(h, { ...withPolicy(policy), 'x-antseed-pin-peer': peerId })
      assert.equal(candidate.pinRefused === true, pinned.status === 403, JSON.stringify([policy, peerId.slice(0, 1), pinned.status]))
      return [candidate.eligible, candidate.pinRefused === true]
    }))
  }
  // The first is left out by the buyer's own routing preferences alone, which a pin passes.
  assert.deepEqual(await judge({}), [[false, false], [true, false], [true, false]])
  assert.deepEqual(await judge({ maxInputUsdPerMillion: 4 }), [[false, false], [false, true], [true, false]])
  assert.deepEqual(await judge({ maxInputUsdPerMillion: 0.5 }), [[false, true], [false, true], [false, true]])
  assert.deepEqual(await judge({ minTrustScore: 60 }), [[false, false], [true, false], [false, true]])
  assert.deepEqual(await judge({ modelRoutes: { 'gpt-5': { peerIds: [pricey.peerId], strict: true } } }), [[false, true], [true, false], [false, true]])
  assert.deepEqual(await judge({ allowedModels: ['other'] }), [[false, true], [false, true], [false, true]])
})

test('the route preview says a pin is refused also for a seller it leaves out, or ranks, for another reason', async (t) => {
  const failing = { ...cheap, providerServiceHealth: { openai: { services: { 'gpt-5': { status: 'failing' as const } } } } }
  for (const [name, peer, policy, config, refused] of [
    ['failing its self-check, below the buyer\'s minimum reputation', failing, { minTrustScore: 5 }, { minPeerReputation: 80 }, true],
    ['failing its self-check, above it', failing, { minTrustScore: 5 }, { minPeerReputation: 60 }, false],
    ['failing its self-check, above the price limit', failing, { maxInputUsdPerMillion: 0.5 }, {}, true],
    ['flagged, above the price limit', pricey, { maxInputUsdPerMillion: 4 }, {}, true],
    ['flagged, within it', pricey, { maxInputUsdPerMillion: 10 }, {}, false],
    ['no verifier the buyer requires, sorted by price', cheap, { sort: 'price' }, { verifier: { require: true } }, true],
    // A policy with no rule of its own leaves the refusal to the check on the connection.
    ['no verifier the buyer requires, an empty policy', cheap, {}, { verifier: { require: true } }, 502],
    ['no verifier the buyer requires, a balanced sort', cheap, { sort: 'balanced' }, { verifier: { require: true } }, 502],
    ['no verifier the buyer prefers, an empty policy', cheap, {}, { verifier: { require: false } }, false],
  ] as Array<[string, PeerInfo, RoutingPolicy, Partial<BuyerProxyConfig>, boolean | number]>) await t.test(name, async (t) => {
    const h = await startHarness(t, [peer], config)
    ;(h.proxy as any)._node.router = localPlugin.createRouter({ ANTSEED_MIN_REPUTATION: String(config.minPeerReputation ?? 0) })
    if (name.startsWith('flagged')) (h.proxy as any)._flaggedSellers.flag(peer.peerId, 'reported usage it could not have served')
    const { candidates: [candidate] } = await (await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, { headers: withPolicy(policy) })).json() as { candidates: Array<{ pinRefused?: boolean }> }
    const pinned = await chat(h, { ...withPolicy(policy), 'x-antseed-pin-peer': peer.peerId })
    assert.deepEqual([candidate!.pinRefused === true, pinned.status, h.dispatched.length], refused ? [true, refused === true ? 403 : refused, 0] : [false, 200, 1])
  })
})

/** One seller of one service through two providers: free behind a relay, and paid behind an attested enclave. */
function freeAndPrivateSeller(privateUsd: number, freeName = 'gpt-5', privateName = freeName): { peer: PeerInfo; outcome: Record<string, unknown> } {
  const peer = makePeer('c', { input: 0, output: 0, trust: 50, capabilities: TEE_CAPS })
  peer.providers = ['relayer', 'openai']
  peer.providerPricing = {
    relayer: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
    openai: { defaults: { inputUsdPerMillion: privateUsd, outputUsdPerMillion: privateUsd } },
  }
  const services = (name: string) => ({ services: { [name]: ['openai-chat-completions' as const] } })
  peer.providerServiceApiProtocols = { relayer: services(freeName), openai: services(privateName) }
  const sellerConfig: AttestedSellerConfig = { platform: 'dstack', configJson: JSON.stringify({ seller: { providers: {
    relay: { plugin: 'relayer', baseUrl: RELAY, services: { [freeName]: {} } },
    enclave: { plugin: 'openai', baseUrl: ENCLAVE, services: { [privateName]: {} } },
  } } }) }
  const claims = [...claimsFor(sellerConfig), ...enclaveOutcome.claims.filter(({ claim }) => claim.includes('seller-provider'))]
  return { peer, outcome: { ...enclaveOutcome, sellerConfig, claims } }
}

test('the catalog lists a seller\'s free offer as routing uses it, its Private one beside it, and only that one under Private', async (t) => {
  const { peer, outcome } = freeAndPrivateSeller(4)
  const h = await startHarness(t, [peer], { verifier: { require: false } })
  attest(h, { [peer.peerId]: outcome })
  const asked = withPolicy({ teeLevel: 'private' })
  assert.equal((await chat(h, asked)).status, 200)
  assert.equal((await chat(h, withPolicy({}))).status, 200)
  // The pinned call the console shows for the Private offer: the header, and no provider, keeps it there.
  assert.equal((await chat(h, { [ANTSEED_TEE_LEVEL_HEADER]: 'private', 'x-antseed-pin-peer': peer.peerId })).status, 200)
  assert.deepEqual(h.dispatched.map((entry) => entry.headers['x-antseed-provider']), ['openai', 'relayer', 'openai'])

  type Listed = Record<string, unknown> & { teeOffer?: Record<string, unknown> }
  const listed = async (harness: Harness, headers: Record<string, string>, path = '/v1/models') => {
    const { data } = await (await fetch(`${harness.url}${path}`, { headers })).json() as { data: Array<{ peers: Listed[] }> }
    const facts = (offer: Record<string, unknown>) => [offer['provider'], offer['inputUsdPerMillion'], offer['teeTier']]
    return data.flatMap(({ peers }) => peers.map((offer) => [facts(offer), ...(offer.teeOffer ? [facts(offer.teeOffer)] : [])]))
  }
  const free = ['relayer', 0, 'none']
  const secret = ['openai', 4, 'private']
  assert.deepEqual(await listed(h, withPolicy({})), [[free, secret]])
  assert.deepEqual(await listed(h, {}, '/v1/models?scope=network'), [[free, secret]])
  assert.deepEqual(await listed(h, asked), [[secret]])

  // Above the buyer's price limit no request reaches the Private offer, so it is not named either.
  const dear = freeAndPrivateSeller(50)
  const capped = await startHarness(t, [dear.peer], { verifier: { require: false } })
  ;(capped.proxy as any)._node.router = await cappedRouter()
  attest(capped, { [dear.peer.peerId]: dear.outcome })
  await (capped.proxy as any)._teeVerification.verifyForDisplay(dear.peer, () => (capped.proxy as any)._runVerifier(dear.peer))
  assert.equal((capped.proxy as any)._teeVerification.teeClassification(dear.peer, { provider: 'openai', serviceId: 'gpt-5' }).tier, 'private')
  assert.deepEqual(await listed(capped, withPolicy({})), [[free]])
  assert.deepEqual(await listed(capped, asked), [])
})

test('a Private offer over the price limit is not listed because a cheaper offer of its seller has no verdict yet', async (t) => {
  const { peer, outcome } = freeAndPrivateSeller(50)
  const h = await startHarness(t, [peer], { verifier: { require: false } })
  ;(h.proxy as any)._node.router = await cappedRouter()
  attest(h, { [peer.peerId]: outcome })
  const tee = (h.proxy as any)._teeVerification
  await tee.verifyForDisplay(peer, () => (h.proxy as any)._runVerifier(peer))
  // The badge lasts a day, a verdict routing may use five minutes: by now a level is asked of the free offer too.
  tee.now = () => Date.now() + TEE_MAX_AGE_MS + 1
  const listed = async () => {
    const { data } = await (await fetch(`${h.url}/v1/models`, { headers: withPolicy({}) })).json() as { data: Array<{ peers: Array<Record<string, any>> }> }
    return data.flatMap(({ peers }) => peers.map((offer) => [offer['provider'], offer['teeOffer']?.['provider']]))
  }
  assert.deepEqual(await listed(), [['relayer', undefined]])
  // Within the limit the same offer is listed.
  peer.providerPricing!['openai'] = { defaults: { inputUsdPerMillion: 4, outputUsdPerMillion: 4 } }
  assert.deepEqual(await listed(), [['relayer', 'openai']])
})

test('a free service is listed under a price limit, whichever order the seller names it and its dear coding-only sibling in', async (t) => {
  // The second free name isn't restricted, though its canonical key is the restricted one's own name.
  for (const [free, dear] of [['opus-4.8', 'opus-4.8-coding-only'], ['example-coding-only-latest', 'examplecodingonly']] as const) for (const order of [['openai', 'relayer'], ['relayer', 'openai']]) {
    const { peer, outcome } = freeAndPrivateSeller(50, free, dear)
    const ordered = <T>(byProvider: Record<string, T>): Record<string, T> => Object.fromEntries(order.map((provider) => [provider, byProvider[provider]!]))
    peer.providers = order
    peer.providerPricing = ordered(peer.providerPricing!)
    peer.providerServiceApiProtocols = ordered(peer.providerServiceApiProtocols!)
    const h = await startHarness(t, [peer], { verifier: { require: false } })
    ;(h.proxy as any)._node.router = await cappedRouter()
    attest(h, { [peer.peerId]: outcome })
    assert.equal((await chat(h, withPolicy({}), free)).status, 200)
    const { data } = await (await fetch(`${h.url}/v1/models`, { headers: withPolicy({}) })).json() as { data: Array<{ peers: Array<Record<string, unknown>> }> }
    assert.deepEqual(data.map((model) => model.peers.map((offer) => [offer['serviceId'], offer['inputUsdPerMillion']])), [[[free, 0]]], `${free}, ${order[0]} first`)
  }
})

/** The buyer's own router, with a cap of $10 per million tokens each way. */
const cappedRouter = () => localPlugin.createRouter({ ANTSEED_MAX_PRICING_JSON: JSON.stringify({ defaults: { inputUsdPerMillion: 10, outputUsdPerMillion: 10 } }) })
const editForm = (field: string, service: string): FormData => {
  const form = new FormData()
  form.set(field, service)
  form.set('prompt', 'An ant')
  form.set('image', new Blob([new Uint8Array([137, 80, 78, 71, 0, 255])], { type: 'image/png' }), 'source.png')
  return form
}

// Without a pin, an edit no seller is left for is refused as one whose `image` parameter none takes.
for (const [how, pin, refusal, editRefusal] of [
  ['a pinned', { 'x-antseed-pin-peer': 'c'.repeat(40) }, [502, /outside your buyer routing policy/], [502, /outside your buyer routing policy/]],
  ['an automatic', {}, [502, /model_not_found/], [422, /required_capability_unavailable/]],
] as Array<[string, Record<string, string>, [number, RegExp], [number, RegExp]]>) {
  test(`${how} request is held to the buyer's price limit by its service's own price, however it names the service`, async (t) => {
    const json = { 'content-type': 'application/json' }
    const requests: Array<[string, string, Record<string, string>, string | FormData]> = [
      ['model in JSON', '/v1/chat/completions', json, JSON.stringify({ model: 'gpt-5', messages: [] })],
      ['service in JSON', '/v1/chat/completions', json, JSON.stringify({ service: 'gpt-5', messages: [] })],
      ['service in JSON for an image', '/v1/images/generations', json, JSON.stringify({ service: 'img-model', prompt: 'An ant' })],
      ['model in a form', '/v1/images/edits', {}, editForm('model', 'img-model')],
      ['service in a form', '/v1/images/edits', {}, editForm('service', 'img-model')],
    ]
    for (const [price, served] of [[{ inputUsdPerMillion: 50, outputUsdPerMillion: 50 }, false], [{ inputUsdPerMillion: 8, outputUsdPerMillion: 50 }, false], [{ inputUsdPerMillion: 8, outputUsdPerMillion: 8 }, true]] as const) {
      const peer = makePeer('c', { input: 5, output: 5, trust: 50 })
      // The planner takes the second provider, whose default is within the cap: it is cheaper, and the only one that makes images.
      const priced = (defaults: number, service: { inputUsdPerMillion: number; outputUsdPerMillion: number }) =>
        ({ defaults: { inputUsdPerMillion: defaults, outputUsdPerMillion: defaults }, services: { 'gpt-5': service, 'img-model': service } })
      const chatOnly = { 'gpt-5': ['openai-chat-completions' as const] }
      peer.providers = ['first', 'second']
      peer.providerPricing = { first: priced(20, { inputUsdPerMillion: 60, outputUsdPerMillion: 60 }), second: priced(5, price) }
      peer.providerServiceApiProtocols = { first: { services: chatOnly }, second: { services: { ...chatOnly, 'img-model': ['openai-images'] } } }
      peer.providerServiceCapabilities = { second: { services: { 'img-model': { supportedParameters: ['image'] } } } }
      const h = await startHarness(t, [peer])
      ;(h.proxy as any)._node.router = await cappedRouter()
      for (const [name, path, headers, body] of requests) {
        const request = new Request(`${h.url}${path}`, { method: 'POST', headers: { ...headers, ...pin }, body })
        const native = Buffer.from(await request.clone().arrayBuffer())
        h.dispatched.length = 0
        const res = await fetch(request)
        const text = await res.text()
        const [status, reason] = served ? [200, /./] : path.endsWith('/edits') ? editRefusal : refusal
        assert.equal(res.status, status, `${name}, $${price.inputUsdPerMillion}/$${price.outputUsdPerMillion}: ${text}`)
        assert.match(text, reason)
        // What the price check read is not what goes out.
        assert.deepEqual(h.dispatched.map((entry) => Buffer.from(entry.body!)), served ? [native] : [], name)
      }
    }
  })

  test(`${how} request's dearer alias is held to the buyer's price limit when only \`service\` names it`, async (t) => {
    for (const [lab, served] of [[50, false], [8, true]] as const) {
      const { peer, outcome } = aliasSeller('c', { relayed: 1, lab })
      const h = await startHarness(t, [peer], { verifier: { require: false } })
      ;(h.proxy as any)._node.router = await cappedRouter()
      const runs = attest(h, { [peer.peerId]: outcome })
      // The first request learns from its own check that only the dearer alias is sealed, the second from the verdict that left.
      for (const checked of ['by this request', 'earlier']) {
        const res = await fetch(`${h.url}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...withPolicy({ teeLevel: 'sealed' }), ...pin },
          body: JSON.stringify({ service: 'glm-5-3', messages: [] }),
        })
        const text = await res.text()
        const [status, reason] = served ? [200, /./] : refusal
        assert.equal(res.status, status, `$${lab}, checked ${checked}: ${text}`)
        assert.match(text, reason)
      }
      assert.deepEqual(runs, [peer.peerId])
      assert.deepEqual(h.dispatched.map((entry) => JSON.parse(Buffer.from(entry.body!).toString())), served ? Array(2).fill({ service: 'glm-5.3', messages: [] }) : [])
    }
  })

  test(`${how} form planned again with the provider that meets the level is held to the buyer's price limit by its service's own price`, async (t) => {
    const services = { 'img-model': ['openai-images' as const] }
    const outcome = { sellerConfig: { platform: 'dstack', configJson: JSON.stringify({ seller: { providers: {
      relay: { plugin: 'relayer', baseUrl: RELAY, services: { 'img-model': {} } },
      lab: { plugin: 'openai', baseUrl: LAB, services: { 'img-model': {} } },
    } } }) } }
    for (const field of ['model', 'service']) for (const [lab, served] of [[50, false], [8, true]] as const) {
      const peer = makePeer('c', { input: 5, output: 5, trust: 50, capabilities: TEE_CAPS })
      // The cheap provider comes first, but only the other one meets the level; its default is within the cap.
      peer.providers = ['relayer', 'openai']
      peer.providerPricing = {
        relayer: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } },
        openai: { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 5 }, services: { 'img-model': { inputUsdPerMillion: lab, outputUsdPerMillion: lab } } },
      }
      peer.providerServiceApiProtocols = { relayer: { services }, openai: { services } }
      const capabilities = { services: { 'img-model': { supportedParameters: ['image'] } } }
      peer.providerServiceCapabilities = { relayer: capabilities, openai: capabilities }
      const h = await startHarness(t, [peer], { verifier: { require: false } })
      ;(h.proxy as any)._node.router = await cappedRouter()
      attest(h, { [peer.peerId]: outcome })
      for (const checked of ['by this request', 'earlier']) {
        const request = new Request(`${h.url}/v1/images/edits`, { method: 'POST', headers: { ...withPolicy({ teeLevel: 'sealed' }), ...pin }, body: editForm(field, 'img-model') })
        const native = Buffer.from(await request.clone().arrayBuffer())
        h.dispatched.length = 0
        const res = await fetch(request)
        const text = await res.text()
        const [status, reason] = served ? [200, /./] : editRefusal
        assert.equal(res.status, status, `${field}, $${lab}, checked ${checked}: ${text}`)
        assert.match(text, reason)
        assert.deepEqual(h.dispatched.map((entry) => [entry.headers['x-antseed-provider'], Buffer.from(entry.body!)]), served ? [['openai', native]] : [])
      }
    }
  })
}

test('a pinned seller planned again with another provider is held to the buyer\'s price limit by that provider\'s price', async (t) => {
  const services = { 'gpt-5': ['openai-chat-completions' as const] }
  const outcome = { sellerConfig: { platform: 'dstack', configJson: JSON.stringify({ seller: { providers: {
    relay: { plugin: 'relayer', baseUrl: RELAY, services: { 'gpt-5': {} } },
    lab: { plugin: 'openai', baseUrl: LAB, services: { 'gpt-5': {} } },
  } } }) } }
  for (const [labPrice, status] of [[50, 502], [5, 200]] as const) {
    const peer = makePeer('c', { input: labPrice, output: labPrice, trust: 50, capabilities: TEE_CAPS })
    // The cheap provider comes first, but only the other one meets the level.
    peer.providers = ['relayer', 'openai']
    peer.providerPricing = { relayer: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } }, ...peer.providerPricing }
    peer.providerServiceApiProtocols = { relayer: { services }, openai: { services } }
    const h = await startHarness(t, [peer], { verifier: { require: false } })
    ;(h.proxy as any)._node.router = await cappedRouter()
    const runs = attest(h, { [peer.peerId]: outcome })
    // The first request learns it from its own check, the second from the verdict that left.
    for (const checked of ['by this request', 'earlier']) {
      const res = await chat(h, { ...withPolicy({ teeLevel: 'sealed' }), 'x-antseed-pin-peer': peer.peerId })
      const body = await res.text()
      assert.equal(res.status, status, `$${labPrice}, checked ${checked}: ${body}`)
      if (status === 502) assert.match(body, /outside your buyer routing policy/)
    }
    assert.deepEqual(runs, [peer.peerId])
    assert.deepEqual(h.dispatched.map((entry) => entry.headers['x-antseed-provider']), status === 200 ? ['openai', 'openai'] : [])
  }
})

test('a seller planned again with another alias takes its place in the policy\'s order, within its price caps', async (t) => {
  const { peer, outcome } = aliasSeller('c', { relayed: 1, lab: 50 })
  const other = makePeer('e', { input: 2, output: 2, trust: 50, capabilities: TEE_CAPS })
  other.providerServiceApiProtocols = { openai: { services: { 'glm-5.3': ['openai-chat-completions'] } } }
  const outcomes = { [peer.peerId]: outcome, [other.peerId]: { sellerConfig: configTo(LAB) } }
  const h = await startHarness(t, [peer, other], { verifier: { require: false } })
  attest(h, outcomes)
  assert.equal((await chat(h, withPolicy({ teeLevel: 'sealed', sort: 'price' }), 'glm-5.3')).status, 200)
  assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [other.peerId])

  // The first request finds the dearer alias by its own check, the second by the verdict that left: both name the same reason.
  const capped = withPolicy({ teeLevel: 'sealed', maxInputUsdPerMillion: 10 })
  for (const pin of [{}, { 'x-antseed-pin-peer': peer.peerId }] as Array<Record<string, string>>) {
    const fresh = await startHarness(t, [peer], { verifier: { require: false } })
    const runs = attest(fresh, outcomes)
    for (const known of [false, true]) {
      const res = await chat(fresh, { ...capped, ...pin }, 'glm-5.3')
      const refused = await teeError(res)
      const expected = 'x-antseed-pin-peer' in pin ? [403, 'peer_not_allowed'] : [502, 'model_not_found']
      assert.deepEqual([res.status, refused.code], expected, `${known ? 'known' : 'first'}: ${refused.message}`)
      assert.doesNotMatch(refused.message, /TEE/)
    }
    assert.deepEqual([runs, fresh.dispatched], [[peer.peerId], []])
  }

  // One above the cap that was never proven to meet the level hides no TEE refusal.
  const unproven = makePeer('f', { input: 50, output: 50, trust: 50, capabilities: TEE_CAPS })
  const relayed = await startHarness(t, [relaySeller, unproven], { verifier: { require: false } })
  attest(relayed, { ...everySeller, [unproven.peerId]: { sellerConfig: configTo(RELAY) } })
  assert.equal((await teeError(await chat(relayed, capped))).code, 'tee_policy_blocked')
})

describe('a refusal reads the same whether this request\'s own checks or earlier ones ruled the sellers out', () => {
  const CAP = { maxInputUsdPerMillion: 10 }
  const NEED_SEED = { 'x-antseed-required-parameters': 'seed' }
  const notAllowed = { type: 'model_not_found', code: 'model_not_found', message: 'No policy-allowed peer currently serves model "glm-5.3".', param: 'model' }
  const seedUnavailable = {
    type: 'required_capability_unavailable', code: 'required_capability_unavailable',
    message: 'No policy-allowed seller for model "glm-5.3" advertises required parameter(s): seed.', param: 'x-antseed-required-parameters',
  }
  const unavailable = { ok: false, verified: false, sellerNodeVerified: false, transient: true, reason: 'timed out' }
  const timedOut = (peer: PeerInfo) => ({
    type: 'peer_verification_failed', code: 'peer_verification_failed',
    message: `Peer ${peer.peerId.slice(0, 12)}... failed required verification (timed out).`,
  })
  /** The alias seller, its approved alias above the price cap. */
  const capped = () => aliasSeller('c', { relayed: 1, lab: 50 })
  /** Another seller of the same model, at `price`. */
  const seller = (seed: string, price: number): PeerInfo => {
    const peer = makePeer(seed, { input: price, output: price, trust: 50, capabilities: TEE_CAPS })
    peer.providerServiceApiProtocols = { openai: { services: { 'glm-5.3': ['openai-chat-completions'] } } }
    return peer
  }
  const withSeed = (peer: PeerInfo, ...serviceIds: string[]): PeerInfo => {
    peer.providerServiceCapabilities = { openai: { services: Object.fromEntries(serviceIds.map((id) => [id, { supportedParameters: ['seed'] }])) } }
    return peer
  }
  async function assertRefusals(
    t: TestContext, sellers: Array<{ peer: PeerInfo; outcome: Record<string, unknown> }>,
    headers: Record<string, string>, expected: [number, Record<string, unknown>],
  ): Promise<void> {
    const h = await startHarness(t, sellers.map(({ peer }) => peer), { verifier: { require: false } })
    const runs = attest(h, Object.fromEntries(sellers.map(({ peer, outcome }) => [peer.peerId, outcome])))
    for (const checked of ['by this request', 'earlier']) {
      const res = await chat(h, headers, 'glm-5.3')
      assert.deepEqual([res.status, await teeError(res)], expected, `checked ${checked}`)
      assert.ok(runs.length > 0)
    }
    assert.deepEqual(h.dispatched, [])
  }
  const sealed = (policy: RoutingPolicy = {}): Record<string, string> => withPolicy({ teeLevel: 'sealed', ...policy })

  test('its approved alias is above the price cap', async (t) => {
    await assertRefusals(t, [capped()], sealed(CAP), [502, notAllowed])
  })

  test('the same, next to a seller below the TEE level, whichever is checked first', async (t) => {
    for (const price of [0.5, 2]) {
      await assertRefusals(t, [capped(), { peer: seller('e', price), outcome: { sellerConfig: configTo(RELAY) } }], sealed(CAP), [502, notAllowed])
    }
  })

  test('the same, next to a seller whose check timed out, whichever is checked first', async (t) => {
    for (const price of [0.5, 2]) {
      const slow = seller('e', price)
      await assertRefusals(t, [capped(), { peer: slow, outcome: unavailable }], sealed(CAP), [502, timedOut(slow)])
    }
  })

  test('its approved alias lacks a required parameter', async (t) => {
    const alias = aliasSeller()
    withSeed(alias.peer, 'glm-5-3')
    await assertRefusals(t, [alias], { ...sealed(), ...NEED_SEED }, [422, seedUnavailable])
    // A seller below the level that has the parameter doesn't make it a TEE refusal.
    for (const price of [0.5, 2]) {
      const relay = { peer: withSeed(seller('e', price), 'glm-5.3'), outcome: { sellerConfig: configTo(RELAY) } }
      await assertRefusals(t, [alias, relay], { ...sealed(), ...NEED_SEED }, [422, seedUnavailable])
    }
  })

  test('its approved alias is above the price cap and speaks another protocol, which the buyer translates', async (t) => {
    const alias = capped()
    for (const cheaper of ['openai-chat-completions', 'anthropic-messages'] as const) {
      alias.peer.providerServiceApiProtocols = { openai: { services: { 'glm-5-3': [cheaper], 'glm-5.3': ['anthropic-messages'] } } }
      await assertRefusals(t, [alias], sealed(CAP), [502, notAllowed])
    }
    // Within the cap it serves, translated.
    const h = await startHarness(t, [alias.peer], { verifier: { require: false } })
    attest(h, { [alias.peer.peerId]: alias.outcome })
    await chat(h, sealed(), 'glm-5.3')
    assert.deepEqual(sentModels(h), ['glm-5.3'])
  })

  test('a timed-out check is what it names, whichever seller below the TEE level is checked after it', async (t) => {
    // Cheapest first, so each order of the two checks is tried.
    for (const [slowPrice, relayPrice] of [[0.5, 2], [2, 0.5]] as const) {
      const slow = seller('e', slowPrice)
      const relay = { peer: seller('f', relayPrice), outcome: { sellerConfig: configTo(RELAY) } }
      await assertRefusals(t, [capped(), { peer: slow, outcome: unavailable }, relay], sealed({ ...CAP, sort: 'price' }), [502, timedOut(slow)])
    }
  })

  test('its approved alias does not offer the requested voice, next to a relay seller, cold or cached', async (t) => {
    for (const price of [0.5, 2]) {
      const alias = aliasSeller('d', { relayed: 1, lab: 2 })
      alias.peer.providerServiceApiProtocols = { openai: { services: { 'glm-5-3': ['openai-audio-speech'], 'glm-5.3': ['openai-audio-speech'] } } }
      alias.peer.providerServiceCapabilities = { openai: { services: { 'glm-5-3': { speech: { voices: ['alloy'] } }, 'glm-5.3': { speech: { voices: ['nova'] } } } } }
      const relay = seller('f', price)
      relay.providerServiceApiProtocols = { openai: { services: { 'glm-5.3': ['openai-audio-speech'] } } }
      relay.providerServiceCapabilities = { openai: { services: { 'glm-5.3': { speech: { voices: ['alloy'] } } } } }
      const h = await startHarness(t, [alias.peer, relay], { verifier: { require: false } })
      attest(h, {
        [alias.peer.peerId]: alias.outcome,
        [relay.peerId]: { sellerConfig: configTo(RELAY) },
      })
      for (const checked of ['by this request', 'earlier']) {
        const res = await fetch(`${h.url}/v1/audio/speech`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...sealed() },
          body: JSON.stringify({ model: 'glm-5.3', input: 'hello', voice: 'alloy' }),
        })
        const body = await teeError(res)
        assert.deepEqual([res.status, body.code, body.available_voices], [400, 'unsupported_voice', ['nova']], `price=${price}, checked ${checked}`)
      }
      assert.deepEqual(h.dispatched, [])
    }
  })

  test('an unrelated peer with inferred protocol support does not suppress unsupported_protocol for a decision-only model', async (t) => {
    const decision = makePeer('e', { input: 1, output: 1, trust: 50, capabilities: TEE_CAPS })
    decision.providers = ['typesafe']
    decision.providerPricing = { typesafe: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } }
    decision.providerServiceApiProtocols = { typesafe: { services: { 'decider-1': ['typesafe-systemone'] } } }
    const unrelated = makePeer('f', { input: 1, output: 1, trust: 50, capabilities: TEE_CAPS })
    unrelated.providers = ['openai']
    unrelated.providerServiceApiProtocols = { openai: { services: { 'other-model': ['openai-chat-completions'] } } }
    const h = await startHarness(t, [decision, unrelated], { verifier: { require: false } })
    const res = await chat(h, {}, 'decider-1')
    const body = await teeError(res)
    assert.deepEqual([res.status, body.code], [400, 'unsupported_protocol'])
    assert.deepEqual(h.dispatched, [])
  })
})

describe('while the first discovery runs, sellers this request\'s own checks rule out are waited past like ones ruled out before', () => {
  const sealed = withPolicy({ teeLevel: 'sealed' })
  const unavailable = { ok: false, verified: false, sellerNodeVerified: false, transient: true, reason: 'timed out' }
  /** Two requests on a buyer that just started: the first checks the sellers itself, the second goes by the verdicts that left. */
  async function eachRequest(t: TestContext, waitMs: number, run: (h: Harness, peers: PeerInfo[], known: boolean) => Promise<void>, outcomes: Record<string, Record<string, unknown>> = everySeller): Promise<void> {
    for (const known of [false, true]) {
      const peers = [relaySeller]
      const h = await startHarness(t, peers, { verifier: { require: false } })
      attest(h, outcomes)
      if (known) await chat(h, sealed)
      startDiscovery(h, { waitMs, peers })
      await run(h, peers, known)
    }
  }

  test('one found in time serves the request', async (t) => {
    await eachRequest(t, 5_000, async (h, peers, known) => {
      setTimeout(() => peers.push(labSeller), 300)
      const res = await chat(h, sealed)
      assert.equal(res.status, 200, `known: ${known}`)
      assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [labSeller.peerId])
    })
  })

  test('one found that is below the level too is checked once, and the wait goes on within its one budget', async (t) => {
    const other = makePeer('f', { input: 2, output: 2, trust: 50, capabilities: TEE_CAPS })
    await eachRequest(t, 1_500, async (h, peers, known) => {
      setTimeout(() => peers.push(other), 200)
      const started = Date.now()
      const res = await chat(h, sealed)
      const elapsed = Date.now() - started
      assert.deepEqual([res.status, (await teeError(res)).code], [503, 'discovery_in_progress'], `known: ${known}`)
      assert.ok(elapsed >= 1_400 && elapsed < 2_600, `took ${elapsed} ms`)
      assert.deepEqual(h.dispatched, [])
    }, { ...everySeller, [other.peerId]: { sellerConfig: configTo(RELAY) } })
  })

  test('with none found it answers that it is still looking, and says that nothing was sent', async (t) => {
    await eachRequest(t, 300, async (h, _peers, known) => {
      const started = Date.now()
      const res = await chat(h, sealed)
      const error = await teeError(res)
      assert.deepEqual([res.status, error.code, error.prompt_sent, res.headers.get('x-antseed-peer-id')], [503, 'discovery_in_progress', false, null], `known: ${known}`)
      assert.ok(Date.now() - started >= 250)
      assert.deepEqual(h.dispatched, [])
    })
  })

  test('once discovery ends without one, the refusal names the TEE level', async (t) => {
    await eachRequest(t, 5_000, async (h, _peers, known) => {
      setTimeout(() => { (h.proxy as any)._initialDiscoveryPending = false }, 300)
      const res = await chat(h, sealed)
      assert.deepEqual([res.status, (await teeError(res)).code], [502, 'tee_policy_blocked'], `known: ${known}`)
    })
  })

  test('a seller whose check could not be completed is asked once, and still named when no other turns up', async (t) => {
    const h = await startHarness(t, [relaySeller], { verifier: { require: false } })
    const runs = attest(h, { [relaySeller.peerId]: unavailable })
    startDiscovery(h, { waitMs: 700, peers: [relaySeller] })
    const res = await chat(h, sealed)
    const error = await teeError(res)
    assert.deepEqual([res.status, error.code], [502, 'peer_verification_failed'])
    assert.match(error.message, /timed out/)
    assert.deepEqual(runs, [relaySeller.peerId])
  })

  test('a request a seller has failed waits for no other', async (t) => {
    const h = await startHarness(t, [labSeller], { verifier: { require: false } })
    attest(h, everySeller)
    ;(h.proxy as any)._dispatchToPeer = async () => ({ done: false, statusCode: 500, responseBody: Buffer.from('{}'), responseHeaders: {}, errorMessage: null })
    startDiscovery(h, { waitMs: 5_000, peers: [labSeller] })
    const started = Date.now()
    assert.equal((await chat(h, sealed)).status, 500)
    assert.ok(Date.now() - started < 3_000)
  })

  test('a seller discovered right before discovery finishes during cold verification still serves the request', async (t) => {
    const peers = [relaySeller]
    const h = await startHarness(t, peers, { verifier: { require: false } })
    startDiscovery(h, { waitMs: 5_000, peers })
    ;(h.proxy as any)._runVerifier = async (peer: PeerInfo) => {
      if (peer.peerId === relaySeller.peerId) {
        // Discovery adds the qualifying seller and completes while the cold relay check is in flight.
        peers.push(labSeller)
        ;(h.proxy as any)._initialDiscoveryPending = false
        return { ok: true, verified: true, sellerNodeVerified: true, sdk: 'antseed-verifier', claims: claimsFor(configTo(RELAY)), sellerConfig: configTo(RELAY), channelBinding: h.binding.current }
      }
      return { ok: true, verified: true, sellerNodeVerified: true, sdk: 'antseed-verifier', claims: claimsFor(configTo(LAB)), sellerConfig: configTo(LAB), channelBinding: h.binding.current }
    }
    const res = await chat(h, sealed)
    assert.equal(res.status, 200)
    assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [labSeller.peerId])
  })
})

test('a cached qualifying seller outside a strict route does not suppress tee_policy_blocked for the in-route seller', async (t) => {
  const outside = makePeer('c', { input: 5, output: 5, trust: 50, capabilities: TEE_CAPS })
  const h = await startHarness(t, [relaySeller, outside], { verifier: { require: false } })
  attest(h, { ...everySeller, [outside.peerId]: { sellerConfig: configTo(LAB) } })
  const headers = withPolicy({ teeLevel: 'sealed', modelRoutes: { 'gpt-5': { peerIds: [relaySeller.peerId], strict: true } } })
  // Cold request (outside not checked yet) and cached request (outside already proven Sealed) must agree.
  assert.equal((await teeError(await chat(h, headers))).code, 'tee_policy_blocked')
  ;(h.proxy as any)._checkTeeSellers([outside])
  await new Promise((resolve) => setTimeout(resolve, 20))
  const cached = await teeError(await chat(h, headers))
  assert.deepEqual([cached.code, cached.availableTier], ['tee_policy_blocked', 'none'])
  assert.deepEqual(h.dispatched, [])

  // Even when the outside cached Sealed seller fails an early check (missing required parameter), the strict-route TEE refusal stays intact.
  const inRoute = makePeer('d', { input: 1, output: 1, trust: 50, capabilities: TEE_CAPS })
  inRoute.providerServiceCapabilities = { openai: { services: { 'gpt-5': { supportedParameters: ['seed'] } } } }
  const outMissingSeed = makePeer('c', { input: 5, output: 5, trust: 50, capabilities: TEE_CAPS })
  const h2 = await startHarness(t, [inRoute, outMissingSeed], { verifier: { require: false } })
  attest(h2, { [inRoute.peerId]: { sellerConfig: configTo(RELAY) }, [outMissingSeed.peerId]: { sellerConfig: configTo(LAB) } })
  const seedHeaders = {
    ...withPolicy({ teeLevel: 'sealed', modelRoutes: { 'gpt-5': { peerIds: [inRoute.peerId], strict: true } } }),
    'x-antseed-required-parameters': 'seed',
  }
  const coldSeed = await chat(h2, seedHeaders)
  assert.deepEqual([coldSeed.status, (await teeError(coldSeed)).code], [502, 'tee_policy_blocked'])
  ;(h2.proxy as any)._checkTeeSellers([outMissingSeed])
  await new Promise((resolve) => setTimeout(resolve, 20))
  const cachedSeed = await chat(h2, seedHeaders)
  assert.deepEqual([cachedSeed.status, (await teeError(cachedSeed)).code], [502, 'tee_policy_blocked'])
  assert.deepEqual(h2.dispatched, [])
})

test('a seller outside a strict model route is never offered as the lower tier available', async (t) => {
  const outside = makePeer('c', { input: 5, output: 5, trust: 50, capabilities: TEE_CAPS })
  const h = await startHarness(t, [relaySeller, outside], { verifier: { require: false } })
  attest(h, { ...everySeller, [outside.peerId]: { sellerConfig: configTo(LAB) } })
  ;(h.proxy as any)._checkTeeSellers([relaySeller, outside])
  await new Promise((resolve) => setTimeout(resolve, 20))
  const strict = (strictRoute: boolean): Record<string, string> =>
    withPolicy({ teeLevel: 'private', modelRoutes: { 'gpt-5': { peerIds: [relaySeller.peerId], strict: strictRoute } } })
  const blocked = await teeError(await chat(h, strict(true)))
  assert.deepEqual([blocked.code, blocked.availableTier, blocked.upstreams], ['tee_policy_blocked', 'none', ['api.together.xyz']])
  // A route that only sets the order leaves the other seller usable, so there it is the nearest one.
  assert.equal((await teeError(await chat(h, strict(false)))).availableTier, 'sealed')
  const preview = await (await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, { headers: strict(true) })).json() as { candidates: Array<{ peerId: string; reasons: string[] }> }
  assert.ok(preview.candidates.find((entry) => entry.peerId === outside.peerId)?.reasons.includes('not in strict route for this model'))
})

test('routers are listed under a named level only while proven to meet it, past the age a request would trust', async (t) => {
  const router = { ...makeRoutingPeer('f'), capabilities: TEE_CAPS }
  const h = await startHarness(t, [labSeller, router], { modelRoutingClient: routerClient(labSeller) as any, verifier: { require: false } })
  let config = LAB
  ;(h.proxy as any)._runVerifier = async () => ({
    ok: true, verified: true, sellerNodeVerified: true, sdk: 'antseed-verifier', claims: claimsFor(configTo(config)),
    sellerConfig: configTo(config), channelBinding: h.binding.current,
  })
  let ahead = 0
  ;(h.proxy as any)._teeVerification.now = () => Date.now() + ahead
  const listed = async (policy: RoutingPolicy): Promise<string[]> => {
    const body = await (await fetch(`${h.url}/v1/models?type=router`, { headers: withPolicy(policy) })).json() as { data: Array<{ id: string }> }
    return body.data.map((entry) => entry.id)
  }
  const check = async (): Promise<void> => {
    ;(h.proxy as any)._checkTeeSellers([labSeller, router])
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  // Not checked yet: only `requireTee`, which never promised proof, lists it.
  assert.deepEqual([await listed({ teeLevel: 'sealed' }), await listed({ requireTee: true }), await listed({})], [[], ['alpha-route'], ['alpha-route']])
  await check()
  assert.deepEqual([await listed({ teeLevel: 'sealed' }), await listed({ teeLevel: 'private' })], [['alpha-route'], []])
  // Past the age a request trusts, the last verdict still decides the list, for better or worse.
  ahead = TEE_MAX_AGE_MS + 1
  assert.deepEqual([await listed({ teeLevel: 'sealed' }), await listed({ teeLevel: 'private' })], [['alpha-route'], []])
  ahead = 25 * 60 * 60 * 1_000
  assert.deepEqual(await listed({ teeLevel: 'sealed' }), [])
  config = RELAY
  await check()
  ahead += TEE_MAX_AGE_MS + 1
  assert.deepEqual([await listed({ teeLevel: 'sealed' }), await listed({ requireTee: true })], [[], []])
})

test('lists under a named level hold only sellers proven to meet it, and previews say what each earns', async (t) => {
  const h = await startHarness(t, [labSeller, relaySeller, enclaveSeller, cheap], { verifier: { require: false } })
  attest(h, everySeller)
  const listed = async (policy: RoutingPolicy): Promise<string[]> => {
    const body = await (await fetch(`${h.url}/v1/models`, { headers: withPolicy(policy) })).json() as { data: Array<{ peers: Array<{ peerId: string }> }> }
    return body.data.flatMap((model) => model.peers.map((peer) => peer.peerId)).sort()
  }
  assert.deepEqual(await listed({ teeLevel: 'sealed' }), [])
  ;(h.proxy as any)._checkTeeSellers([labSeller, relaySeller, enclaveSeller])
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(await listed({ teeLevel: 'sealed' }), [labSeller.peerId, enclaveSeller.peerId])
  assert.deepEqual(await listed({ requireTee: true }), [labSeller.peerId, enclaveSeller.peerId])
  assert.deepEqual(await listed({ teeLevel: 'private' }), [enclaveSeller.peerId])

  const preview = await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, { headers: withPolicy({ teeLevel: 'private' }) })
  const { candidates } = await preview.json() as { candidates: Array<{ peerId: string; eligible: boolean; reasons: string[]; teeOnly?: boolean; teeTier?: string; teeUpstreams?: string[] }> }
  const byId = new Map(candidates.map((candidate) => [candidate.peerId, candidate]))
  assert.deepEqual([byId.get(relaySeller.peerId)?.teeTier, byId.get(relaySeller.peerId)?.teeUpstreams, byId.get(relaySeller.peerId)?.eligible], ['none', ['api.together.xyz'], false])
  assert.deepEqual(byId.get(labSeller.peerId)?.reasons, ['Sealed (TEE) only (api.openai.com); Private (TEE) requires end-to-end confidential inference'])
  assert.deepEqual([byId.get(enclaveSeller.peerId)?.teeTier, byId.get(enclaveSeller.peerId)?.eligible], ['private', true])
  assert.equal(byId.get(cheap.peerId)?.teeTier, undefined)
  // Only the level keeps the sealed seller out; one a price cap rules out too would not answer under Sealed either.
  assert.equal(byId.get(labSeller.peerId)?.teeOnly, true)
  assert.equal(byId.get(enclaveSeller.peerId)?.teeOnly, undefined)
  const capped = await (await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, { headers: withPolicy({ teeLevel: 'private', maxInputUsdPerMillion: 4 }) })).json() as { candidates: Array<{ peerId: string; teeOnly?: boolean }> }
  assert.equal(capped.candidates.find((candidate) => candidate.peerId === labSeller.peerId)?.teeOnly, undefined)

  const peers = await (await fetch(`${h.url}/_antseed/peers`)).json() as { peers: Array<{ peerId: string; teeTier?: string }> }
  assert.equal(peers.peers.find((peer) => peer.peerId === labSeller.peerId)?.teeTier, 'sealed')
})

test('a cached input price below the TEE level asked for costs the seller that meets it no trust', async (t) => {
  const sealed = makePeer('c', { input: 5, output: 5, trust: 90, cached: 0.5, capabilities: TEE_CAPS })
  const enclave = makePeer('e', { input: 7, output: 7, trust: 80, capabilities: TEE_CAPS })
  const asked = withPolicy({ teeLevel: 'private' })
  const start = async () => {
    const h = await startHarness(t, [sealed, enclave], { verifier: { require: false }, routingPreferences: prefs60 })
    attest(h, everySeller)
    return h
  }
  const answered = async (h: Harness) => {
    const res = await chat(h, asked)
    assert.equal(res.status, 200, await res.text())
    assert.deepEqual(h.dispatched.map(({ peerId }) => peerId), [enclave.peerId])
  }
  // Nobody checked yet: the request's own check is what finds the cheaper one below the level.
  await answered(await start())
  const h = await start()
  ;(h.proxy as any)._checkTeeSellers([sealed, enclave])
  await new Promise((resolve) => setTimeout(resolve, 20))
  const { candidates } = await (await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, { headers: asked })).json() as { candidates: Array<{ peerId: string; eligible: boolean; reasons: string[] }> }
  assert.deepEqual(candidates.map(({ peerId, eligible, reasons }) => [peerId, eligible, eligible ? [] : reasons]), [
    [enclave.peerId, true, []],
    [sealed.peerId, false, ['Sealed (TEE) only (api.openai.com); Private (TEE) requires end-to-end confidential inference']],
  ])
  await answered(h)
  // Where both may answer, the one without a cached price still loses trust to the other.
  assert.equal((await chat(h, { ...withPolicy({ teeLevel: 'sealed' }), 'x-antseed-prefer-peer': enclave.peerId })).status, 200)
  assert.equal(h.dispatched.at(-1)!.peerId, sealed.peerId)
})

test('a cached input price costs the other sellers no trust when its own seller may not take the request', async (t) => {
  const plain = makePeer('e', { input: 3, output: 3, trust: 80 })
  const rival = (trust: number) => makePeer('c', { input: 5, output: 5, trust, cached: 0.5 })
  const peerOf = async (h: Harness, headers: Record<string, string> = {}) => ((await chat(h, headers)).status === 200 ? h.dispatched.at(-1)!.peerId : 'refused')
  const start = (trust: number, prefs: object = {}) => startHarness(t, [rival(trust), plain], { routingPreferences: { ...prefs60, ...prefs } })
  // It may: then the price counts, and only its seller is left over the minimum.
  assert.equal(await peerOf(await start(90)), rival(90).peerId)
  const blockedPeerIds = [rival(90).peerId]
  const served = {
    'below the buyer\'s minimum': await peerOf(await start(50)),
    'below the buyer\'s minimum, under a policy': await peerOf(await start(50), withPolicy({})),
    'on the buyer\'s block list': await peerOf(await start(90, { blockedPeerIds })),
    'over the price cap': await peerOf(await start(90), withPolicy({ maxInputUsdPerMillion: 4 })),
    'blocked by the policy': await peerOf(await start(90), withPolicy({ blockedPeerIds })),
    'outside the strict route': await peerOf(await start(90), withPolicy({ modelRoutes: { 'gpt-5': { peerIds: [plain.peerId], strict: true } } })),
  }
  assert.deepEqual(served, Object.fromEntries(Object.keys(served).map((why) => [why, plain.peerId])))
})

/** Sends one Private request that `failing` answers with `statusCode`; returns the client's status and every seller asked, in order. */
async function askPastFailure(t: TestContext, statusCode: number, failing: PeerInfo, sealed: PeerInfo, hidden: PeerInfo[], ask: typeof chat): Promise<[number, string[]]> {
  const h = await startHarness(t, [failing, sealed, ...hidden], { verifier: { require: false }, routingPreferences: prefs60 })
  attest(h, { [sealed.peerId]: everySeller[labSeller.peerId]!, ...Object.fromEntries([failing, ...hidden].map((peer) => [peer.peerId, enclaveOutcome])) })
  const tried: string[] = []
  const answer = (h.proxy as any)._node.sendRequest
  ;(h.proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    tried.push(peer.peerId)
    return peer.peerId === failing.peerId
      ? { requestId: request.requestId, statusCode, headers: { 'content-type': 'application/json', 'retry-after': '60' }, body: Buffer.from('{"error":{"message":"busy"}}') }
      : answer(peer, request)
  }
  const res = await ask(h, withPolicy({ teeLevel: 'private', sort: 'price' }))
  await res.text()
  return [res.status, tried]
}

for (const statusCode of [503, 500, 429]) {
  const [failing, sealed, hidden] = [['a', 0, 95], ['c', 5, 90], ['e', 7, 80]].map(([id, usd, trust]) => makePeer(id as string, {
    input: usd as number, output: usd as number, trust: trust as number, capabilities: TEE_CAPS, ...(id === 'c' ? { cached: 0.5 } : {}),
  })) as [PeerInfo, PeerInfo, PeerInfo]

  test(`a seller hidden by the cached price of one below the level is still tried after another failed with ${statusCode}, which is not asked again`, async (t) => {
    assert.deepEqual(await askPastFailure(t, statusCode, failing, sealed, [hidden], chat), [200, [failing.peerId, hidden.peerId]])
  })

  test(`a seller that failed with ${statusCode} is asked once when the only other one is below the level`, async (t) => {
    assert.deepEqual(await askPastFailure(t, statusCode, failing, sealed, [], chat), [statusCode, [failing.peerId]])
  })

  test(`an image generation that failed with ${statusCode} is not sent to its seller again when the only other one is below the level`, async (t) => {
    const [first, below] = [makeImagePeer('a', 0.01, 0), makeImagePeer('c', 0.04, 0)].map((peer) => ({ ...peer, capabilities: TEE_CAPS })) as [PeerInfo, PeerInfo]
    assert.deepEqual(await askPastFailure(t, statusCode, first, below, [], draw), [statusCode, [first.peerId]])
  })
}

const trusted80 = makePeer('e', { input: 7, output: 7, trust: 80, capabilities: TEE_CAPS })
const askPrivate = async (h: Harness, policy: RoutingPolicy = {}) => {
  const res = await chat(h, withPolicy({ teeLevel: 'private', ...policy }))
  assert.equal(res.status, 200, await res.text())
  return h.dispatched.at(-1)!.peerId
}

test('the first Private request finds the seller that a cheaper Sealed offer\'s cached price hid, as the next one does', async (t) => {
  // The other seller is Private too, but over the cap: what its check shows brings the hidden one back.
  const { peer, outcome } = twoTierSeller(['anthropic', 'openai'], { anthropic: [1, 1, 0.5], openai: [12, 12] }, 90)
  const h = await startHarness(t, [peer, trusted80], { verifier: { require: false }, routingPreferences: prefs60 })
  const checked = attest(h, { [peer.peerId]: outcome, [trusted80.peerId]: enclaveOutcome })
  for (const when of ['first', 'next']) assert.equal(await askPrivate(h, { maxInputUsdPerMillion: 9 }), trusted80.peerId, when)
  assert.deepEqual(checked, [peer.peerId, trusted80.peerId])
})

test('a seller whose check could not be completed costs no other one its trust with a cached price', async (t) => {
  const unavailable = { ok: false, verified: false, sellerNodeVerified: false, transient: true, reason: 'timed out' }
  const cached = makePeer('c', { input: 5, output: 5, cached: 0.5, trust: 90, capabilities: TEE_CAPS })
  const h = await startHarness(t, [cached, trusted80], { verifier: { require: false }, routingPreferences: prefs60 })
  const checked = attest(h, { [cached.peerId]: unavailable, [trusted80.peerId]: enclaveOutcome })
  assert.equal(await askPrivate(h), trusted80.peerId)
  // The seller that could not be checked is not checked again for the same request.
  assert.deepEqual(checked, [cached.peerId, trusted80.peerId])

  // With no other seller that can serve, the check that failed is still the reason.
  const alone = await startHarness(t, [cached, { ...trusted80, onChainReputationScore: 50 }], { verifier: { require: false }, routingPreferences: prefs60 })
  attest(alone, { [cached.peerId]: unavailable, [trusted80.peerId]: enclaveOutcome })
  assert.equal((await teeError(await chat(alone, withPolicy({ teeLevel: 'private' })))).code, 'peer_verification_failed')
  assert.deepEqual(alone.dispatched, [])
})

test('a Sealed seller below the trust minimum hides no Private one, checked or not, and the preview names both its reasons', async (t) => {
  const weak = makePeer('c', { input: 5, output: 5, trust: 50, cached: 0.5, capabilities: TEE_CAPS })
  const h = await startHarness(t, [weak, trusted80], { verifier: { require: false }, routingPreferences: prefs60 })
  attest(h, everySeller)
  assert.equal(await askPrivate(h), trusted80.peerId)
  ;(h.proxy as any)._checkTeeSellers([weak])
  await new Promise((resolve) => setTimeout(resolve, 20))
  const { candidates } = await (await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, { headers: withPolicy({ teeLevel: 'private' }) })).json() as { candidates: Array<{ peerId: string; eligible: boolean; reasons: string[] }> }
  assert.equal(candidates.find(({ peerId }) => peerId === trusted80.peerId)!.eligible, true)
  assert.deepEqual(candidates.find(({ peerId }) => peerId === weak.peerId)!.reasons, [
    'Sealed (TEE) only (api.openai.com); Private (TEE) requires end-to-end confidential inference', 'buyer config: trust 50 below 60',
  ])
  assert.equal(await askPrivate(h), trusted80.peerId)
})

test('a routing service still gets the only Private seller when a Sealed one lists a cached input price', async (t) => {
  const router = { ...makeRoutingPeer('f'), capabilities: TEE_CAPS }
  const enclave = trusted80
  for (const cached of [undefined, 0.5]) {
    const sealed = makePeer('c', { input: 5, output: 5, trust: 90, capabilities: TEE_CAPS, ...(cached !== undefined ? { cached } : {}) })
    const contexts: Array<{ candidates: Array<{ peerId?: string }> }> = []
    const h = await startHarness(t, [sealed, enclave, router], { modelRoutingClient: routerClient(enclave, contexts) as any, verifier: { require: false }, routingPreferences: prefs60 })
    attest(h, { ...everySeller, [router.peerId]: enclaveOutcome })
    ;(h.proxy as any)._checkTeeSellers([sealed, enclave, router])
    await new Promise((resolve) => setTimeout(resolve, 20))
    const res = await chat(h, withPolicy({ teeLevel: 'private' }), `${router.peerId}@alpha-route`)
    assert.equal(res.status, 200, await res.text())
    assert.deepEqual(contexts.map(({ candidates }) => candidates.map(({ peerId }) => peerId)), [[enclave.peerId]])
    assert.deepEqual(h.dispatched.map(({ peerId }) => peerId), [router.peerId, enclave.peerId])
  }
})

test('a Private seller the routing service cannot rank takes no trust from the one it can', async (t) => {
  const router = { ...makeRoutingPeer('f'), capabilities: TEE_CAPS }
  const enclave = trusted80
  const limit = { inputUsdPerMillion: 9, cachedInputUsdPerMillion: 9, outputUsdPerMillion: 9 }
  const rival = makePeer('c', { input: 12, output: 12, cached: 0.5, trust: 90, capabilities: TEE_CAPS })
  const unlisted = { ...rival, providerServiceApiProtocols: { openai: { services: { 'other-model': ['openai-chat-completions'] } } } } as PeerInfo
  const served: Record<string, unknown> = {}
  for (const [why, other, maxPricing] of [['over its price limit', rival, limit], ['with a model it does not list', unlisted, undefined]] as const) {
    const client = { ...routerClient(enclave), listModels: async () => [{ id: 'gpt-5', ...(maxPricing ? { maxPricing } : {}) }] }
    const h = await startHarness(t, [other, enclave, router], { modelRoutingClient: client as any, verifier: { require: false }, routingPreferences: prefs60 })
    attest(h, { [other.peerId]: enclaveOutcome, [enclave.peerId]: enclaveOutcome, [router.peerId]: enclaveOutcome })
    ;(h.proxy as any)._checkTeeSellers([other, enclave, router])
    await new Promise((resolve) => setTimeout(resolve, 20))
    const res = await chat(h, withPolicy({ teeLevel: 'private' }), `${router.peerId}@alpha-route`)
    served[why] = [res.status, h.dispatched.map(({ peerId }) => peerId)]
  }
  const routed = [200, [router.peerId, enclave.peerId]]
  assert.deepEqual(served, { 'over its price limit': routed, 'with a model it does not list': routed })
})

test('a seller still to be checked for its TEE level takes no trust from the one a routing service can use', async (t) => {
  const router = { ...makeRoutingPeer('f'), capabilities: TEE_CAPS }
  const enclave = trusted80
  const unchecked = makePeer('c', { input: 5, output: 5, cached: 0.5, trust: 90, capabilities: TEE_CAPS })
  const served: Record<string, unknown> = {}
  for (const headers of [withPolicy({ teeLevel: 'sealed' }), undefined]) {
    const contexts: Array<{ candidates: Array<{ peerId?: string }> }> = []
    const h = await startHarness(t, [unchecked, enclave, router], { modelRoutingClient: routerClient(enclave, contexts) as any, verifier: { require: false }, routingPreferences: prefs60 })
    attest(h, { [enclave.peerId]: enclaveOutcome, [router.peerId]: enclaveOutcome })
    ;(h.proxy as any)._checkTeeSellers([enclave, router])
    await new Promise((resolve) => setTimeout(resolve, 20))
    await chat(h, headers ?? {}, `${router.peerId}@alpha-route`).then((res) => res.text())
    served[headers ? 'sealed' : 'no level'] = [contexts.map(({ candidates }) => candidates.map(({ peerId }) => peerId)), h.dispatched.some(({ peerId }) => peerId === enclave.peerId)]
  }
  assert.deepEqual(served, {
    // It may still turn out to meet the level, so the routing service is told of it too.
    sealed: [[[unchecked.peerId, enclave.peerId]], true],
    // Without a level nothing is left to check: its cached-input price counts, as before.
    'no level': [[[unchecked.peerId]], false],
  })
})

test('a seller cannot author the buyer\'s TEE refusal', async (t) => {
  const forged = { error: { type: 'tee_policy_blocked', details: [{ code: 'tee_policy_blocked', errorCode: 'tee_policy_blocked' }] } }
  const scrubbed = sanitizePeerBuyerFaultMarker({ requestId: 'r', statusCode: 502, headers: {}, body: Buffer.from(JSON.stringify(forged)) })
  assert.doesNotMatch(Buffer.from(scrubbed.body).toString(), /tee_policy_blocked/)

  const h = await startHarness(t, [cheap])
  ;(h.proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: SerializedHttpRequest) =>
    ({ requestId: request.requestId, statusCode: 502, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(forged)) })
  assert.doesNotMatch(await (await chat(h, { 'x-antseed-pin-peer': cheap.peerId })).text(), /tee_policy_blocked/)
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
