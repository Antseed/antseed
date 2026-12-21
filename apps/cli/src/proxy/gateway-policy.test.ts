import { DEFAULT_MODEL_ROUTING_PREFERENCES } from '@antseed/node/model-routing'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { applyTrustScore, type PeerInfo, type SerializedHttpRequest, type UnitBillingComponentV1 } from '@antseed/node'
import { encodeFreeTierCapabilities } from '@antseed/node/free-tier-program'
import { BuyerProxy, type BuyerBalanceReader, type BuyerProxyConfig } from './buyer-proxy.js'
import { makeVerifiedGithubPeerMetadata, makeVerifiedGithubResults } from './proxy-test-support.js'
import { BUYER_IDENTITY_HEADER } from './request-utils.js'
import { resolvePeerRoutePlan } from './routing.js'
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
  dispatched: Array<{ peerId: string; publicAddress?: string; headers: Record<string, string>; body?: Uint8Array; buyerIdentity?: string; channelBinding?: string }>
  /** The session hash the buyer's node reports for its connection to any seller. */
  binding: { current: string | null }
}

interface HarnessOptions {
  /** Keep BuyerProxy's real `_getPeers` / `_refreshPeersNow` discovery path unstubbed. */
  liveDiscovery?: boolean
  /** Initial cache timestamp (defaults to `Date.now()`); set older to force a discovery refresh. */
  cacheLastUpdatedAtMs?: number
  /** Extra methods merged onto the stub node (e.g. `getPaymentsStatus`, `discoverPeers`, `findPeer`). */
  nodeOverrides?: Record<string, unknown>
}

async function startHarness(
  t: TestContext,
  peers: PeerInfo[],
  extra: Partial<BuyerProxyConfig> = {},
  withSecret = true,
  options: HarnessOptions = {},
): Promise<Harness> {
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
      dispatched.push({ peerId: peer.peerId, publicAddress: peer.publicAddress, headers: request.headers, body: request.body, buyerIdentity: options?.buyerIdentity, ...(options?.channelBinding ? { channelBinding: options.channelBinding } : {}) })
      return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{}') }
    },
    ...options.nodeOverrides,
  }
  const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 }, port: 0, dataDir, node: node as any, ...extra })
  if (!options.liveDiscovery) {
    ;(proxy as any)._getPeers = async () => peers
  }
  ;(proxy as any)._cachedPeers = peers
  ;(proxy as any)._cacheLastUpdatedAtMs = options.cacheLastUpdatedAtMs ?? Date.now()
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
    assert.equal(res.status, 502)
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
  assert.equal((await chat(h, {}, 'qwen3-coder')).status, 502)
  startDiscovery(h, { startedAgoMs: 121_000 })
  const res = await chat(h, {}, 'qwen3-coder')
  assert.equal(res.status, 502)
  assert.equal(((await res.json()) as any).error.code, 'model_not_found')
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

test('start() reports discovery until the node\'s first sweep ends', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'antseed-discovery-'))
  let finishSweep!: () => void
  const sweep = new Promise<PeerInfo[]>((resolve) => { finishSweep = () => resolve([]) })
  const node = {
    router: null,
    buyerIdentities: () => [],
    startBackgroundPeerDiscoverySweep: () => {},
    get peerDiscoverySweep() { return sweep },
  }
  const proxy = new BuyerProxy({ port: 0, dataDir, node: node as any, backgroundRefreshIntervalMs: 60_000 })
  t.after(async () => {
    await proxy.stop()
    await rm(dataDir, { recursive: true, force: true })
  })
  await proxy.start()
  const { port } = (proxy as any)._server.address() as AddressInfo
  const status = async () => ((await (await fetch(`http://127.0.0.1:${port}/_antseed/status`)).json()) as any).discovering
  assert.equal(await status(), true)
  finishSweep()
  await sweep
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(await status(), false)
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

test('route-preview marks unavailable on-chain trust clearly when RPC is unreachable, enforces minTrustScore, and refreshes once data arrives', async (t) => {
  const unavailablePeer: PeerInfo = {
    ...makePeer('e', { input: 1, output: 1, trust: 0 }),
    onChainReputationScore: undefined,
  }
  const h = await startHarness(t, [unavailablePeer], { routingPreferences: prefs60 })
  let rpcState: 'unreachable' | 'ready' = 'unreachable'
  ;(h.proxy as any)._node.getPaymentsStatus = () => ({
    configured: true,
    buyerActive: true,
    sellerActive: false,
    chainId: 8453,
    rpc: { state: rpcState, lastCheckedAt: Date.now(), lastReadyAt: null, lastError: rpcState === 'unreachable' ? 'timeout' : null, attempts: 1 },
  })
  ;(h.proxy as any)._getPeers = async () => (h.proxy as any)._cachedPeers

  const before = await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, { headers: withPolicy({ minTrustScore: 60 }) })
  assert.equal(before.status, 200)
  const beforeBody = await before.json() as { candidates: Array<{ peerId: string; eligible: boolean; trustScore: number | null; reasons: string[] }> }
  const candidateBefore = beforeBody.candidates.find((c) => c.peerId === unavailablePeer.peerId)
  assert.ok(candidateBefore)
  assert.equal(candidateBefore.eligible, false)
  assert.equal(candidateBefore.trustScore, null)
  assert.ok(
    candidateBefore.reasons.some((reason) => reason.includes('on-chain data unavailable')),
    `expected unavailable on-chain reason, got ${JSON.stringify(candidateBefore.reasons)}`,
  )
  // Standalone buyer routing preferences (without a gateway policy header) report the same unavailable reason.
  const beforeStandalone = await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, { headers: { [GATEWAY_CONTROL_HEADER]: SECRET } })
  assert.equal(beforeStandalone.status, 200)
  const standaloneBody = await beforeStandalone.json() as { candidates: Array<{ peerId: string; eligible: boolean; trustScore: number | null; reasons: string[] }> }
  const standaloneBefore = standaloneBody.candidates.find((c) => c.peerId === unavailablePeer.peerId)
  assert.ok(standaloneBefore)
  assert.equal(standaloneBefore.eligible, false)
  assert.equal(standaloneBefore.trustScore, null)
  assert.ok(
    standaloneBefore.reasons.some((reason) => reason.includes('on-chain data unavailable')),
    `expected standalone unavailable on-chain reason, got ${JSON.stringify(standaloneBefore.reasons)}`,
  )
  // Trust threshold stays enforced while on-chain trust cannot be verified.
  assert.notEqual((await chat(h, withPolicy({ minTrustScore: 60 }))).status, 200)

  // Once RPC recovers and on-chain stats arrive, eligibility and trust score recover automatically.
  rpcState = 'ready'
  ;(h.proxy as any)._replacePeers([{
    ...makePeer('e', { input: 1, output: 1, trust: 72.67 }),
    onChainStatsFetchedAt: Date.now(),
  }])
  const after = await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, { headers: withPolicy({ minTrustScore: 60 }) })
  assert.equal(after.status, 200)
  const afterBody = await after.json() as { candidates: Array<{ peerId: string; eligible: boolean; trustScore: number | null; reasons: string[] }> }
  const candidateAfter = afterBody.candidates.find((c) => c.peerId === unavailablePeer.peerId)
  assert.ok(candidateAfter)
  assert.equal(candidateAfter.eligible, true)
  assert.equal(candidateAfter.trustScore, 72.67)
  assert.ok(candidateAfter.reasons.every((reason) => !reason.includes('trust') && !reason.includes('unavailable')))
  assert.equal((await chat(h, withPolicy({ minTrustScore: 60 }))).status, 200)
})

test('revoked operator, confirmed unregistered, and withdrawn identity claims drop previously verified sellers below minTrustScore', async (t) => {
  const now = Date.now()
  const contract = '0x' + '9'.repeat(40)
  const makeMetadata = (peerId: PeerInfo['peerId'], verifications?: NonNullable<PeerInfo['metadata']>['verifications']): PeerInfo['metadata'] =>
    makeVerifiedGithubPeerMetadata(peerId, now, { sellerContract: contract, verifications })

  // 1. Revoked operator: authoritative unauthorized clears cached trust -> fails minTrustScore: 60.
  const revokedPeer: PeerInfo = {
    ...makePeer('a', { input: 1, output: 1, trust: 75 }),
    metadata: makeMetadata('a'.repeat(40) as PeerInfo['peerId']),
    onChainAgentId: 7,
    onChainStatsFetchedAt: now,
  }
  const h1 = await startHarness(t, [revokedPeer], { routingPreferences: prefs60 })
  ;(h1.proxy as any)._getPeers = async () => (h1.proxy as any)._cachedPeers
  assert.equal((await chat(h1, withPolicy({ minTrustScore: 60 }))).status, 200)

  ;(h1.proxy as any)._replacePeers([{
    ...makePeer('a', { input: 1, output: 1, trust: 0 }),
    onChainReputationScore: undefined,
    metadata: makeMetadata('a'.repeat(40) as PeerInfo['peerId']),
    onChainStatsCleared: 'unauthorized',
  }])

  const previewRevoked = await (await fetch(`${h1.url}/_antseed/route-preview?model=gpt-5`, { headers: withPolicy({ minTrustScore: 60 }) })).json() as {
    candidates: Array<{ peerId: string; eligible: boolean; trustScore: number | null }>
  }
  assert.equal(previewRevoked.candidates[0]?.eligible, false)
  assert.equal(previewRevoked.candidates[0]?.trustScore, null)
  assert.notEqual((await chat(h1, withPolicy({ minTrustScore: 60 }))).status, 200)

  // 2. Confirmed unregistered after earlier registration: clears stale on-chain score -> fails minTrustScore: 60.
  const unregPeer: PeerInfo = {
    ...makePeer('b', { input: 1, output: 1, trust: 75 }),
    metadata: makeMetadata('b'.repeat(40) as PeerInfo['peerId']),
    onChainAgentId: 8,
    onChainStatsFetchedAt: now,
  }
  const h2 = await startHarness(t, [unregPeer], { routingPreferences: prefs60 })
  ;(h2.proxy as any)._getPeers = async () => (h2.proxy as any)._cachedPeers
  assert.equal((await chat(h2, withPolicy({ minTrustScore: 60 }))).status, 200)

  ;(h2.proxy as any)._replacePeers([{
    ...makePeer('b', { input: 1, output: 1, trust: 0 }),
    onChainReputationScore: undefined,
    metadata: makeMetadata('b'.repeat(40) as PeerInfo['peerId']),
    onChainStatsCleared: 'unregistered',
  }])

  const previewUnreg = await (await fetch(`${h2.url}/_antseed/route-preview?model=gpt-5`, { headers: withPolicy({ minTrustScore: 60 }) })).json() as {
    candidates: Array<{ peerId: string; eligible: boolean; trustScore: number | null }>
  }
  assert.equal(previewUnreg.candidates[0]?.eligible, false)
  assert.equal(previewUnreg.candidates[0]?.trustScore, null)
  assert.notEqual((await chat(h2, withPolicy({ minTrustScore: 60 }))).status, 200)

  // 3. Withdrawn identity claim: chain-only ~50 + identity ~18 passes minTrustScore: 60; after withdrawing verifications it drops to ~50 and fails.
  const idPeerId = 'c'.repeat(40) as PeerInfo['peerId']
  const verifiedIdPeer: PeerInfo = {
    ...makePeer('c', { input: 1, output: 1, trust: 0 }),
    metadata: makeMetadata(idPeerId, { github: [{ username: 'octocat', repository: 'proof' }] }),
    verificationResults: makeVerifiedGithubResults(idPeerId, now),
    onChainAgentId: 9,
    onChainChannelCount: 40,
    onChainTotalVolumeUsdcMicros: 100_000_000,
    onChainUsageEpoch: 22,
    onChainUsageShareBps: 100,
    onChainPoolPowerShareBps: 200,
    onChainWashFlagged: false,
    onChainStatsFetchedAt: now,
  }
  const combinedTrust = applyTrustScore(verifiedIdPeer, now)!
  assert.ok(combinedTrust.score > 60, `expected combined score > 60, got ${combinedTrust.score}`)

  const h3 = await startHarness(t, [verifiedIdPeer], { routingPreferences: prefs60 })
  ;(h3.proxy as any)._getPeers = async () => (h3.proxy as any)._cachedPeers
  assert.equal((await chat(h3, withPolicy({ minTrustScore: 60 }))).status, 200)

  const withdrawnPeer: PeerInfo = {
    ...makePeer('c', { input: 1, output: 1, trust: 0 }),
    metadata: makeMetadata(idPeerId, undefined),
    onChainAgentId: 9,
    onChainChannelCount: 40,
    onChainTotalVolumeUsdcMicros: 100_000_000,
    onChainUsageEpoch: 22,
    onChainUsageShareBps: 100,
    onChainPoolPowerShareBps: 200,
    onChainWashFlagged: false,
    onChainStatsFetchedAt: now + 1_000,
  }
  const chainOnlyTrust = applyTrustScore(withdrawnPeer, now + 1_000)!
  assert.ok(chainOnlyTrust.score < 60, `expected chain-only score < 60, got ${chainOnlyTrust.score}`)

  ;(h3.proxy as any)._replacePeers([withdrawnPeer])
  const previewWithdrawn = await (await fetch(`${h3.url}/_antseed/route-preview?model=gpt-5`, { headers: withPolicy({ minTrustScore: 60 }) })).json() as {
    candidates: Array<{ peerId: string; eligible: boolean; trustScore: number | null }>
  }
  assert.equal(previewWithdrawn.candidates[0]?.eligible, false)
  assert.ok((previewWithdrawn.candidates[0]?.trustScore ?? 100) < 60)
  assert.notEqual((await chat(h3, withPolicy({ minTrustScore: 60 }))).status, 200)
})

function unreachablePaymentsStatus(now: number) {
  return {
    configured: true,
    buyerActive: true,
    sellerActive: false,
    chainId: 8453,
    rpc: { state: 'unreachable', lastCheckedAt: now, lastReadyAt: null, lastError: 'timeout', attempts: 1 },
  }
}

test('forced refresh during an RPC outage routes waiting requests with the merged verified trust score', async (t) => {
  const now = Date.now()
  const hydratedPeer: PeerInfo = {
    ...makePeer('d', { input: 1, output: 1, trust: 74 }),
    onChainAgentId: 11,
    onChainChannelCount: 40,
    onChainTotalVolumeUsdcMicros: 100_000_000,
    onChainUsageEpoch: 22,
    onChainUsageShareBps: 500,
    onChainPoolPowerShareBps: 1_000,
    onChainWashFlagged: false,
    onChainStatsFetchedAt: now - 10 * 60_000,
  }
  let discoverCalls = 0
  const h = await startHarness(t, [hydratedPeer], { routingPreferences: prefs60 }, true, {
    liveDiscovery: true,
    cacheLastUpdatedAtMs: now - 10 * 60_000,
    nodeOverrides: {
      getPaymentsStatus: () => unreachablePaymentsStatus(now),
      discoverPeers: async (): Promise<PeerInfo[]> => {
        discoverCalls += 1
        // Fresh discovery record while RPC is unreachable: no on-chain stats or trust score.
        return [{
          ...makePeer('d', { input: 1, output: 1, trust: 0 }),
          onChainReputationScore: undefined,
          onChainStatsFetchedAt: undefined,
        }]
      },
    },
  })

  const res = await chat(h, withPolicy({ minTrustScore: 60 }))
  assert.equal(discoverCalls, 1)
  assert.equal(res.status, 200)
  assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [hydratedPeer.peerId])
})

test('carrying verified chain inputs into a refreshed catalog without its free model drops the free-model bonus immediately', async (t) => {
  const now = Date.now()
  const hydratedPeer: PeerInfo = {
    ...makePeer('f', { input: 1, output: 1, trust: 0 }),
    providerPricing: {
      openai: {
        defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
        services: {
          'gpt-5': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
          'free-model': { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
        },
      },
    },
    onChainAgentId: 12,
    onChainChannelCount: 40,
    onChainTotalVolumeUsdcMicros: 100_000_000,
    onChainUsageEpoch: 22,
    onChainUsageShareBps: 50,
    onChainPoolPowerShareBps: 500,
    onChainWashFlagged: false,
    onChainStatsFetchedAt: now - 10 * 60_000,
  }
  const initialTrust = applyTrustScore(hydratedPeer, now)!
  assert.ok(initialTrust.score > 60 && initialTrust.score < 65, `expected ~62 with free-model bonus, got ${initialTrust.score}`)

  const h = await startHarness(t, [hydratedPeer], { routingPreferences: prefs60 }, true, {
    liveDiscovery: true,
    cacheLastUpdatedAtMs: now - 10 * 60_000,
    nodeOverrides: {
      getPaymentsStatus: () => unreachablePaymentsStatus(now),
      discoverPeers: async (): Promise<PeerInfo[]> => [{
        ...makePeer('f', { input: 1, output: 1, trust: 0 }),
        onChainReputationScore: undefined,
        onChainStatsFetchedAt: undefined,
        // Seller withdrew its free model while keeping the paid model.
        providerPricing: {
          openai: {
            defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
            services: { 'gpt-5': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } },
          },
        },
      }],
    },
  })

  // Forced refresh carries verified chain signals into the updated catalog, drops the +5 free-model bonus (~57 < 60),
  // and rejects the request against minTrustScore: 60.
  assert.notEqual((await chat(h, withPolicy({ minTrustScore: 60 }))).status, 200)
  const preview = await (await fetch(`${h.url}/_antseed/route-preview?model=gpt-5`, { headers: withPolicy({ minTrustScore: 60 }) })).json() as {
    candidates: Array<{ peerId: string; eligible: boolean; trustScore: number | null; reasons: string[] }>
  }
  const candidate = preview.candidates.find((c) => c.peerId === hydratedPeer.peerId)
  assert.ok(candidate)
  assert.equal(candidate.eligible, false)
  assert.ok(candidate.trustScore !== null && candidate.trustScore < 60, `expected recomputed trust < 60, got ${candidate.trustScore}`)
  assert.ok(candidate.reasons.some((reason) => reason.includes('below 60')), `expected below 60 reason, got ${JSON.stringify(candidate.reasons)}`)
})

test('pinned-peer lookup during an RPC outage routes using the merged verified trust record', async (t) => {
  const now = Date.now()
  const pinnedPeer: PeerInfo = {
    ...makePeer('a', { input: 1, output: 1, trust: 74 }),
    onChainAgentId: 13,
    onChainChannelCount: 40,
    onChainTotalVolumeUsdcMicros: 100_000_000,
    onChainUsageEpoch: 22,
    onChainUsageShareBps: 500,
    onChainPoolPowerShareBps: 1_000,
    onChainWashFlagged: false,
    onChainStatsFetchedAt: now - 10 * 60_000,
  }
  const otherPeer = makePeer('b', { input: 1, output: 1, trust: 80 })
  let findPeerCalls = 0
  const h = await startHarness(t, [pinnedPeer], { routingPreferences: prefs60 }, true, {
    liveDiscovery: true,
    cacheLastUpdatedAtMs: now - 10 * 60_000,
    nodeOverrides: {
      getPaymentsStatus: () => unreachablePaymentsStatus(now),
      // Foreground refresh returns only another peer (missing the pinned peer).
      discoverPeers: async (): Promise<PeerInfo[]> => [otherPeer],
      findPeer: async (peerId: string): Promise<PeerInfo | null> => {
        findPeerCalls += 1
        assert.equal(peerId, pinnedPeer.peerId)
        // Per-peer lookup while RPC is down returns an unscored fresh record.
        return {
          ...makePeer('a', { input: 1, output: 1, trust: 0 }),
          onChainReputationScore: undefined,
          onChainStatsFetchedAt: undefined,
        }
      },
    },
  })

  const res = await chat(h, {
    ...withPolicy({ minTrustScore: 60 }),
    'x-antseed-pin-peer': pinnedPeer.peerId,
  })
  assert.equal(findPeerCalls, 1)
  assert.equal(res.status, 200)
  assert.deepEqual(h.dispatched.map((entry) => entry.peerId), [pinnedPeer.peerId])
})

test('pinned-peer fallback keeps the reachable findPeer endpoint when the cache holds a newer announcement timestamp', async (t) => {
  const now = Date.now()
  const contract = '0x' + '4'.repeat(40)
  const pinnedPeerId = 'a'.repeat(40) as PeerInfo['peerId']
  const cachedPeer: PeerInfo = {
    ...makePeer('a', { input: 1, output: 1, trust: 74 }),
    publicAddress: 'offline.example:9000',
    metadata: makeVerifiedGithubPeerMetadata(pinnedPeerId, now, { sellerContract: contract }),
    onChainAgentId: 14,
    onChainChannelCount: 40,
    onChainTotalVolumeUsdcMicros: 100_000_000,
    onChainUsageEpoch: 22,
    onChainUsageShareBps: 500,
    onChainPoolPowerShareBps: 1_000,
    onChainWashFlagged: false,
    onChainStatsFetchedAt: now - 10 * 60_000,
  }
  applyTrustScore(cachedPeer, now)
  const otherPeer = makePeer('b', { input: 1, output: 1, trust: 80 })
  let findPeerCalls = 0
  const h = await startHarness(t, [cachedPeer], { routingPreferences: prefs60 }, true, {
    liveDiscovery: true,
    cacheLastUpdatedAtMs: now - 10 * 60_000,
    nodeOverrides: {
      getPaymentsStatus: () => unreachablePaymentsStatus(now),
      discoverPeers: async (): Promise<PeerInfo[]> => [otherPeer],
      findPeer: async (peerId: string): Promise<PeerInfo | null> => {
        findPeerCalls += 1
        assert.equal(peerId, pinnedPeerId)
        // Reachable alternate endpoint with an older metadata.timestamp and the same sellerContract.
        return {
          ...makePeer('a', { input: 1, output: 1, trust: 0 }),
          publicAddress: 'reachable.example:9000',
          metadata: makeVerifiedGithubPeerMetadata(pinnedPeerId, now - 5_000, { sellerContract: contract }),
          onChainReputationScore: undefined,
          onChainStatsFetchedAt: undefined,
        }
      },
    },
  })

  const res = await chat(h, {
    ...withPolicy({ minTrustScore: 60 }),
    'x-antseed-pin-peer': pinnedPeerId,
  })
  assert.equal(findPeerCalls, 1)
  assert.equal(res.status, 200)
  assert.equal(h.dispatched[0]?.peerId, pinnedPeerId)
  assert.equal(h.dispatched[0]?.publicAddress, 'reachable.example:9000')
  // Shared cache still keeps the newer announcement timestamp and address.
  const cachedAfter = ((h.proxy as any)._cachedPeers as PeerInfo[]).find((p) => p.peerId === pinnedPeerId)!
  assert.equal(cachedAfter.metadata?.timestamp, now)
  assert.equal(cachedAfter.publicAddress, 'offline.example:9000')
})
