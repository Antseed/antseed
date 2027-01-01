import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectStreamingHttpOutcome, invokeProxy, makeProxyRequest, makeProxyResponse, postStreamingChat, repeatSseFrameBeyondInspectionLimit, streamingSellerStub } from './proxy-test-support.js'
import {
  STREAM_ERROR_CODE_TRAILER,
  STREAM_ERROR_MESSAGE_TRAILER,
  STREAM_ERROR_TRAILER_HEADER,
} from '../http/stream-interruption.js'
import test, { type TestContext } from 'node:test'
import localPlugin from '@antseed/router-local'
import type { ModelRoutingClientApi } from '@antseed/router-core'
import { ResourceRoutes } from './resource-routes.js'
import {
  ANTSEED_BUYER_FAULT_ERROR_CODE,
  ANTSEED_FAULT_ATTRIBUTION_HEADER,
  AntseedNode,
  TrustSignalsClient,
  CONNECTION_CAPABILITY_COOPERATIVE_CLOSE_V1,
  CONNECTION_CAPABILITY_RELAYS_SWEEPS_V1,
  adaptPeerFaultErrorResponse,
  CHANNEL_RESERVE_IN_FLIGHT_CODE,
  buyerFault,
  VERIFICATION_STATUS_STALE_MAX_MS,
  hasLiveDiffVerdict,
  hasLiveSameVerdict,
  computeTrustScore,
  requestBodyService,
  verificationServiceUrl,
  type ModelRoutingPreferences,
  type RouteSelectionContext,
  type RouteRecommendation,
  type SerializedHttpRequest,
  type PeerInfo,
  type SerializedHttpResponse,
  type RequestStreamCallbacks,
  type NodeRequestOptions,
  type SellerSuccessSample,
  type ServiceApiProtocol,
  FlaggedPeers,
} from '@antseed/node'
import { parseRetailPrices } from '@antseed/node/retail-prices'
import { WorkerStreamEndHold } from '@antseed/node/worker-e2e/testing'

import { BuyerTelemetry } from '../telemetry/buyer.js'
import type { PostHogEvent } from '@antseed/telemetry'
import { DEFAULT_BUYER_PEER_REFRESH_INTERVAL_MS } from '../config/defaults.js'
import { mapPeers } from '../gateway/console-api/handlers/network-mapping.js'
import { TeeVerification } from './tee-verification.js'
import { ConversationStore, conversationId } from './conversation-store.js'
import { isCoolingDown } from './peer-health.js'
import { SseStreamTracker, type SseStreamSummary } from './response-quality.js'
import { findFailingServiceOffers, resolvePeerRoutePlan } from './routing.js'
import {
  BuyerProxy,
  classifyFailedAttempt,
  healthStatusFor,
  isModelNotFoundResponse,
  makeVerifierReach,
  mergeJsonStateFile,
  parsePeerPinnedService,
  parsePersistedPeers,
  rewritePeerPinnedServiceInBody,
  sanitizePeerBuyerFaultMarker,
  selectCandidatePeersForRouting,
  substituteRoutedModelAlias,
  sweepStaleStateTmpFiles,
  type BuyerProxyConfig,
} from './buyer-proxy.js'
import {
  extractRequestedService,
  overrideRoutedModelInBody,
  SYSTEM_ROUTED_MODEL_HEADER,
} from './request-utils.js'

/** The proxy's conversation store, typed, without widening the proxy's API. */
function conversationStoreForTest(proxy: BuyerProxy): ConversationStore {
  return proxy['_conversations']
}

/** Peer ids in the discovered peer list a buyer saved to `dir`. */
async function persistedPeerIds(dir: string): Promise<string[]> {
  const state = JSON.parse(await readFile(join(dir, 'buyer.state.json'), 'utf8')) as { discoveredPeers?: Array<{ peerId: string }> }
  return state.discoveredPeers?.map((peer) => peer.peerId) ?? []
}

function makePeer(seed: string, providers: string[]): PeerInfo {
  const repeated = (seed.repeat(40) + 'a'.repeat(40)).slice(0, 40)
  return {
    peerId: repeated as PeerInfo['peerId'],
    lastSeen: Date.now(),
    providers,
  }
}

/** A seller of the `tts-kokoro` speech service with `voices`. */
function makeSpeechPeer(seed: string, voices: string[], reputation?: number): PeerInfo {
  const peer = makePeer(seed, ['openai'])
  if (reputation !== undefined) peer.reputationScore = reputation
  peer.providerServiceApiProtocols = { openai: { services: { 'tts-kokoro': ['openai-audio-speech'] } } }
  peer.providerServiceCapabilities = {
    openai: { services: { 'tts-kokoro': { inputs: ['text'], outputs: ['audio'], speech: { voices } } } },
  }
  return peer
}

test('the buyer switches between a model and a routing service without replacing the plugin', async () => {
  const inferencePeer = makeRankedRoutingFixture().peers[0]!
  const routingPeer = makePeer('d', ['alpha'])
  routingPeer.metadata = {
    peerId: routingPeer.peerId, version: 12, timestamp: Date.now(), signature: '', region: 'test',
    providers: [{ provider: 'alpha', services: ['alpha-route'], maxConcurrency: 1, currentLoad: 0,
      defaultPricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
      serviceApiProtocols: { 'alpha-route': ['irp-suggest'] },
      serviceUnitBillingModels: { 'alpha-route': { 'irp-suggest': {
        version: 1, components: [{ unit: 'completed_requests', priceUsd: 0.001 }],
      } } },
    }],
  } as NonNullable<PeerInfo['metadata']>
  const router = await localPlugin.createRouter({})
  const peers = [inferencePeer, routingPeer]
  const proxy = makeBuyerProxyWithPeers(peers, peers, router)
  ;(proxy as any)._mergeStateFile = async () => {}
  const initial = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/_antseed/route' }))
  assert.deepEqual(JSON.parse(initial.body), { ok: true, model: null, router: null })
  const models = { object: 'list', data: [{ id: 'model-a', object: 'model' }] }
  const requests: SerializedHttpRequest[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest, options: Parameters<RouteSelectionContext['sendRequest']>[2]) => {
    requests.push(request)
    if (request.path === '/v1/routing/models') {
      assert.equal(peer.peerId, routingPeer.peerId)
      assert.equal(options.controlPlane, true)
      assert.equal(request.headers['x-antseed-service'], undefined)
      return { requestId: request.requestId, statusCode: 200, headers: {}, body: Buffer.from(JSON.stringify(models)) }
    }
    if (request.path === '/v1/routing/rank') {
      assert.equal(peer.peerId, routingPeer.peerId)
      const payload = JSON.parse(Buffer.from(request.body).toString())
      assert.equal(request.headers['x-antseed-service'], undefined)
      assert.deepEqual(payload, {
        request: { messages: [{ role: 'user', content: 'Hello' }] },
        routing: { cost_quality_tradeoff: 1, candidates: [{ id: `openai:model-a@${inferencePeer.peerId}`, model: 'model-a', pricing: { input: 1, cache_read: 1, output: 2 } }] },
      })
      const response = { requestId: request.requestId, statusCode: 200, headers: {}, body: Buffer.from(JSON.stringify({
        id: 'rank-1', object: 'routing.ranking', created: 1, router: { id: 'alpha', version: '1' },
        ranked: [{ candidate_id: `openai:model-a@${inferencePeer.peerId}` }],
      })) }
      return response
    }
    assert.equal(peer.peerId, inferencePeer.peerId)
    assert.equal(JSON.parse(Buffer.from(request.body).toString()).model, 'model-a')
    return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"choices":[]}') }
  }
  const setModel = () => invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/route', body: routeBody({ kind: 'model', model: 'model-a' }) }))
  const infer = (model = 'antseed') => invokeProxy(proxy, makeProxyRequest({ body: { model, messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal((await setModel()).statusCode, 200)
  assert.equal((await infer()).statusCode, 200)
  assert.equal(requests.length, 1)
  const selection = { kind: 'router', service: { peerId: routingPeer.peerId, provider: 'alpha', serviceId: 'alpha-route' }, options: { cost_quality_tradeoff: 1 } }
  // Options are checked against the router's advertised protocol (irp-suggest) when it is saved.
  for (const options of [{ cost_quality_tradeoff: 11 }, { cost_quality_tradeoff: 2.5 }, { tier: 'fast' }]) {
    const refused = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/route', body: routeBody({ ...selection, options }) }))
    assert.equal(refused.statusCode, 400, refused.body)
  }
  assert.equal((await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/route', body: routeBody(selection) }))).statusCode, 200)
  // ...and per request, before any ranking is bought.
  const badRequest = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }], routing: { cost_quality_tradeoff: 11 } } }))
  assert.equal(badRequest.statusCode, 400, badRequest.body)
  assert.equal(JSON.parse(badRequest.body).error.code, 'invalid_routing')
  assert.equal(requests.length, 1)
  const routed = await infer()
  assert.equal(routed.statusCode, 200, routed.body)
  assert.deepEqual(requests.map(request => request.path.split('?')[0]), ['/v1/chat/completions', '/v1/routing/models', '/v1/routing/rank', '/v1/chat/completions'])
  assert.notEqual(requests[2]!.requestId, requests[3]!.requestId)
  assert.equal((await infer('model-a')).statusCode, 200)
  assert.equal((await infer(`${inferencePeer.peerId}@model-a`)).statusCode, 200)
  assert.equal((await setModel()).statusCode, 200)
  assert.equal((await infer()).statusCode, 200)
  assert.equal(requests.filter(request => request.path === '/v1/routing/rank').length, 1)
  assert.equal(requests.filter(request => request.path === '/v1/routing/models').length, 1)
  const discovery = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/_antseed/routing-services' }))
  assert.equal(discovery.statusCode, 200)
  assert.deepEqual(JSON.parse(discovery.body).services[0].catalog, { models: [{ provider: 'openai', serviceId: 'model-a' }] })
  assert.equal(requests.filter(request => request.path === '/v1/routing/models').length, 1)
  assert.equal((proxy as any)._node.router, router)
})

test('a failed routing-service model list fails the request closed without buying inference', async () => {
  const { proxy, calls, client } = makeRankedRoutingFixture([200])
  client.listModels = async () => { throw new Error('routing service unavailable') }
  ;(proxy as any)._mergeStateFile = async () => {}
  const selected = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/route', body: routeBody(chatRouterSelection('a', 5)) }))
  assert.equal(selected.statusCode, 200, selected.body)
  const response = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(response.statusCode, 502)
  assert.match(response.body, /routing service unavailable/)
  assert.equal(calls.routing, 0)
  assert.equal(calls.requests.length, 0)
})

test('local routing stays in model mode by default and rejects unadvertised routing targets', async () => {
  const router = await localPlugin.createRouter({})
  const proxy = makeBuyerProxyWithPeers([], [], router)
  ;(proxy as any)._mergeStateFile = async () => {}
  ;(proxy as any)._node.sendRequest = () => { throw new Error('No purchase should be dispatched') }
  const initial = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/_antseed/route' }))
  assert.deepEqual(JSON.parse(initial.body), { ok: true, model: null, router: null })
  const selected = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/route', body: routeBody(chatRouterSelection('d', 5)) }))
  assert.equal(selected.statusCode, 200, selected.body)
  const response = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(response.statusCode, 502)
  assert.match(response.body, /not advertised/)
})

test('restored router peers without signed announcements return a discovery error, not a filter crash', async () => {
  const selection = chatRouterSelection('d', 5)
  const peers = parsePersistedPeers({ discoveredPeers: [{ peerId: 'd'.repeat(40), providers: ['alpha'],
    capabilities: ['transport.webrtc.v1'], lastSeen: Date.now() }] })
  assert.deepEqual(Object.keys(peers[0]!.metadata!), ['capabilities'])
  const router = await localPlugin.createRouter({})
  const proxy = makeBuyerProxyWithPeers(peers, peers, router)
  ;(proxy as any)._mergeStateFile = async () => {}
  ;(proxy as any)._node.sendRequest = () => { throw new Error('No purchase should be dispatched') }
  const selected = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/route', body: routeBody(selection) }))
  assert.equal(selected.statusCode, 200, selected.body)
  const response = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(response.statusCode, 502)
  assert.match(response.body, /Selected router metadata is not available yet/)
  assert.doesNotMatch(response.body, /filter|TypeError/)
})

test('the buyer and chat router selections pass their cost/quality tradeoff to the routing client', async () => {
  const inferencePeer = makeRankedRoutingFixture().peers[0]!
  const routingPeer = makePeer('d', ['alternative'])
  routingPeer.metadata = { peerId: routingPeer.peerId, version: 12, region: 'test', timestamp: Date.now(), signature: '',
    providers: [{ provider: 'alternative', services: ['route'], maxConcurrency: 1, currentLoad: 0,
    defaultPricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
    serviceApiProtocols: { route: ['irp-suggest'] },
  }] }
  const contexts: RouteSelectionContext[] = []
  const client: ModelRoutingClientApi = {
    listModels: listModelsWith(),
    async selectRoute(_request, _peers, context) {
      contexts.push(context)
      const routes = [{ serviceId: 'model-a', peerId: inferencePeer.peerId }]
      assert.equal(context.acceptRecommendations(routes), true)
      return routes
    },
  }
  const router = localPlugin.createRouter({})
  const peers = [inferencePeer, routingPeer]
  const proxy = makeBuyerProxyWithPeers(peers, peers, router, undefined, undefined, client)
  const store = conversationStoreForTest(proxy)
  ;(proxy as any)._mergeStateFile = async () => {}
  let inferenceCalls = 0
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    inferenceCalls++
    assert.equal(peer.peerId, inferencePeer.peerId)
    return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"choices":[]}') }
  }
  const target = { peerId: routingPeer.peerId, provider: 'alternative', serviceId: 'route' }
  const select = (costQualityTradeoff?: number) => invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/route',
    body: routeBody({ kind: 'router', service: target, ...(costQualityTradeoff !== undefined ? { options: { cost_quality_tradeoff: costQualityTradeoff } } : {}) }) }))
  const chosen = await select(0)
  assert.equal(chosen.statusCode, 200, chosen.body)
  const response = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(contexts.length, 1)
  assert.equal(inferenceCalls, 1)
  assert.equal(contexts[0]!.options?.cost_quality_tradeoff, 0)
  assert.deepEqual(contexts[0]!.routingService, target)
  assert.equal((await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/route', body: routeBody({ kind: 'router', service: target }) }))).statusCode, 200)
  store.touch({ tool: 'vpr', sessionKey: 'client-chat' })
  const selectChat = (costQualityTradeoff: number) => invokeProxy(proxy, makeProxyRequest({
    path: '/_antseed/conversations/update', body: { id: 'vpr:client-chat', routingSelection: { kind: 'router', service: target, options: { cost_quality_tradeoff: costQualityTradeoff } } },
  }))
  assert.equal((await selectChat(10)).statusCode, 200)
  const chatResponse = await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-vpr-session-id': 'client-chat' },
    body: { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }] },
  }))
  assert.equal(chatResponse.statusCode, 200, chatResponse.body)
  assert.equal(contexts[1]!.options?.cost_quality_tradeoff, 10)
  assert.deepEqual(contexts[1]!.routingService, target)
  assert.equal((await select()).statusCode, 200)
  const defaultResponse = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(defaultResponse.statusCode, 200, defaultResponse.body)
  assert.equal(contexts[2]!.options?.cost_quality_tradeoff, undefined)
  assert.equal(contexts.length, 3)
  assert.equal(inferenceCalls, 3)
})

test('selected routing service hands auto requests to normal inference and bypasses concrete models and pins', async () => {
  const peer = makePeer('a', ['openai'])
  peer.reputationScore = 90
  peer.providerPricing = { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'gpt-4o': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } }
  peer.providerServiceApiProtocols = { openai: { services: { 'gpt-4o': ['openai-chat-completions'] } } }
  let routingCalls = 0
  const client: ModelRoutingClientApi = {
    listModels: listModelsWith(),
    async selectRoute(_request, _peers, context) {
      routingCalls += 1
      const routes = [{ serviceId: 'gpt-4o', peerId: peer.peerId }]
      assert.equal(context.acceptRecommendations(routes), true)
      return routes
    },
  }
  const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter(), undefined, undefined, client)
  setRouter(proxy, { kind: 'router', service: chatRouterSelection('a', 5).service })
  const dispatched: SerializedHttpRequest[] = []
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: SerializedHttpRequest) => {
    dispatched.push(request)
    return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"choices":[]}') }
  }
  for (const model of ['antseed', 'gpt-4o', `${peer.peerId}@gpt-4o`]) {
    const response = await invokeProxy(proxy, makeProxyRequest({ body: { model, messages: [{ role: 'user', content: 'Hello' }] } }))
    assert.equal(response.statusCode, 200, response.body)
    assert.equal(JSON.parse(Buffer.from(dispatched.at(-1)!.body).toString()).model, 'gpt-4o')
  }
  assert.equal(routingCalls, 1)
  assert.equal(dispatched.length, 3)
})

test('selected routing service failure never silently uses an inference seller', async () => {
  const peer = makeRankedRoutingFixture().peers[0]!
  const client: ModelRoutingClientApi = {
    listModels: listModelsWith(),
    async selectRoute() { throw new Error('Routing service unavailable') },
  }
  const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter(), undefined, undefined, client)
  setRouter(proxy, { kind: 'router', service: chatRouterSelection('a', 5).service })
  ;(proxy as any)._node.sendRequest = () => { throw new Error('inference must not execute') }
  const response = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(response.statusCode, 502)
  assert.match(response.body, /Routing service unavailable/)
})

function isRotatedPrefix(actual: string[], cycle: string[]): boolean {
  if (actual.length === 0 || actual.length > cycle.length) return false
  for (let shift = 0; shift < cycle.length; shift += 1) {
    const rotated = cycle.slice(shift).concat(cycle.slice(0, shift))
    if (actual.every((peerId, index) => peerId === rotated[index])) return true
  }
  return false
}

function routedAttempts(requests: Array<{ peer: PeerInfo; request: SerializedHttpRequest }>): Array<[string, string]> {
  return requests.map(entry => [entry.peer.peerId, JSON.parse(Buffer.from(entry.request.body).toString()).model])
}

function makeRankedRoutingFixture(statuses: number[] = [503, 200], recommendations?: RouteRecommendation[]) {
  const peers = ['a', 'b', 'c'].map(seed => {
    const peer = makePeer(seed, ['openai'])
    peer.reputationScore = 90
    const services = Object.fromEntries(['model-a', 'model-b'].map(service => [service, { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }]))
    peer.providerPricing = { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services } }
    peer.providerServiceApiProtocols = { openai: { services: { 'model-a': ['openai-chat-completions'], 'model-b': ['openai-chat-completions'] } } }
    return peer
  })
  const calls = { routing: 0, requests: [] as Array<{ peer: PeerInfo; request: SerializedHttpRequest }> }
  const client: ModelRoutingClientApi = {
    listModels: listModelsWith(),
    async selectRoute(_request, _peers, context) {
      calls.routing += 1
      const routes = recommendations ?? [
        { serviceId: 'model-a', peerId: peers[0]!.peerId },
        { serviceId: 'model-b', peerId: peers[1]!.peerId },
      ]
      assert.equal(context.acceptRecommendations(routes), true)
      return routes
    },
  }
  const proxy = makeBuyerProxyWithPeers(peers, peers, permissiveRouter(), undefined, undefined, client)
  setRouter(proxy, { kind: 'router', service: chatRouterSelection('a', 5).service })
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    const statusCode = statuses[calls.requests.length] ?? 200
    calls.requests.push({ peer, request })
    return { requestId: request.requestId, statusCode, headers: { 'content-type': 'application/json' },
      body: Buffer.from(statusCode >= 400 ? '{"error":{"message":"upstream unavailable"}}' : '{"choices":[]}') }
  }
  return { proxy, peers, calls, client }
}

function setDefaultModel(proxy: BuyerProxy, model: string | null): void {
  ;(proxy as any)._defaultRoutedModel = model
  ;(proxy as any)._defaultRouter = null
}

function setRouter(proxy: BuyerProxy, selection: unknown): void {
  ;(proxy as any)._defaultRoutedModel = null
  ;(proxy as any)._defaultRouter = selection
}

/** `POST /_antseed/route` body: `{ model }` for a model, `{ router: { service, options } }` for a router. */
function routeBody(selection: { kind: string; model?: string | null; [key: string]: unknown }) {
  if (selection.kind === 'model') return { model: selection.model ?? '' }
  const { kind: _kind, ...router } = selection
  return { router }
}

function chatRouterSelection(peer: string, costQualityTradeoff: number) {
  return { kind: 'router' as const, service: { peerId: peer.repeat(40), provider: 'alpha', serviceId: 'alpha-route' }, options: { cost_quality_tradeoff: costQualityTradeoff } }
}

function makeConversationRoutingFixture() {
  const fixture = makeRankedRoutingFixture([])
  const store = conversationStoreForTest(fixture.proxy)
  ;(fixture.proxy as any)._mergeStateFile = async () => {}
  const client = (fixture.proxy as any)._modelRoutingClient as ModelRoutingClientApi
  setRouter(fixture.proxy, chatRouterSelection('c', 5))
  const captured: RouteSelectionContext[] = []
  const select = client.selectRoute!
  client.selectRoute = (request, peers, routing) => { captured.push(routing); return select(request, peers, routing) }
  for (const sessionKey of ['chat-a', 'chat-b', 'chat-c']) store.touch({ tool: 'vpr', sessionKey })
  const update = (session: string, routingSelection: unknown) => invokeProxy(fixture.proxy, makeProxyRequest({
    path: '/_antseed/conversations/update', body: { id: `vpr:${session}`, routingSelection },
  }))
  const request = (session: string, parent?: string) => invokeProxy(fixture.proxy, makeProxyRequest({
    headers: { 'x-vpr-session-id': session, ...(parent ? { 'x-parent-session-id': parent } : {}) },
    body: { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }] },
  }))
  return { ...fixture, store, client, captured, update, request }
}

test('chats keep independent routing-service targets and tradeoffs while unconfigured chats inherit defaults', async () => {
  const { proxy, store, captured, update, request } = makeConversationRoutingFixture()
  const first = chatRouterSelection('d', 9)
  const second = chatRouterSelection('e', 1)
  assert.equal((await update('chat-a', first)).statusCode, 200)
  assert.equal((await update('chat-b', second)).statusCode, 200)
  for (const session of ['chat-a', 'chat-b', 'chat-c']) assert.equal((await request(session)).statusCode, 200)
  assert.deepEqual(captured.map(entry => [entry.routingService, entry.options?.cost_quality_tradeoff]), [first, second, chatRouterSelection('c', 5)].map(selection => [selection.service, selection.options?.cost_quality_tradeoff]))
  setRouter(proxy, chatRouterSelection('f', 3))
  for (const session of ['chat-a', 'chat-b', 'chat-c']) assert.equal((await request(session)).statusCode, 200)
  assert.deepEqual(captured.slice(3).map(entry => [entry.routingService, entry.options?.cost_quality_tradeoff]), [first, second, chatRouterSelection('f', 3)].map(selection => [selection.service, selection.options?.cost_quality_tradeoff]))
  assert.equal(store.get('vpr:chat-c')?.routingSelection, null)
  const get = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/conversations/vpr%3Achat-a', method: 'GET' }))
  assert.deepEqual(JSON.parse(get.body).conversation.routingSelection, first)
  assert.equal((await update('chat-a', null)).statusCode, 200)
  assert.equal((await request('chat-a')).statusCode, 200)
  assert.deepEqual(captured.at(-1)!.routingService, chatRouterSelection('f', 3).service)
  assert.equal(captured.at(-1)!.options?.cost_quality_tradeoff, 3)
})

test('chat routing overrides beat the buyer model default, inherit into children, and yield to explicit model pins', async () => {
  const { proxy, peers, calls, captured, update, request, store } = makeConversationRoutingFixture()
  ;setDefaultModel(proxy, 'model-b')
    store.setPinnedModel('vpr:chat-a', 'model-b', 'user')
  const selection = chatRouterSelection('d', 9)
  assert.equal((await update('chat-a', selection)).statusCode, 200)
  assert.equal((await request('child-a', 'chat-a')).statusCode, 200)
  assert.equal(captured[0]!.conversationKey, 'vpr:child-a')
  assert.deepEqual(captured[0]!.routingService, selection.service)
  const intercepted = await invokeProxy(proxy, makeProxyRequest({
    headers: { 'x-vpr-session-id': 'chat-a', [SYSTEM_ROUTED_MODEL_HEADER]: '1' },
    body: { model: 'old-connect-model', messages: [{ role: 'user', content: 'Hello' }] },
  }))
  assert.equal(intercepted.statusCode, 200, intercepted.body)
  assert.equal(calls.routing, 2)
  const pin = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/conversations/update',
    body: { id: 'vpr:chat-a', pinnedModel: `${peers[1]!.peerId}@model-b`, peerSource: 'user' } }))
  assert.equal(pin.statusCode, 200)
  assert.equal(store.get('vpr:chat-a')?.routingSelection, null)
  assert.equal((await request('chat-a')).statusCode, 200)
  assert.equal(calls.routing, 2)
  assert.equal(JSON.parse(Buffer.from(calls.requests.at(-1)!.request.body).toString()).model, 'model-b')
})

test('chat routing updates reject malformed selections without partially changing the chat', async () => {
  const { proxy, store, update } = makeConversationRoutingFixture()
  const selection = chatRouterSelection('d', 9)
  assert.equal((await update('chat-a', selection)).statusCode, 200)
  for (const invalid of [[], { kind: 'model', model: 'model-a' }, { kind: 'router' },
    { ...selection, service: { ...selection.service, peerId: 'invalid' } },
    { ...selection, options: { cost_quality_tradeoff: {} } }, { ...selection, options: [] }, { ...selection, costQualityTradeoff: 5 }, { ...selection, preferences: { tradeoff: '9' } }]) {
    assert.equal((await update('chat-a', invalid)).statusCode, 400)
    assert.deepEqual(store.get('vpr:chat-a')?.routingSelection, selection)
  }
  const conflict = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/conversations/update',
    body: { id: 'vpr:chat-a', routingSelection: null, pinnedModel: 'model-a', label: 'not applied' } }))
  assert.equal(conflict.statusCode, 400)
  assert.deepEqual(store.get('vpr:chat-a')?.routingSelection, selection)
  assert.equal(store.get('vpr:chat-a')?.label, null)
  assert.equal((await update('missing', selection)).statusCode, 404)
  const body = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/conversations/update', body: null as any }))
  assert.equal(body.statusCode, 400)
})

test('a chat\'s router override routes its requests, and fails closed when the router stops listing the models', async () => {
  const { proxy, client, captured, update, request } = makeConversationRoutingFixture()
  const selection = chatRouterSelection('d', 9)
  await update('chat-a', selection)
  assert.equal((await request('chat-a')).statusCode, 200)
  assert.equal(captured[0]!.options?.cost_quality_tradeoff, selection.options?.cost_quality_tradeoff)
  client.listModels = listModelsWith(['model-z'])
  ;(proxy as any)._routingModels.invalidate(selection.service)
  assert.equal((await request('chat-a')).statusCode, 422)
  assert.equal(captured.length, 1)
})

test('chat and buyer selection changes leave in-flight requests using their original selection', { timeout: 5_000 }, async () => {
  const { proxy, peers, client, update, request } = makeConversationRoutingFixture()
  await update('chat-a', chatRouterSelection('d', 9))
  await update('chat-b', chatRouterSelection('e', 1))
  const waiting = new Map<string, { signal: AbortSignal; finish: () => void }>()
  let started!: () => void
  const ready = new Promise<void>(resolve => { started = resolve })
  client.selectRoute = (_request, _peers, routing) => new Promise(resolve => {
    waiting.set(routing.conversationKey!, { signal: routing.signal, finish: () => {
      const routes = [{ serviceId: 'model-a', peerId: peers[0]!.peerId }]
      assert.equal(routing.acceptRecommendations(routes), true)
      resolve(routes)
    } })
    if (waiting.size === 3) started()
  })
  const first = request('child-a', 'chat-a')
  const second = request('chat-b')
  const inherited = request('chat-c')
  await ready
  assert.equal((await update('chat-a', chatRouterSelection('d', 7))).statusCode, 200)
  assert.equal(waiting.get('vpr:child-a')!.signal.aborted, false)
  assert.equal(waiting.get('vpr:chat-b')!.signal.aborted, false)
  assert.equal(waiting.get('vpr:chat-c')!.signal.aborted, false)
  setRouter(proxy, chatRouterSelection('f', 3))
  for (const pending of waiting.values()) {
    assert.equal(pending.signal.aborted, false)
    pending.finish()
  }
  for (const response of await Promise.all([first, second, inherited])) assert.equal(response.statusCode, 200)
})

/** A peer advertising one `irp-suggest` routing service, `alpha-route`. */
function makeRoutingPeer(seed: string): PeerInfo {
  const peer = makePeer(seed, ['alpha'])
  peer.metadata = {
    peerId: peer.peerId, version: 12, timestamp: Date.now(), signature: '', region: 'test',
    providers: [{ provider: 'alpha', services: ['alpha-route'], maxConcurrency: 1, currentLoad: 0,
      defaultPricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
      serviceApiProtocols: { 'alpha-route': ['irp-suggest'] },
      serviceUnitBillingModels: { 'alpha-route': { 'irp-suggest': {
        version: 1, components: [{ unit: 'completed_requests', priceUsd: 0.001 }],
      } } },
    }],
  } as NonNullable<PeerInfo['metadata']>
  return peer
}

function makePinnedRouterFixture() {
  const fixture = makeRankedRoutingFixture([200, 200, 200])
  const routingPeer = makeRoutingPeer('d')
  const peers = [...fixture.peers, routingPeer]
  ;(fixture.proxy as any)._getPeers = async () => peers
  setDefaultModel(fixture.proxy, null)
  const captured: RouteSelectionContext[] = []
  const select = fixture.client.selectRoute!
  fixture.client.selectRoute = (request, routingPeers, context) => {
    captured.push(context)
    return select(request, routingPeers, context)
  }
  const target = { peerId: routingPeer.peerId, provider: 'alpha', serviceId: 'alpha-route' }
  return { ...fixture, routingPeer, captured, target, model: `${routingPeer.peerId}@alpha-route` }
}

test('a routing service pinned as the model ranks and serves the request without any buyer router selection', async () => {
  const { proxy, peers, calls, captured, target, model } = makePinnedRouterFixture()
  const response = await invokeProxy(proxy, makeProxyRequest({ body: { model, messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(calls.routing, 1)
  assert.deepEqual(captured[0]!.routingService, target)
  assert.equal(captured[0]!.options?.cost_quality_tradeoff, undefined)
  assert.equal(calls.requests.length, 1)
  assert.equal(calls.requests[0]!.peer.peerId, peers[0]!.peerId)
  assert.equal(JSON.parse(Buffer.from(calls.requests[0]!.request.body).toString()).model, 'model-a')
})

test('the body routing object sets the tradeoff for a pinned router and never reaches a seller', async () => {
  const { proxy, calls, captured, model } = makePinnedRouterFixture()
  const response = await invokeProxy(proxy, makeProxyRequest({ body: {
    model, messages: [{ role: 'user', content: 'Hello' }], routing: { cost_quality_tradeoff: 7 },
  } }))
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(captured[0]!.options?.cost_quality_tradeoff, 7)
  const sent = JSON.parse(Buffer.from(calls.requests[0]!.request.body).toString())
  assert.equal('routing' in sent, false)

  const direct = await invokeProxy(proxy, makeProxyRequest({ body: {
    model: `${calls.requests[0]!.peer.peerId}@model-b`, messages: [{ role: 'user', content: 'Hi' }], routing: { cost_quality_tradeoff: 2 },
  } }))
  assert.equal(direct.statusCode, 200, direct.body)
  assert.equal(calls.routing, 1)
  const pinned = JSON.parse(Buffer.from(calls.requests.at(-1)!.request.body).toString())
  assert.equal(pinned.model, 'model-b')
  assert.equal('routing' in pinned, false)
})

test('the body routing tradeoff overrides the buyer default router tradeoff', async () => {
  const { proxy, captured } = makePinnedRouterFixture()
  setRouter(proxy, { kind: 'router', service: { peerId: 'd'.repeat(40), provider: 'alpha', serviceId: 'alpha-route' }, options: { cost_quality_tradeoff: 1 } })
  const response = await invokeProxy(proxy, makeProxyRequest({ body: {
    model: 'antseed', messages: [{ role: 'user', content: 'Hello' }], routing: { cost_quality_tradeoff: 9 },
  } }))
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(captured[0]!.options?.cost_quality_tradeoff, 9)
})

test('a pinned router without a routing object uses the saved settings for that router only', async () => {
  const { proxy, peers, captured, target, model } = makePinnedRouterFixture()
  setRouter(proxy, { kind: 'router', service: target, options: { cost_quality_tradeoff: 3 }, allowedModels: [{ provider: 'openai', serviceId: 'model-b' }] })
  const saved = await invokeProxy(proxy, makeProxyRequest({ body: { model, messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(saved.statusCode, 200, saved.body)
  assert.equal(captured[0]!.options?.cost_quality_tradeoff, 3)
  assert.deepEqual([...new Set(captured[0]!.candidates.map((candidate) => candidate.serviceId))], ['model-b'])

  const overridden = await invokeProxy(proxy, makeProxyRequest({ body: { model, messages: [{ role: 'user', content: 'Hello' }], routing: { cost_quality_tradeoff: 9 } } }))
  assert.equal(overridden.statusCode, 200, overridden.body)
  assert.equal(captured[1]!.options?.cost_quality_tradeoff, 9)
  assert.deepEqual([...new Set(captured[1]!.candidates.map((candidate) => candidate.serviceId))], ['model-b'])

  setRouter(proxy, { kind: 'router', service: { ...target, peerId: 'e'.repeat(40) }, options: { cost_quality_tradeoff: 3 }, allowedModels: [{ provider: 'openai', serviceId: 'model-b' }] })
  const other = await invokeProxy(proxy, makeProxyRequest({ body: { model, messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(other.statusCode, 200, other.body)
  assert.equal(captured[2]!.options?.cost_quality_tradeoff, undefined)
  assert.ok(captured[2]!.candidates.some((candidate) => candidate.serviceId === 'model-a'))
  assert.ok(peers.length > 0)
})

test('a router pinned as the default route serves the antseed alias through that router', async () => {
  const { proxy, peers, calls, captured, target, model } = makePinnedRouterFixture()
  setDefaultModel(proxy, model)
  const response = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }], routing: { cost_quality_tradeoff: 6 } } }))
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(calls.routing, 1)
  assert.deepEqual(captured[0]!.routingService, target)
  assert.equal(captured[0]!.options?.cost_quality_tradeoff, 6)
  assert.equal(calls.requests[0]!.peer.peerId, peers[0]!.peerId)
  assert.equal(JSON.parse(Buffer.from(calls.requests[0]!.request.body).toString()).model, 'model-a')
})

test('a chat pinned to a router is ranked on every turn, through the alias and the system proxy', async () => {
  const fixture = makePinnedRouterFixture()
  const { proxy, calls, captured, target, model } = fixture
  const store = conversationStoreForTest(proxy)
  ;(proxy as any)._mergeStateFile = async () => {}
  setDefaultModel(proxy, 'model-b')
  store.touch({ tool: 'vpr', sessionKey: 'chat-r' })
  const pin = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/conversations/update',
    body: { id: 'vpr:chat-r', pinnedModel: model, peerSource: 'user' } }))
  assert.equal(pin.statusCode, 200, pin.body)
  const turn = (headers: Record<string, string>, requestModel: string) => invokeProxy(proxy, makeProxyRequest({
    headers: { 'x-vpr-session-id': 'chat-r', ...headers },
    body: { model: requestModel, messages: [{ role: 'user', content: 'Hello' }] },
  }))
  assert.equal((await turn({}, 'antseed')).statusCode, 200)
  assert.equal((await turn({}, 'antseed')).statusCode, 200)
  assert.equal((await turn({ [SYSTEM_ROUTED_MODEL_HEADER]: '1' }, 'old-connect-model')).statusCode, 200)
  assert.equal(calls.routing, 3)
  for (const context of captured) assert.deepEqual(context.routingService, target)
  for (const sent of calls.requests) assert.equal(JSON.parse(Buffer.from(sent.request.body).toString()).model, 'model-a')
  assert.equal(store.get('vpr:chat-r')?.pinnedModel, model)
})

test('a chat\'s own router wins over a router pinned as the default route', async () => {
  const { proxy, peers, routingPeer, calls, captured, model } = makePinnedRouterFixture()
  const chatRouter = makeRoutingPeer('e')
  const allPeers = [...peers, routingPeer, chatRouter]
  ;(proxy as any)._getPeers = async () => allPeers
  const store = conversationStoreForTest(proxy)
  ;(proxy as any)._mergeStateFile = async () => {}
  setDefaultModel(proxy, model)
  store.touch({ tool: 'vpr', sessionKey: 'chat-b' })
  const chatSelection = chatRouterSelection('e', 9)
  const update = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/conversations/update',
    body: { id: 'vpr:chat-b', routingSelection: chatSelection } }))
  assert.equal(update.statusCode, 200, update.body)
  const turn = (session?: string) => invokeProxy(proxy, makeProxyRequest({
    headers: session ? { 'x-vpr-session-id': session } : {},
    body: { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }] },
  }))
  const chatTurn = await turn('chat-b')
  assert.equal(chatTurn.statusCode, 200, chatTurn.body)
  const plain = await turn()
  assert.equal(plain.statusCode, 200, plain.body)
  assert.deepEqual(captured.map((entry) => [entry.routingService.peerId, entry.options?.cost_quality_tradeoff]),
    [[chatRouter.peerId, 9], [routingPeer.peerId, undefined]])
  assert.equal(calls.routing, 2)
})

test('an automatic chat route never turns a seller into a router pin', async () => {
  const { proxy, calls } = makePinnedRouterFixture()
  setDefaultModel(proxy, 'model-b')
  const response = await invokeProxy(proxy, makeProxyRequest({
    headers: { 'x-vpr-session-id': 'chat-plain' },
    body: { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }] },
  }))
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(calls.routing, 0)
})

test('routers are listed under /v1/models?type=router only, with the model that pins them', async () => {
  const { proxy, routingPeer } = makePinnedRouterFixture()
  const all = JSON.parse((await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/v1/models' }))).body)
  assert.equal(all.data.some((entry: { type: string }) => entry.type === 'router'), false)
  const routers = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/v1/models?type=router' }))
  assert.equal(routers.statusCode, 200, routers.body)
  const data = JSON.parse(routers.body).data
  assert.equal(data.length, 1)
  assert.equal(data[0].id, 'alpha-route')
  assert.equal(data[0].type, 'router')
  assert.deepEqual(data[0].peers.map((peer: { model: string; priceUsdPerRequest: number; models: string[] }) => [peer.model, peer.priceUsdPerRequest, peer.models]),
    [[`${routingPeer.peerId}@alpha-route`, 0.001, ['model-a', 'model-b']]])
})

test('a pinned router that is offline is reported unreachable, and one with nothing to rank answers 422, before any purchase', async () => {
  const { proxy, calls, target } = makePinnedRouterFixture()
  const offline = await invokeProxy(proxy, makeProxyRequest({ body: { model: `${'e'.repeat(40)}@alpha-route`, messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(offline.statusCode, 502, offline.body)
  assert.match(offline.body, /\(seller or routing service\) is not reachable right now/)

  setRouter(proxy, { kind: 'router', service: target, allowedModels: [{ provider: 'openai', serviceId: 'model-z' }] })
  const empty = await invokeProxy(proxy, makeProxyRequest({ body: { model: `${target.peerId}@alpha-route`, messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(empty.statusCode, 422, empty.body)
  assert.equal(JSON.parse(empty.body).error.code, 'no_eligible_candidates')
  assert.equal(calls.routing, 0)
  assert.equal(calls.requests.length, 0)
})

test('a pinned router missing from the peer cache is found after one refresh, not taken for a seller', async () => {
  const { proxy, peers, calls, routingPeer, model } = makePinnedRouterFixture()
  const refreshes: boolean[] = []
  let cached = peers
  ;(proxy as any)._getPeers = async (options?: { forceRefresh?: boolean }) => {
    refreshes.push(options?.forceRefresh === true)
    if (options?.forceRefresh) cached = [...peers, routingPeer]
    return cached
  }
  const response = await invokeProxy(proxy, makeProxyRequest({ body: { model, messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(calls.routing, 1)
  assert.equal(refreshes.includes(true), true)
})

test('a router below the buyer minimum reputation is refused before any ranking is bought, and not listed', async () => {
  const { proxy, calls, routingPeer, model } = makePinnedRouterFixture()
  routingPeer.reputationScore = 10
  routingPeer.onChainReputationScore = 10
  ;(proxy as any)._minPeerReputation = 50
  const response = await invokeProxy(proxy, makeProxyRequest({ body: { model, messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(response.statusCode, 403, response.body)
  const error = JSON.parse(response.body).error
  assert.equal(error.code, 'peer_not_allowed')
  assert.match(error.message, /buyer config: reputation 10 below 50/)
  assert.equal(calls.routing, 0)
  assert.equal(calls.requests.length, 0)
  const routers = JSON.parse((await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/v1/models?type=router' }))).body)
  assert.deepEqual(routers.data, [])
})

test('a router is not held to required verification, which attests inference, not rankings', async () => {
  const { proxy, calls, model } = makePinnedRouterFixture()
  ;(proxy as any)._verifier = { require: true, prefer: ['antseed-verifier'] }
  ;(proxy as any)._verifyPeer = async () => ({ ok: true, verified: true })
  const response = await invokeProxy(proxy, makeProxyRequest({ body: { model, messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(calls.routing, 1)
})

test('an invalid body routing object is rejected before routing', async () => {
  const { proxy, calls, model } = makePinnedRouterFixture()
  for (const routing of [{ cost_quality_tradeoff: 11 }, { cost_quality_tradeoff: 2.5 }, { cost_quality_tradeoff: '5' }, { candidates: [] }, [], 'cheap']) {
    const response = await invokeProxy(proxy, makeProxyRequest({ body: { model, messages: [{ role: 'user', content: 'Hello' }], routing } }))
    assert.equal(response.statusCode, 400, response.body)
    assert.equal(JSON.parse(response.body).error.code, 'invalid_routing')
  }
  assert.equal(calls.routing, 0)
  assert.equal(calls.requests.length, 0)
})

test('an invalid body routing object is dropped, not rejected, when no router serves the request', async () => {
  const { proxy, peers, calls } = makePinnedRouterFixture()
  const response = await invokeProxy(proxy, makeProxyRequest({ body: {
    model: `${peers[0]!.peerId}@model-a`, messages: [{ role: 'user', content: 'Hello' }], routing: { cost_quality_tradeoff: 11 },
  } }))
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(calls.routing, 0)
  assert.equal(calls.requests.length, 1)
  assert.equal('routing' in JSON.parse(Buffer.from(calls.requests[0]!.request.body).toString()), false)
})

test('a pinned service that is not the peer\'s routing service is a normal seller pin', async () => {
  const { proxy, peers, calls } = makePinnedRouterFixture()
  const response = await invokeProxy(proxy, makeProxyRequest({ body: { model: `${peers[1]!.peerId}@model-a`, messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(calls.routing, 0)
  assert.equal(calls.requests[0]!.peer.peerId, peers[1]!.peerId)
})

test('routing selection carries router options, rejects malformed ones and preserves model mode', async () => {
  const { proxy, calls } = makeRankedRoutingFixture([200, 200, 200, 200])
  const client = (proxy as any)._modelRoutingClient as ModelRoutingClientApi
  const captured: Array<{ tradeoff: unknown; target: unknown }> = []
  const select = client.selectRoute!
  client.selectRoute = (request, peers, context) => {
    captured.push({ tradeoff: context.options?.cost_quality_tradeoff, target: context.routingService })
    return select(request, peers, context)
  }
  ;(proxy as any)._mergeStateFile = async () => {}
  ;setDefaultModel(proxy, 'stale-model')
  const service = { peerId: 'd'.repeat(40), provider: 'alpha', serviceId: 'alpha-route' }
  const selected = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/route', body: routeBody({ kind: 'router', service, options: { cost_quality_tradeoff: 9 } }) }))
  assert.equal(selected.statusCode, 200, selected.body)
  const first = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(first.statusCode, 200, first.body)
  assert.deepEqual(captured[0], { tradeoff: 9, target: service })
  const updated = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/route', body: routeBody({ kind: 'router', service, options: { cost_quality_tradeoff: 1 } }) }))
  assert.equal(updated.statusCode, 200, updated.body)
  await invokeProxy(proxy, makeProxyRequest({ body: { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(captured[1]!.tradeoff, 1)
  for (const selection of [{ kind: 'router', service, options: { cost_quality_tradeoff: null } }, { kind: 'router', service, options: 'cheap' }, { kind: 'router', service, preferences: { tradeoff: '9' } }]) {
    const invalid = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/route', body: routeBody(selection) }))
    assert.equal(invalid.statusCode, 400, invalid.body)
  }
  const modelMode = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/route', body: routeBody({ kind: 'model', model: 'model-b' }) }))
  assert.equal(modelMode.statusCode, 200, modelMode.body)
  const fixed = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(fixed.statusCode, 200, fixed.body)
  assert.equal(calls.routing, 2)
  assert.equal(JSON.parse(Buffer.from(calls.requests.at(-1)!.request.body).toString()).model, 'model-b')
})

test('intercepted connected-app defaults use the selected routing service rather than the connect-time model', async () => {
  const { proxy, calls } = makeRankedRoutingFixture([200])
  const response = await invokeProxy(proxy, makeProxyRequest({ headers: { [SYSTEM_ROUTED_MODEL_HEADER]: '1' },
    body: { model: 'stale-connect-time-model', messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(calls.routing, 1)
  assert.equal(JSON.parse(Buffer.from(calls.requests[0]!.request.body).toString()).model, 'model-a')
})

test('a session peer pin under a default router keeps a system-routed connect-time model instead of answering 400', async () => {
  const { proxy, peers, calls } = makeRankedRoutingFixture([200])
  ;(proxy as any)._pinnedPeer = peers[1]!.peerId
  const response = await invokeProxy(proxy, makeProxyRequest({ headers: { [SYSTEM_ROUTED_MODEL_HEADER]: '1' },
    body: { model: 'model-b', messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(calls.routing, 0)
  assert.equal(calls.requests.length, 1)
  assert.equal(calls.requests[0]!.peer.peerId, peers[1]!.peerId)
  assert.equal(JSON.parse(Buffer.from(calls.requests[0]!.request.body).toString()).model, 'model-b')
})

test('switching a routed conversation back to model mode keeps the chat model, like main', async () => {
  const { proxy, calls } = makeRankedRoutingFixture([200, 200, 200, 200])
  ;(proxy as any)._mergeStateFile = async () => {}
  const session = randomUUID()
  const headers = { 'x-vpr-session-id': session }
  const body = { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }] }
  const sentModel = () => JSON.parse(Buffer.from(calls.requests.at(-1)!.request.body).toString()).model
  assert.equal((await invokeProxy(proxy, makeProxyRequest({ headers, body }))).statusCode, 200)
  assert.equal(sentModel(), 'model-a')
  await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/route', body: routeBody({ kind: 'model', model: 'model-b' }) }))
  // An existing chat keeps the model it last used; only chats without one use the default.
  assert.equal((await invokeProxy(proxy, makeProxyRequest({ headers, body }))).statusCode, 200)
  assert.equal(sentModel(), 'model-a')
  assert.equal(calls.routing, 1)
  assert.equal((await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-vpr-session-id': randomUUID() }, body }))).statusCode, 200)
  assert.equal(sentModel(), 'model-b')
  // System-routed apps are only overridden by the chat's own model.
  assert.equal((await invokeProxy(proxy, makeProxyRequest({ headers: { ...headers, [SYSTEM_ROUTED_MODEL_HEADER]: '1' }, body: { ...body, model: 'connect-time-model' } }))).statusCode, 200)
  assert.equal(sentModel(), 'model-a')
})

test('gateway routing policy limits which sellers and models the router may recommend', async () => {
  const { proxy, peers, client } = makeRankedRoutingFixture([200], [])
  const offered: string[][] = []
  client.selectRoute = async (_request, _peers, context) => {
    offered.push(context.candidates.map(candidate => `${candidate.peerId}:${candidate.serviceId}`))
    return []
  }
  const request = { requestId: randomUUID(), method: 'POST', path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ model: 'antseed', messages: [{ role: 'user', content: 'Hello' }] })) }
  const dispatch = (requestPolicy: unknown) => (proxy as any)._dispatchViaModelRouter(makeProxyResponse(), {
    request, requiredParameters: [], requestPolicy, signal: new AbortController().signal,
    conversationIdentity: null, storedConversation: null, routingConversationKey: null,
  }, chatRouterSelection('a', 5), peers)
  await dispatch(null)
  await dispatch({ allowedPeerIds: [peers[1]!.peerId], allowedModels: ['model-b'] })
  assert.equal(offered[0]!.length, 6)
  assert.deepEqual(offered[1], [`${peers[1]!.peerId}:model-b`])
})

test('explicit routing-service target and tradeoff survive the local state-file round trip', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-client-selection-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const { proxy } = makeRankedRoutingFixture([200])
  const client = (proxy as any)._modelRoutingClient as ModelRoutingClientApi
  const stateFile = join(directory, 'buyer.state.json')
  ;(proxy as any)._stateFile = stateFile
  const selection = { kind: 'router', service: { peerId: 'c'.repeat(40), provider: 'alpha', serviceId: 'alpha-route' }, options: { cost_quality_tradeoff: 9 } }
  const response = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/route', body: routeBody(selection) }))
  assert.equal(response.statusCode, 200, response.body)
  assert.deepEqual(JSON.parse(await readFile(stateFile, 'utf8')).defaultRouter, routeBody(selection).router)
  const restarted = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 }, port: 0, dataDir: directory, node: { router: permissiveRouter() } as any, modelRoutingClient: client })
  await (restarted as any)._reloadSessionOverrides()
  const restored = await invokeProxy(restarted, makeProxyRequest({ path: '/_antseed/route', method: 'GET' }))
  assert.deepEqual(JSON.parse(restored.body).router, routeBody(selection).router)
})

test('saved default routes restore a router and ignore an invalid or conflicting one', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-router-state-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const { proxy } = makeRankedRoutingFixture([200])
  const stateFile = join(directory, 'buyer.state.json')
  ;(proxy as any)._stateFile = stateFile
  const selection = chatRouterSelection('a', 5)
  const { router } = routeBody(selection)
  await writeFile(stateFile, JSON.stringify({ defaultRoutedModel: null, defaultRouter: router }))
  await (proxy as any)._reloadSessionOverrides()
  assert.deepEqual((proxy as any)._defaultRouter, selection)
  await writeFile(stateFile, JSON.stringify({ defaultRoutedModel: 'saved-model', defaultRouter: router }))
  await (proxy as any)._reloadSessionOverrides()
  assert.deepEqual([(proxy as any)._defaultRoutedModel, (proxy as any)._defaultRouter], ['saved-model', null])
  for (const invalid of ['model-a', [], { service: null }]) {
    await writeFile(stateFile, JSON.stringify({ defaultRouter: invalid }))
    await (proxy as any)._reloadSessionOverrides()
    assert.deepEqual([(proxy as any)._defaultRoutedModel, (proxy as any)._defaultRouter], [null, null])
  }
})

test('config reload updates eligibility policy without replacing the active routing selection', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-client-config-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const { proxy } = makeRankedRoutingFixture([200])
  const path = join(directory, 'config.json')
  ;(proxy as any)._configPath = path
  ;(proxy as any)._mergeStateFile = async () => { assert.fail('Config reload must not persist selection') }
  const service = { peerId: 'c'.repeat(40), provider: 'alpha', serviceId: 'alpha-route' }
  const activeSelection = { kind: 'router', service, options: { cost_quality_tradeoff: 5 } }
  setRouter(proxy, activeSelection)
  for (const maxInputUsdPerMillion of [15, 25]) {
    const routingPreferences = { ...priceAndTrustPreferences, maxInputUsdPerMillion }
    await writeFile(path, JSON.stringify({ buyer: { routingPreferences } }))
    await (proxy as any)._reloadRoutingPreferences()
    assert.deepEqual((proxy as any)._defaultRouter, activeSelection)
    assert.deepEqual((proxy as any)._routingPreferences, routingPreferences)
  }
})

test('routing observations use successful native usage and isolate child sessions from their parent', async () => {
  const { proxy, peers } = makeRankedRoutingFixture([200])
  const client = (proxy as any)._modelRoutingClient as ModelRoutingClientApi
  const usage: unknown[] = []
  const conversationKeys: Array<string | null> = []
  const select = client.selectRoute!
  client.selectRoute = (request, available, context) => {
    conversationKeys.push(context.conversationKey)
    return select(request, available, context)
  }
  client.recordUsage = observation => { usage.push(observation) }
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: SerializedHttpRequest) => ({
    requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' },
    body: Buffer.from('{"usage":{"prompt_tokens":100,"completion_tokens":10,"prompt_tokens_details":{"cached_tokens":80}}}'),
  })
  const parent = randomUUID()
  const child = randomUUID()
  const response = await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-session-id': child, 'x-parent-session-id': parent },
    body: { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(usage.length, 1)
  const observation = usage[0] as { conversationKey: string; inputTokens: number; cachedInputTokens: number; peerId: string; serviceId: string }
  assert.equal(observation.conversationKey, conversationKeys[0])
  assert.ok(observation.conversationKey.endsWith(`:${child}`))
  assert.equal(observation.inputTokens, 100)
  assert.equal(observation.cachedInputTokens, 80)
  assert.equal(observation.peerId, peers[0]!.peerId)
  assert.equal(observation.serviceId, 'model-a')
})

test('direct-model inference reports cache observations only while a router is configured', async () => {
  const { proxy, client, calls } = makeRankedRoutingFixture([200])
  const observations: unknown[] = []
  client.recordUsage = observation => { observations.push(observation) }
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: SerializedHttpRequest) => ({
    requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' },
    body: Buffer.from('{"usage":{"prompt_tokens":100,"completion_tokens":10,"prompt_tokens_details":{"cached_tokens":80}}}'),
  })
  const send = (content: string) => invokeProxy(proxy, makeProxyRequest({ headers: { 'x-session-id': randomUUID() },
    body: { model: 'model-a', messages: [{ role: 'user', content }] },
  }))
  // A router is the default, but this request names a model: no recommendation is bought.
  const response = await send('Hello')
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(calls.routing, 0)
  assert.equal(observations.length, 1)
  assert.equal((observations[0] as { cachedInputTokens: number }).cachedInputTokens, 80)
  client.recordUsage = () => { throw new Error('Observation failure must not fail inference') }
  assert.equal((await send('Hello again')).statusCode, 200)
  // Without any router, responses are not parsed for router cache observations.
  client.recordUsage = observation => { observations.push(observation) }
  setDefaultModel(proxy, 'model-a')
  assert.equal((await send('No router')).statusCode, 200)
  assert.equal(observations.length, 1)
})

test('changing model selection affects the next request without cancelling the current decision', async () => {
  const { proxy, calls, peers } = makeRankedRoutingFixture([200, 200])
  const client = (proxy as any)._modelRoutingClient as ModelRoutingClientApi
  let started!: () => void
  const ready = new Promise<void>(resolve => { started = resolve })
  let receivedSignal: AbortSignal | undefined
  let finish!: () => void
  client.selectRoute = async (_request, _peers, context) => {
    receivedSignal = context.signal
    started()
    return new Promise(resolve => { finish = () => {
      const routes = [{ serviceId: 'model-a', peerId: peers[0]!.peerId }]
      assert.equal(context.acceptRecommendations(routes), true)
      resolve(routes)
    } })
  }
  ;(proxy as any)._mergeStateFile = async () => {}
  const pending = invokeProxy(proxy, makeProxyRequest({ body: { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }] } }))
  await ready
  const change = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/route', body: routeBody({ kind: 'model', model: 'model-b' }) }))
  assert.equal(change.statusCode, 200)
  assert.equal(receivedSignal!.aborted, false)
  finish()
  const response = await pending
  assert.equal(response.statusCode, 200)
  assert.equal(JSON.parse(Buffer.from(calls.requests[0]!.request.body).toString()).model, 'model-a')
  const next = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'antseed', messages: [{ role: 'user', content: 'Next' }] } }))
  assert.equal(next.statusCode, 200)
  assert.equal(JSON.parse(Buffer.from(calls.requests[1]!.request.body).toString()).model, 'model-b')
})

test('client disconnect still cancels a pending routing decision', { timeout: 5_000 }, async () => {
  const { proxy, calls } = makeRankedRoutingFixture([200])
  const client = (proxy as any)._modelRoutingClient as ModelRoutingClientApi
  let started!: () => void
  const ready = new Promise<void>(resolve => { started = resolve })
  let receivedSignal: AbortSignal | undefined
  client.selectRoute = async (_request, _peers, context) => {
    receivedSignal = context.signal
    started()
    return new Promise(() => {})
  }
  const response = makeProxyResponse()
  let disconnect!: () => void
  response.once = (...args: unknown[]) => {
    if (args[0] === 'close') disconnect = args[1] as () => void
    return response
  }
  const pending = (proxy as any)._handleRequest(makeProxyRequest({ body: {
    model: 'antseed', messages: [{ role: 'user', content: 'Hello' }],
  } }), response)
  await ready
  disconnect()
  await pending
  assert.equal(receivedSignal!.aborted, true)
  assert.equal(calls.requests.length, 0)
})

for (const model of ['model-a', 'antseed']) {
  test(`client disconnect cancels inference for ${model === 'antseed' ? 'client' : 'direct model'} dispatch`, { timeout: 5_000 }, async () => {
    const { proxy, calls } = makeRankedRoutingFixture([200])
    let started!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    let receivedSignal: AbortSignal | undefined
    let inferenceCalls = 0
    ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, _request: SerializedHttpRequest, options: { signal: AbortSignal }) => {
      inferenceCalls += 1
      receivedSignal = options.signal
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('Client disconnected')), { once: true })
        started()
      })
    }
    const response = makeProxyResponse()
    let disconnect!: () => void
    response.once = (...args: unknown[]) => {
      if (args[0] === 'close') disconnect = args[1] as () => void
      return response
    }
    const pending = (proxy as any)._handleRequest(makeProxyRequest({ body: {
      model, messages: [{ role: 'user', content: 'Hello' }],
    } }), response)
    await ready
    disconnect()
    await pending
    assert.equal(receivedSignal!.aborted, true)
    assert.equal(inferenceCalls, 1)
    assert.equal(calls.routing, model === 'antseed' ? 1 : 0)
  })
}

for (const status of [401, 403, 429, 500, 502, 503]) {
  test(`ranked routing falls back after ${status} with one routing call and separate inference IDs`, async () => {
    const { proxy, peers, calls } = makeRankedRoutingFixture([status, 200])
    const body = { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }], temperature: 0.2 }
    const response = await invokeProxy(proxy, makeProxyRequest({ body }))
    assert.equal(response.statusCode, 200, response.body)
    assert.equal(calls.routing, 1)
    assert.deepEqual(calls.requests.map(entry => entry.peer.peerId), [peers[0]!.peerId, peers[1]!.peerId])
    assert.equal(new Set(calls.requests.map(entry => entry.request.requestId)).size, 2)
    assert.deepEqual(calls.requests.map(entry => JSON.parse(Buffer.from(entry.request.body).toString())), [
      { ...body, model: 'model-a' }, { ...body, model: 'model-b' },
    ])
  })
}

for (const status of [400, 402, 404, 408, 422, 504]) {
  test(`ranked routing stops on ${status} without another purchase or inference attempt`, async () => {
    const { proxy, calls } = makeRankedRoutingFixture([status, 200])
    const response = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'antseed', messages: [] } }))
    assert.equal(response.statusCode, status, response.body)
    assert.equal(calls.routing, 1)
    assert.equal(calls.requests.length, 1)
  })
}

for (const recommended of ['seller', 'model'] as const) {
  test(`a recommended ${recommended}'s 200 that says it failed never moves to the next recommendation: it may be charged for`, async () => {
    const { proxy, calls } = makeRankedRoutingFixture([], recommended === 'seller' ? undefined : [
      { serviceId: 'model-a' },
      { serviceId: 'model-b', peerId: 'b'.repeat(40) },
    ])
    ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
      calls.requests.push({ peer, request })
      return jsonResponse(request.requestId, 200, { error: { code: 'server_error', message: 'backend failed' } })
    }
    if (recommended === 'model') {
      // The model's two other sellers fail their check, so the one extra attempt finds nobody.
      let checks = 0
      ;(proxy as any)._verifier = { require: true, prefer: ['antseed-verifier'] }
      ;(proxy as any)._verifyPeer = async () => {
        checks += 1
        const ok = checks !== 2 && checks !== 3
        return { ok, verified: ok }
      }
    }
    const response = await invokeProxy(proxy, makeProxyRequest({ path: '/v1/responses', body: { model: 'antseed', input: 'Hello' } }))
    assert.equal(response.statusCode, 424, response.body)
    assert.match(response.body, /could not complete this request/)
    assert.equal(calls.requests.length, 1)
  })
}

test('after a 200 that says it failed, other sellers\' refusals do not move to the next recommendation either', async () => {
  const { proxy } = makeRankedRoutingFixture([], [{ serviceId: 'model-a' }, { serviceId: 'model-b', peerId: 'b'.repeat(40) }])
  const models: string[] = []
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: SerializedHttpRequest) => {
    models.push(JSON.parse(Buffer.from(request.body).toString()).model)
    return models.length === 1
      ? jsonResponse(request.requestId, 200, { error: { code: 'server_error', message: 'backend failed' } })
      : jsonResponse(request.requestId, 503, { error: { message: 'busy' } })
  }
  const response = await invokeProxy(proxy, makeProxyRequest({ path: '/v1/responses', body: { model: 'antseed', input: 'Hello' } }))
  assert.equal(response.statusCode, 503, response.body)
  assert.equal(response.headers['x-should-retry'], 'false')
  assert.deepEqual(models, ['model-a', 'model-a', 'model-a'])
})

test('ranked routing exhausts only listed destinations and never purchases another decision', async () => {
  const { proxy, peers, calls } = makeRankedRoutingFixture([503, 503])
  const response = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'antseed', messages: [] } }))
  assert.equal(response.statusCode, 503)
  assert.equal(calls.routing, 1)
  assert.deepEqual(calls.requests.map(entry => entry.peer.peerId), [peers[0]!.peerId, peers[1]!.peerId])
})

test('ranked routing skips a recommendation that fails required verification', async () => {
  const { proxy, peers, calls } = makeRankedRoutingFixture([200])
  ;(proxy as any)._verifier = { require: true, prefer: ['antseed-verifier'] }
  const verifiedPeers: string[] = []
  ;(proxy as any)._verifyPeer = async (peer: PeerInfo) => {
    verifiedPeers.push(peer.peerId)
    return { ok: peer.peerId === peers[1]!.peerId, verified: peer.peerId === peers[1]!.peerId }
  }
  const response = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'antseed', messages: [] } }))
  assert.equal(response.statusCode, 200)
  assert.deepEqual(verifiedPeers, [peers[0]!.peerId, peers[1]!.peerId])
  assert.deepEqual(calls.requests.map(entry => entry.peer.peerId), [peers[1]!.peerId])
})

test('ranked routing can try another recommended model on the same peer with a new billing ID', async () => {
  const { proxy, calls } = makeRankedRoutingFixture([503, 200], [
    { serviceId: 'model-a', peerId: 'a'.repeat(40) },
    { serviceId: 'model-b', peerId: 'a'.repeat(40) },
    { serviceId: 'model-b', peerId: 'a'.repeat(40) },
  ])
  const response = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'antseed', messages: [] } }))
  assert.equal(response.statusCode, 200)
  assert.equal(calls.requests.length, 2)
  assert.equal(calls.requests[0]!.peer.peerId, calls.requests[1]!.peer.peerId)
  assert.notEqual(calls.requests[0]!.request.requestId, calls.requests[1]!.request.requestId)
})

test('ranked routing expands a model-only entry without widening an exact entry', async () => {
  const { proxy, calls } = makeRankedRoutingFixture([503, 503, 200], [
    { serviceId: 'model-a', peerId: 'b'.repeat(40) },
    { serviceId: 'model-b' },
  ])
  const response = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'antseed', messages: [] } }))
  assert.equal(response.statusCode, 200)
  const attempts = routedAttempts(calls.requests)
  assert.deepEqual(attempts[0], ['b'.repeat(40), 'model-a'])
  assert.deepEqual(attempts.filter(([, model]) => model === 'model-a'), [['b'.repeat(40), 'model-a']])
  const modelB = attempts.filter(([, model]) => model === 'model-b').map(([peerId]) => peerId)
  assert.ok(isRotatedPrefix(modelB, ['a', 'b', 'c'].map(seed => seed.repeat(40))), modelB.join(','))
})

test('model-only routing exhausts its allowed sellers before trying the next recommendation', async () => {
  const { proxy, calls } = makeRankedRoutingFixture([503, 503, 503, 200], [
    { serviceId: 'model-a' },
    { serviceId: 'model-b', peerId: 'b'.repeat(40) },
  ])
  const response = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'antseed', messages: [] } }))
  assert.equal(response.statusCode, 200)
  assert.equal(calls.routing, 1)
  const attempts = routedAttempts(calls.requests)
  const modelA = attempts.filter(([, model]) => model === 'model-a').map(([peerId]) => peerId)
  assert.equal(attempts.findIndex(([, model]) => model === 'model-b'), modelA.length)
  assert.ok(isRotatedPrefix(modelA, ['a', 'b', 'c'].map(seed => seed.repeat(40))) && modelA.length === 3, modelA.join(','))
  assert.deepEqual(attempts.filter(([, model]) => model === 'model-b'), [['b'.repeat(40), 'model-b']])
  // Sellers of one model share the recommendation's billing ID, as in normal model routing; each recommendation gets its own.
  assert.equal(new Set(calls.requests.map(entry => entry.request.requestId)).size, 2)
})

test('model-only routing uses the normal seller selection, restricted to allowed providers', async () => {
  const { proxy, peers, calls } = makeRankedRoutingFixture([200], [{ serviceId: 'model-a' }])
  peers[0]!.providers = ['blocked']
  const response = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'antseed', messages: [] } }))
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(calls.requests[0]!.request.headers['x-antseed-provider'], 'openai')
})

for (const failure of ['buyer', 'payment'] as const) {
  test(`model-only routing stops on ${failure} failures without trying another seller or recommendation`, async () => {
    const { proxy, calls } = makeRankedRoutingFixture([failure === 'payment' ? 402 : 503, 200], [
      { serviceId: 'model-a' },
      { serviceId: 'model-b', peerId: 'b'.repeat(40) },
    ])
    const sendRequest = (proxy as any)._node.sendRequest
    ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
      const response = await sendRequest(peer, request)
      if (failure === 'buyer') response.headers[ANTSEED_FAULT_ATTRIBUTION_HEADER] = 'buyer'
      return response
    }
    const response = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'antseed', messages: [] } }))
    assert.equal(response.statusCode, failure === 'payment' ? 402 : 503)
    assert.equal(calls.requests.length, 1)
    assert.equal(calls.routing, 1)
  })
}

for (const failure of ['transport', 'timeout'] as const) {
  test(`model-only routing retries other sellers like normal routing but never moves to the next recommendation after a ${failure}`, async () => {
    const { proxy, peers, calls } = makeRankedRoutingFixture([504, 504, 504, 200], [
      { serviceId: 'model-a' },
      { serviceId: 'model-b', peerId: 'b'.repeat(40) },
    ])
    const sendRequest = (proxy as any)._node.sendRequest
    ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
      const response = await sendRequest(peer, request)
      if (failure === 'transport') throw new Error('Connection closed after dispatch')
      return response
    }
    const response = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'antseed', messages: [] } }))
    assert.equal(response.statusCode, failure === 'transport' ? 502 : 504)
    const attempts = routedAttempts(calls.requests)
    assert.deepEqual(attempts.map(([, model]) => model), ['model-a', 'model-a', 'model-a'])
    assert.ok(isRotatedPrefix(attempts.map(([peerId]) => peerId), peers.map(peer => peer.peerId)))
    assert.equal(calls.routing, 1)
  })
}

test('ranked routing stops on buyer-attributed failures', async () => {
  const { proxy, calls } = makeRankedRoutingFixture()
  const sendRequest = (proxy as any)._node.sendRequest
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    const response = await sendRequest(peer, request)
    response.headers[ANTSEED_FAULT_ATTRIBUTION_HEADER] = 'buyer'
    return response
  }
  await invokeProxy(proxy, makeProxyRequest({ body: { model: 'antseed', messages: [] } }))
  assert.equal(calls.requests.length, 1)
})

test('ranked routing never retries an ambiguous transport failure', async () => {
  const { proxy, calls } = makeRankedRoutingFixture()
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    calls.requests.push({ peer, request })
    throw new Error('Connection closed after dispatch')
  }
  const response = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'antseed', messages: [] } }))
  assert.equal(response.statusCode, 502)
  assert.equal(calls.requests.length, 1)
})

test('ranked routing never falls back after streaming has started', async () => {
  const { proxy, calls } = makeRankedRoutingFixture()
  ;(proxy as any)._node.sendRequestStream = async (peer: PeerInfo, request: SerializedHttpRequest, callbacks: {
    onResponseStart: (response: SerializedHttpResponse, metadata: { streaming: boolean }) => void;
  }) => {
    calls.requests.push({ peer, request })
    callbacks.onResponseStart({ requestId: request.requestId, statusCode: 200,
      headers: { 'content-type': 'text/event-stream' }, body: Buffer.from('data: partial\n\n') }, { streaming: true })
    throw new Error('Stream disconnected')
  }
  const response = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'antseed', messages: [], stream: true } }))
  assert.equal(response.statusCode, 200)
  assert.match(response.body, /partial/)
  assert.equal(calls.requests.length, 1)
})

test('ranked routing can fall back before a requested stream starts', async () => {
  const { proxy, calls } = makeRankedRoutingFixture()
  ;(proxy as any)._node.sendRequestStream = async (peer: PeerInfo, request: SerializedHttpRequest, callbacks: {
    onResponseStart: (response: SerializedHttpResponse, metadata: { streaming: boolean }) => void;
  }) => {
    calls.requests.push({ peer, request })
    const response = { requestId: request.requestId, statusCode: calls.requests.length === 1 ? 503 : 200,
      headers: { 'content-type': 'text/event-stream' }, body: Buffer.from('data: response\n\n') }
    callbacks.onResponseStart(response, { streaming: response.statusCode === 200 })
    return response
  }
  const response = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'antseed', messages: [], stream: true } }))
  assert.equal(response.statusCode, 200)
  assert.equal(calls.requests.length, 2)
  assert.equal(calls.routing, 1)
})

test('ranked routing stops on cancellation between attempts', async () => {
  const { proxy, calls } = makeRankedRoutingFixture()
  const response = makeProxyResponse()
  const close: Array<() => void> = []
  response.once = (...args: unknown[]) => {
    if (args[0] === 'close') close.push(args[1] as () => void)
    return response
  }
  const sendRequest = (proxy as any)._node.sendRequest
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    const result = await sendRequest(peer, request)
    for (const listener of close) listener()
    return result
  }
  await (proxy as any)._handleRequest(makeProxyRequest({ body: { model: 'antseed', messages: [] } }), response)
  assert.equal(calls.requests.length, 1)
})

test('ranked inference attempts share conversation spend attribution without counting extra turns', async () => {
  const { proxy, calls, peers } = makeRankedRoutingFixture()
  const session = randomUUID()
  const sendRequest = (proxy as any)._node.sendRequest
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    const result = await sendRequest(peer, request)
    ;(proxy as any)._attributeSpend({ sellerPeerId: peer.peerId, requestId: request.requestId, amountUsdc: '1000',
      inputTokens: '1', cachedInputTokens: '0', outputTokens: '1', outputImages: '0' })
    return result
  }
  const response = await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-vpr-session-id': session },
    body: { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(response.statusCode, 200)
  const conversation = (proxy as any)._conversations.get(`vpr:${session}`)
  assert.equal(conversation.spentUsdc, '2000')
  assert.equal(conversation.requestCount, 1)
  assert.equal(conversation.lastModel, `${peers[1]!.peerId}@model-b`)
  assert.equal(conversation.lastRouter, `${'a'.repeat(40)}@alpha-route`)
  assert.equal(calls.requests.length, 2)
  // A turn the chat sends straight to a model clears the router, so the desktop shows no routed label.
  const direct = await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-vpr-session-id': session },
    body: { model: `${peers[0]!.peerId}@model-a`, messages: [{ role: 'user', content: 'Again' }] } }))
  assert.equal(direct.statusCode, 200, direct.body)
  assert.equal((proxy as any)._conversations.get(`vpr:${session}`).lastRouter, null)
})

function makeRoutingSpendFixture(options: { late?: boolean; rejected?: boolean; inferenceStatuses?: number[]; routingRequestId?: string } = {}) {
  const fixture = makeRankedRoutingFixture(options.inferenceStatuses ?? [200])
  const node = (fixture.proxy as any)._node
  const client = fixture.client
  const selectRoute = client.selectRoute.bind(client)
  const sendRequest = node.sendRequest
  const spend = (requestId: string, amountUsdc: string, inputTokens: string, cachedInputTokens = '0') => {
    ;(fixture.proxy as any)._attributeSpend({ sellerPeerId: fixture.peers[0]!.peerId, requestId, amountUsdc,
      inputTokens, cachedInputTokens, outputTokens: inputTokens, outputImages: '0' })
  }
  const pendingFees: string[] = []
  const snapshots: Array<{ spentUsdc: string; requestCount: number }> = []
  client.selectRoute = async (request: SerializedHttpRequest, peers: PeerInfo[], context: RouteSelectionContext) => {
    await context.sendRequest(peers[0]!, { ...request, requestId: options.routingRequestId ?? randomUUID(), path: '/_antseed/route' }, {})
    if (options.rejected) throw new Error('Recommendation rejected')
    return selectRoute(request, peers, context)
  }
  node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    if (request.path === '/_antseed/route') {
      pendingFees.push(request.requestId)
      if (!options.late && !options.rejected) spend(request.requestId, '1000', '9', '3')
      const tracked = (fixture.proxy as any)._requestConversations.get(request.requestId)
      if (tracked) {
        const conversation = (fixture.proxy as any)._conversations.get(tracked.convId)
        snapshots.push({ spentUsdc: conversation.spentUsdc, requestCount: conversation.requestCount })
      }
      return { requestId: request.requestId, statusCode: 200, headers: {}, body: new Uint8Array() }
    }
    const response = await sendRequest(peer, request)
    if (response.statusCode === 200) spend(request.requestId, '20000', '4')
    return response
  }
  return { ...fixture, pendingFees, snapshots, spend }
}

test('routing fees and reported tokens are attributed without counting an extra turn', async () => {
  const { proxy, snapshots } = makeRoutingSpendFixture()
  const session = randomUUID()
  const response = await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-vpr-session-id': session },
    body: { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(response.statusCode, 200)
  assert.deepEqual(snapshots, [{ spentUsdc: '1000', requestCount: 0 }])
  const conversation = (proxy as any)._conversations.get(`vpr:${session}`)
  assert.equal(conversation.spentUsdc, '21000')
  assert.equal(conversation.requestCount, 1)
  assert.equal(conversation.inputTokens, '13')
  assert.equal(conversation.cachedInputTokens, '3')
  assert.equal(conversation.outputTokens, '13')
})

test('late routing authorization is still attributed after inference finishes', async () => {
  const { proxy, pendingFees, spend } = makeRoutingSpendFixture({ late: true })
  const session = randomUUID()
  await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-vpr-session-id': session },
    body: { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal((proxy as any)._conversations.get(`vpr:${session}`).spentUsdc, '20000')
  spend(pendingFees[0]!, '1000', '0')
  const conversation = (proxy as any)._conversations.get(`vpr:${session}`)
  assert.equal(conversation.spentUsdc, '21000')
  assert.equal(conversation.requestCount, 1)
  assert.equal(conversation.inputTokens, '4')
  assert.equal(conversation.cachedInputTokens, '0')
  assert.equal(conversation.outputTokens, '4')
})

test('routing spend stays on the conversation when all inference destinations fail', async () => {
  const { proxy } = makeRoutingSpendFixture({ inferenceStatuses: [503, 503] })
  const session = randomUUID()
  const response = await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-vpr-session-id': session },
    body: { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(response.statusCode, 503)
  const conversation = (proxy as any)._conversations.get(`vpr:${session}`)
  assert.equal(conversation.spentUsdc, '1000')
  assert.equal(conversation.requestCount, 0)
  assert.equal(conversation.inputTokens, '9')
})

test('rejected routing responses do not invent a conversation charge', async () => {
  const { proxy, calls } = makeRoutingSpendFixture({ rejected: true })
  const session = randomUUID()
  const response = await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-vpr-session-id': session },
    body: { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(response.statusCode, 502)
  assert.equal(calls.requests.length, 0)
  const conversation = (proxy as any)._conversations.get(`vpr:${session}`)
  assert.equal(conversation.spentUsdc, '0')
  assert.equal(conversation.requestCount, 0)
})

test('simultaneous routing purchases on one seller remain attributed to separate chats', async () => {
  const { proxy } = makeRoutingSpendFixture()
  const sessions = [randomUUID(), randomUUID()]
  await Promise.all(sessions.map(session => invokeProxy(proxy, makeProxyRequest({ headers: { 'x-vpr-session-id': session },
    body: { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }] } }))))
  for (const session of sessions) {
    const conversation = (proxy as any)._conversations.get(`vpr:${session}`)
    assert.equal(conversation.spentUsdc, '21000')
    assert.equal(conversation.requestCount, 1)
  }
})

test('subagent routing fees roll up to the parent conversation', async () => {
  const { proxy } = makeRoutingSpendFixture()
  const parent = randomUUID()
  const child = randomUUID()
  await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-session-id': child, 'x-parent-session-id': parent },
    body: { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }] } }))
  const conversations = (proxy as any)._conversations.list().filter((conversation: { sessionKey: string }) => conversation.sessionKey === parent)
  assert.equal(conversations.length, 1)
  assert.equal(conversations[0].spentUsdc, '21000')
  assert.equal(conversations[0].requestCount, 1)
})

test('ordinary requests keep attributing spend after the conversation already exists', async () => {
  const { proxy, calls } = makeRoutingSpendFixture()
  ;setDefaultModel(proxy, null)
    const session = randomUUID()
  for (const message of ['Hello', 'Follow up']) {
    const response = await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-vpr-session-id': session },
      body: { model: 'model-a', messages: [{ role: 'user', content: message }] } }))
    assert.equal(response.statusCode, 200, response.body)
  }
  const conversation = (proxy as any)._conversations.get(`vpr:${session}`)
  assert.equal(calls.routing, 0)
  assert.equal(conversation.spentUsdc, '40000')
  assert.equal(conversation.requestCount, 2)
  assert.equal(conversation.inputTokens, '8')
})

test('model and routing requests use the same duplicate tracking guard', () => {
  const proxy = makeBuyerProxyWithPeers([]) as any
  for (const purpose of [undefined, 'routing']) {
    const requestId = randomUUID()
    proxy._trackRequestConversation(requestId, 'first-chat', [], { purpose })
    const original = proxy._requestConversations.get(requestId)
    assert.throws(() => proxy._trackRequestConversation(requestId, 'other-chat', [], { purpose }), /Request ID already tracked/)
    assert.equal(proxy._requestConversations.get(requestId), original)
    assert.equal(original.convId, 'first-chat')
  }
})

test('reused routing IDs cannot move a late payment into another conversation', async () => {
  const { proxy, spend } = makeRoutingSpendFixture({ late: true, routingRequestId: randomUUID() })
  const first = randomUUID()
  const second = randomUUID()
  const firstResponse = await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-vpr-session-id': first },
    body: { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(firstResponse.statusCode, 200)
  const routingId = [...(proxy as any)._requestConversations.entries()]
    .find(([, entry]: any) => entry.convId === `vpr:${first}` && entry.purpose === 'routing')![0]
  const secondResponse = await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-vpr-session-id': second },
    body: { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(secondResponse.statusCode, 502)
  assert.match(secondResponse.body, /already tracked/)
  spend(routingId, '1000', '0')
  assert.equal((proxy as any)._conversations.get(`vpr:${first}`).spentUsdc, '21000')
  assert.equal((proxy as any)._conversations.get(`vpr:${second}`).spentUsdc, '0')
})
for (const provider of ['venice'] as const) {
  test(`native ${provider} routes concurrent jobs independently, persist before returning, and survive pin changes`, async () => {
    const protocol = 'venice-video'
    const resourceId = (suffix: string) => `task-${suffix}`
    const statusPath = '/api/v1/video/retrieve'
    const directory = await mkdtemp(join(tmpdir(), 'native-video-routes-'))
    try {
      const peers = [makePeer('a', [provider]), makePeer('b', [provider])]
      for (const [index, peer] of peers.entries()) {
        peer.providerServiceApiProtocols = { [provider]: { services: { [`model-${index}`]: [protocol] } } }
      }
      const proxy = makeBuyerProxyWithPeers(peers, peers, permissiveRouter())
      ;(proxy as any)._stateDir = directory
      ;(proxy as any)._stateFile = join(directory, 'buyer.state.json')
      await writeFile(join(directory, 'buyer.state.json'), JSON.stringify({ unrelated: 'preserved' }))
      const calls: Array<{ peer: string; path: string; service?: string; provider?: string }> = []
      const send = async (peer: PeerInfo, request: { requestId: string; method: string; path: string; headers: Record<string, string> }) => {
        calls.push({ peer: peer.peerId, path: request.path, service: request.headers['x-antseed-service'], provider: request.headers['x-antseed-provider'] })
        if (request.method === 'POST' && peer === peers[0]) await new Promise(resolve => setTimeout(resolve, 10))
        return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ queue_id: resourceId(peer.peerId[0]!) })) }
      }
      ;(proxy as any)._node.sendRequest = send
      ;(proxy as any)._node.sendRequestStream = send
      const submissions = await Promise.all([0, 1].map(index => invokeProxy(proxy, makeProxyRequest({ path: '/api/v1/video/queue', body: { model: `model-${index}`, duration: '8s', prompt: 'cat' } }))))
      assert.deepEqual(submissions.map(result => result.statusCode), [200, 200])
      const state = JSON.parse(await readFile(join(directory, 'buyer.state.json'), 'utf8'))
      assert.equal(state.unrelated, 'preserved')
      assert.equal(state.resourceRoutes.length, 2)
      const restored = new ResourceRoutes()
      restored.hydrate(state.resourceRoutes)
      const restarted = makeBuyerProxyWithPeers(peers, peers, permissiveRouter())
      ;(restarted as any)._stateDir = directory
      ;(restarted as any)._stateFile = join(directory, 'buyer.state.json')
      ;(restarted as any)._resourceRoutes = restored
      ;(restarted as any)._node.sendRequest = (proxy as any)._node.sendRequest
      ;(restarted as any)._node.sendRequestStream = (proxy as any)._node.sendRequestStream
      ;(restarted as any)._pinnedPeer = peers[1]!.peerId
      ;(restarted as any)._defaultRoutedModel = `${peers[1]!.peerId}@unrelated-chat-model`
      for (const [index, suffix] of ['a', 'b'].entries()) {
        const result = await invokeProxy(restarted, makeProxyRequest({ method: 'POST', path: statusPath, body: { model: `model-${index}`, queue_id: resourceId(suffix) } }))
        assert.equal(result.statusCode, 200)
        assert.equal(calls.at(-1)?.peer, peers[index]!.peerId)
        assert.equal(calls.at(-1)?.service, `model-${index}`)
        assert.equal(calls.at(-1)?.provider, provider)
      }
      const recorded = await invokeProxy(restarted, makeProxyRequest({ method: 'POST', path: statusPath, body: { model: 'model-0', queue_id: resourceId('a') }, headers: { 'x-antseed-pin-peer': peers[1]!.peerId } }))
      assert.equal(recorded.statusCode, 200)
      assert.equal(calls.at(-1)?.peer, peers[0]!.peerId)
      await (proxy as any)._stateWriteChain
      await (restarted as any)._stateWriteChain
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 3 })
    }
  })
}

test('native video resolves antseed and peer-pinned models like images', async () => {
  const cases = [
    { provider: 'venice', protocol: 'venice-video', path: '/api/v1/video/queue', acceptance: { queue_id: 'queue' } },
  ] as const
  for (const { provider, protocol, path, acceptance } of cases) {
    const peers = [makePeer('a', [provider]), makePeer('b', [provider])]
    for (const peer of peers) peer.providerServiceApiProtocols = { [provider]: { services: { 'video-model': [protocol] } } }
    for (const model of ['antseed', `${peers[1]!.peerId}@video-model`]) {
      const proxy = makeBuyerProxyWithPeers(peers, peers, permissiveRouter())
      ;(proxy as any)._defaultRoutedModel = `${peers[1]!.peerId}@video-model`
      ;(proxy as any)._persistResourceRoutes = async () => {}
      const sent: Array<{ peer: string; model: string; custom: unknown }> = []
      ;(proxy as any)._node.sendRequest = async (selected: PeerInfo, request: { requestId: string; body: Uint8Array }) => {
        const body = JSON.parse(Buffer.from(request.body).toString())
        sent.push({ peer: selected.peerId, model: body.model, custom: body.custom })
        return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(acceptance)) }
      }
      const response = await invokeProxy(proxy, makeProxyRequest({ path, body: { model, prompt: 'cat', duration: 5, custom: { prompt: '猫' } } }))
      assert.equal(response.statusCode, 200, response.body)
      assert.deepEqual(sent, [{ peer: peers[1]!.peerId, model: 'video-model', custom: { prompt: '猫' } }])
    }
  }
})

test('video edits route automatically only to sellers whose model lists the source video field', async () => {
  const peer = (seed: string, reputation: number, supportedParameters: string[]) => {
    const p = makePeer(seed, ['fal'])
    p.reputationScore = reputation
    p.providerServiceApiProtocols = { fal: { services: { 'edit-model': ['fal-video'] } } }
    p.providerServiceCapabilities = { fal: { services: { 'edit-model': { outputs: ['video'], supportedParameters } as any } } }
    return p
  }
  const textOnly = peer('a', 95, ['image_url', 'prompt'])
  const edits = peer('b', 50, ['prompt', 'video_url'])
  const selected: string[] = []
  const route = async (peers: PeerInfo[], body: Record<string, unknown>) => {
    const proxy = makeBuyerProxyWithPeers(peers, peers, permissiveRouter() as any)
    ;(proxy as any)._persistResourceRoutes = async () => {}
    ;(proxy as any)._node.sendRequest = async (selectedPeer: PeerInfo, request: { requestId: string }) => {
      selected.push(selectedPeer.peerId)
      return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ request_id: `job-${selected.length}` })) }
    }
    return invokeProxy(proxy, makeProxyRequest({ path: '/fal/v1/video/queue', body: { model: 'edit-model', prompt: 'swap the dancer', duration: 12, ...body } }))
  }

  selected.length = 0
  assert.equal((await route([textOnly, edits], { video_url: 'https://example.com/a.mp4' })).statusCode, 200)
  assert.deepEqual(selected, [edits.peerId])

  // Without a source video the highest-reputation seller still wins.
  selected.length = 0
  assert.equal((await route([textOnly, edits], {})).statusCode, 200)
  assert.deepEqual(selected, [textOnly.peerId])

  selected.length = 0
  const refused = await route([textOnly], { video_url: 'https://example.com/a.mp4' })
  assert.equal(refused.statusCode, 422)
  assert.equal(JSON.parse(refused.body).error.code, 'required_capability_unavailable')
  assert.match(JSON.parse(refused.body).error.message, /required parameter\(s\): video_url/)
  assert.deepEqual(selected, [])
})

test('native video retrieves use the buyer identity that created the job', async () => {
  const peer = makePeer('a', ['venice'])
  peer.providerServiceApiProtocols = { venice: { services: { 'video-model': ['venice-video'] } } }
  const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
  ;(proxy as any)._persistResourceRoutes = async () => {}
  ;(proxy as any)._mayUseBuyerIdentity = () => true
  ;(proxy as any)._resolveBuyerIdentity = async (name: string | undefined) => name ?? null
  const identities: Array<{ path: string; identity: unknown }> = []
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: SerializedHttpRequest, options: { buyerIdentity?: string }) => {
    identities.push({ path: request.path, identity: options?.buyerIdentity })
    return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ queue_id: 'job' })) }
  }
  ;(proxy as any)._node.sendRequestStream = async (_peer: PeerInfo, request: SerializedHttpRequest, _callbacks: unknown, options: { buyerIdentity?: string }) => {
    identities.push({ path: request.path, identity: options?.buyerIdentity })
    return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ status: 'PROCESSING' })) }
  }
  const headers = { 'x-antseed-buyer-identity': 'team-a' }
  const queued = await invokeProxy(proxy, makeProxyRequest({ path: '/api/v1/video/queue', body: { model: 'video-model', prompt: 'cat', duration: '5s' }, headers }))
  assert.equal(queued.statusCode, 200, queued.body)
  const status = await invokeProxy(proxy, makeProxyRequest({ method: 'POST', path: '/api/v1/video/retrieve', body: { model: 'video-model', queue_id: 'job' }, headers }))
  assert.equal(status.statusCode, 200, status.body)
  assert.deepEqual(identities, [
    { path: '/api/v1/video/queue', identity: 'team-a' },
    { path: '/api/v1/video/retrieve', identity: 'team-a' },
  ])
})

test('native video retrieves pin the seller service id even when the job was created under an alias', async () => {
  const peer = makePeer('a', ['fal'])
  peer.providerServiceApiProtocols = { fal: { services: { 'vendor/video-model/text-to-video': ['fal-video'] } } }
  const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
  ;(proxy as any)._persistResourceRoutes = async () => {}
  const pinned: Array<{ path: string; service: string | undefined }> = []
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: SerializedHttpRequest) => {
    pinned.push({ path: request.path, service: request.headers['x-antseed-service'] })
    return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ request_id: 'job' })) }
  }
  ;(proxy as any)._node.sendRequestStream = async (_peer: PeerInfo, request: SerializedHttpRequest) => {
    pinned.push({ path: request.path, service: request.headers['x-antseed-service'] })
    return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ status: 'PROCESSING' })) }
  }
  const queued = await invokeProxy(proxy, makeProxyRequest({ path: '/fal/v1/video/queue', body: { model: `${peer.peerId}@video-model-text-to-video`, prompt: 'cat' } }))
  assert.equal(queued.statusCode, 200, queued.body)
  const status = await invokeProxy(proxy, makeProxyRequest({ method: 'POST', path: '/fal/v1/video/retrieve', body: { model: `${peer.peerId}@video-model-text-to-video`, request_id: 'job' } }))
  assert.equal(status.statusCode, 200, status.body)
  assert.equal(pinned[1]?.path, '/fal/v1/video/retrieve')
  assert.equal(pinned[1]?.service, 'vendor/video-model/text-to-video')
})

test('a video create passes the caller spend cap to the buyer and never to the seller', async () => {
  const peer = makePeer('a', ['venice'])
  peer.providerServiceApiProtocols = { venice: { services: { 'video-model': ['venice-video'] } } }
  const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
  ;(proxy as any)._persistResourceRoutes = async () => {}
  const sent: Array<{ path: string; cap: unknown; header: unknown }> = []
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: SerializedHttpRequest, options: { maxVideoCostUsdc?: bigint }) => {
    sent.push({ path: request.path, cap: options?.maxVideoCostUsdc, header: request.headers['x-antseed-max-video-usdc'] })
    return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json', 'x-antseed-video-price-usdc': '650000' }, body: Buffer.from(JSON.stringify({ queue_id: 'job' })) }
  }
  for (const cap of ['1500000', 'lots']) {
    const queued = await invokeProxy(proxy, makeProxyRequest({ path: '/api/v1/video/queue', body: { model: 'video-model', prompt: 'cat', duration: '5s' }, headers: { 'x-antseed-max-video-usdc': cap } }))
    assert.equal(queued.statusCode, 200, queued.body)
    // The accepted job's price reaches the caller, so a gateway can keep it reserved until delivery.
    assert.equal(queued.headers['x-antseed-video-price-usdc'], '650000')
  }
  assert.deepEqual(sent, [
    { path: '/api/v1/video/queue', cap: 1_500_000n, header: undefined },
    { path: '/api/v1/video/queue', cap: undefined, header: undefined },
  ])
})

test('an unknown video job is not said to be retired while the saved routes could not be read', async () => {
  const peer = makePeer('a', ['venice'])
  peer.providerServiceApiProtocols = { venice: { services: { 'video-model': ['venice-video'] } } }
  const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
  const retrieve = () => invokeProxy(proxy, makeProxyRequest({ method: 'POST', path: '/api/v1/video/retrieve', body: { model: 'video-model', queue_id: 'job' } }))
  const known = await retrieve()
  assert.equal(known.statusCode, 404)
  assert.equal(known.headers['x-antseed-video-job-retired'], '1', 'with the routes read, an unknown job can never be charged')
  // Its route may be in the file that could not be read, and come back on the next start.
  ;(proxy as any)._resourceRoutesUnread = true
  const unread = await retrieve()
  assert.equal(unread.statusCode, 404)
  assert.equal(JSON.parse(unread.body).error.code, 'video_route_not_found')
  assert.equal(unread.headers['x-antseed-video-job-retired'], undefined)
})

test('a video job that reports failed is retired: later retrieves never reach the seller, so it cannot be charged', async () => {
  for (const upstream of [{ status: 'FAILED' }, { status: 'COMPLETED' }]) {
    const peer = makePeer('a', ['venice'])
    peer.providerServiceApiProtocols = { venice: { services: { 'video-model': ['venice-video'] } } }
    const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
    let persisted = 0
    ;(proxy as any)._persistResourceRoutes = async () => { persisted += 1 }
    ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: SerializedHttpRequest) =>
      ({ requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ queue_id: 'job' })) })
    let retrieves = 0
    ;(proxy as any)._node.sendRequestStream = async (_peer: PeerInfo, request: SerializedHttpRequest) => {
      retrieves += 1
      return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(upstream)) }
    }
    assert.equal((await invokeProxy(proxy, makeProxyRequest({ path: '/api/v1/video/queue', body: { model: 'video-model', prompt: 'cat', duration: '5s' } }))).statusCode, 200)
    const retrieve = () => invokeProxy(proxy, makeProxyRequest({ method: 'POST', path: '/api/v1/video/retrieve', body: { model: 'video-model', queue_id: 'job' } }))
    const failed = await retrieve()
    assert.equal(failed.statusCode, 200)
    assert.equal(JSON.parse(failed.body).status, 'failed')
    assert.equal(failed.headers['x-antseed-video-job-retired'], '1', 'a gateway may release the job')
    const after = await retrieve()
    assert.equal(after.statusCode, 404, after.body)
    assert.equal(JSON.parse(after.body).error.code, 'video_route_not_found')
    assert.equal(after.headers['x-antseed-video-job-retired'], '1')
    assert.equal(retrieves, 1, 'the retired job is never sent to the seller again')
    assert.equal(persisted, 2, 'the route is saved when accepted and again when retired')
  }
})

/** Answers every request the proxy sends to a seller with an empty success, handing it to `onRequest` first. */
function captureProxyRequests(proxy: BuyerProxy, onRequest: (request: SerializedHttpRequest) => void): void {
  const capture = async (_peer: PeerInfo, request: SerializedHttpRequest) => {
    onRequest(request)
    return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{}') }
  }
  ;(proxy as any)._node.sendRequest = capture
  ;(proxy as any)._node.sendRequestStream = capture
}

// The seller refuses a body that names more than one service, so what the proxy
// sends must name exactly the service it routed to, read by the seller's own reader.
for (const [label, fields] of [
  ['a model', (_peer: string) => ({ model: 'glm-5' })],
  ['a model spelled differently from the service', (_peer: string) => ({ model: 'GLM-5' })],
  ['service and model together', (_peer: string) => ({ service: 'glm-5', model: 'glm-5' })],
  ['a pinned model', (peer: string) => ({ model: `${peer}@glm-5` })],
  ['a pinned model spelled differently', (peer: string) => ({ model: `${peer}@GLM-5` })],
  ['a pinned service', (peer: string) => ({ service: `${peer}@glm-5` })],
  ['a pinned model next to its service', (peer: string) => ({ model: `${peer}@glm-5`, service: 'glm-5' })],
  ['a model next to the service it routes by', (_peer: string) => ({ model: 'other-model', service: 'glm-5' })],
] as const) {
  test(`a request with ${label} reaches the seller naming the routed service`, async () => {
    const peer = makePeer('a', ['openai'])
    peer.providerServiceApiProtocols = { openai: { services: { 'glm-5': ['openai-chat-completions'] } } }
    const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
    let sent: SerializedHttpRequest | undefined
    captureProxyRequests(proxy, (request) => { sent = request })
    const response = await invokeProxy(proxy, makeProxyRequest({ body: { ...fields(peer.peerId), messages: [] } }))
    assert.equal(response.statusCode, 200, response.body)
    assert.equal(requestBodyService(sent!), 'glm-5')
  })
}

// The proxy reads a model only from a body labelled JSON or multipart, so such a request needs a pinned peer.
// The seller reads a body as JSON under any content type but multipart/form-data, as it did before it checked for one service.
for (const contentType of ['text/plain;charset=UTF-8', 'application/x-www-form-urlencoded']) {
  test(`a JSON request sent as ${contentType} to a pinned peer reaches the seller naming the routed service`, async () => {
    const peer = makePeer('a', ['openai'])
    peer.providerServiceApiProtocols = { openai: { services: { 'glm-5': ['openai-chat-completions'] } } }
    const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
    let sent: SerializedHttpRequest | undefined
    captureProxyRequests(proxy, (request) => { sent = request })
    const response = await invokeProxy(proxy, makeProxyRequest({ headers: { 'content-type': contentType, 'x-antseed-pin-peer': peer.peerId }, body: { model: 'glm-5', messages: [] } }))
    assert.equal(response.statusCode, 200, response.body)
    assert.equal(sent!.headers['content-type'], contentType)
    assert.equal(requestBodyService(sent!), 'glm-5')
  })
}

test('a multipart request reaches the seller naming the routed service', async () => {
  const boundary = 'form-boundary'
  const peer = makePeer('a', ['openai'])
  peer.providerServiceApiProtocols = { openai: { services: { 'image-model': ['openai-images'] } } }
  peer.providerServiceCapabilities = { openai: { services: { 'image-model': { outputs: ['image'], supportedParameters: ['image'] } } } }
  for (const model of ['image-model', `${peer.peerId}@image-model`]) {
    const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
    let sent: SerializedHttpRequest | undefined
    captureProxyRequests(proxy, (request) => { sent = request })
    const response = await invokeProxy(proxy, makeProxyRequest({
      path: '/v1/images/edits',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      rawBody: `--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\n${model}\r\n--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="a.png"\r\nContent-Type: image/png\r\n\r\nPNG\r\n--${boundary}--\r\n`,
    }))
    assert.equal(response.statusCode, 200, response.body)
    assert.equal(requestBodyService(sent!), 'image-model')
  }
})

function failingVideoProxy(persist: () => Promise<void>, answer: (call: number) => Promise<object>) {
  const peer = makePeer('a', ['venice'])
  peer.providerServiceApiProtocols = { venice: { services: { 'video-model': ['venice-video'] } } }
  const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
  ;(proxy as any)._persistResourceRoutes = persist
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: SerializedHttpRequest) =>
    ({ requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ queue_id: 'job' })) })
  const calls = { retrieves: 0 }
  ;(proxy as any)._node.sendRequestStream = async (_peer: PeerInfo, request: SerializedHttpRequest) => {
    const body = await answer(++calls.retrieves)
    return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(body)) }
  }
  const create = () => invokeProxy(proxy, makeProxyRequest({ path: '/api/v1/video/queue', body: { model: 'video-model', prompt: 'cat', duration: '5s' } }))
  const retrieve = () => invokeProxy(proxy, makeProxyRequest({ method: 'POST', path: '/api/v1/video/retrieve', body: { model: 'video-model', queue_id: 'job' } }))
  return { create, retrieve, calls }
}

test('a retrieve queued behind one that retires the job as failed never reaches the seller', async () => {
  const video = failingVideoProxy(async () => {}, async (call) => {
    if (call === 1) await new Promise((resolve) => setTimeout(resolve, 30))
    return { status: 'FAILED' }
  })
  assert.equal((await video.create()).statusCode, 200)
  const [first, second] = await Promise.all([video.retrieve(), video.retrieve()])
  assert.equal(JSON.parse(first.body).status, 'failed')
  assert.equal(second.statusCode, 404, second.body)
  assert.equal(video.calls.retrieves, 1)
})

test('a retrieve that arrives while a retirement is being saved waits, and keeps the job if the save fails', async () => {
  let rejectWrite: (error: Error) => void = () => {}
  let writes = 0
  const video = failingVideoProxy(
    () => {
      writes += 1
      // The create's write succeeds; the retirement's write is held, then fails.
      return writes === 1 ? Promise.resolve() : new Promise<void>((_resolve, reject) => { rejectWrite = reject })
    },
    async (call) => (call === 1 ? { status: 'FAILED' } : { status: 'PROCESSING' }),
  )
  assert.equal((await video.create()).statusCode, 200)
  const first = video.retrieve()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const second = video.retrieve()
  await new Promise((resolve) => setTimeout(resolve, 20))
  rejectWrite(new Error('disk full'))
  const [a, b] = await Promise.all([first, second])
  // Neither answer says the job is gone, so a gateway keeps it held; the second poll reached the seller.
  assert.deepEqual([JSON.parse(a.body).status, JSON.parse(b.body).status], ['unknown', 'processing'])
  assert.equal(a.headers['x-antseed-video-job-retired'], undefined)
  assert.equal(b.headers['x-antseed-video-job-retired'], undefined)
  assert.equal(video.calls.retrieves, 2)
})

test('buyer proxy forwards maxVideoDownloadBytes and retires a job on permanent 413 video_too_large', async () => {
  const peer = makePeer('a', ['venice'])
  peer.providerServiceApiProtocols = { venice: { services: { 'video-model': ['venice-video'] } } }
  const customCap = 200 * 1024 * 1024
  const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter(), undefined, undefined, undefined, { maxVideoDownloadBytes: customCap })
  ;(proxy as any)._persistResourceRoutes = async () => {}
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: SerializedHttpRequest) =>
    ({ requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ queue_id: 'job' })) })
  const seenMaxBytes: Array<string | undefined> = []
  const answers = [
    // Buyer limit lower than seller limit: job stays routable.
    {
      statusCode: 413,
      body: { error: { code: 'video_too_large', message: 'Exceeds buyer limit', bytes: 250 * 1024 * 1024, max_bytes: customCap, seller_max_bytes: 512 * 1024 * 1024 }, retryable: false },
    },
    // Seller limit exceeded: job is permanently retired.
    {
      statusCode: 413,
      body: { error: { code: 'video_too_large', message: 'Exceeds seller limit', bytes: 600 * 1024 * 1024, max_bytes: customCap, seller_max_bytes: 512 * 1024 * 1024 }, retryable: false },
    },
  ]
  ;(proxy as any)._node.sendRequestStream = async (_peer: PeerInfo, request: SerializedHttpRequest) => {
    seenMaxBytes.push(request.headers['x-antseed-video-max-bytes'])
    const answer = answers.shift()!
    return { requestId: request.requestId, statusCode: answer.statusCode, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(answer.body)) }
  }
  assert.equal((await invokeProxy(proxy, makeProxyRequest({ path: '/api/v1/video/queue', body: { model: 'video-model', prompt: 'cat', duration: '5s' } }))).statusCode, 200)
  const retrieve = () => invokeProxy(proxy, makeProxyRequest({ method: 'POST', path: '/api/v1/video/retrieve', body: { model: 'video-model', queue_id: 'job' } }))

  const buyerCapRes = await retrieve()
  assert.equal(buyerCapRes.statusCode, 413)
  assert.equal(buyerCapRes.headers['x-antseed-video-job-retired'], undefined)

  const sellerCapRes = await retrieve()
  assert.equal(sellerCapRes.statusCode, 413)
  assert.equal(sellerCapRes.headers['x-antseed-video-job-retired'], '1')

  assert.equal((await retrieve()).statusCode, 404, 'permanently oversized job is retired and never sent again')
  assert.deepEqual(seenMaxBytes, [String(customCap), String(customCap)])
})

test('a job its seller no longer has is retired; a status still processing is not', async () => {
  const peer = makePeer('a', ['venice'])
  peer.providerServiceApiProtocols = { venice: { services: { 'video-model': ['venice-video'] } } }
  const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
  ;(proxy as any)._persistResourceRoutes = async () => {}
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: SerializedHttpRequest) =>
    ({ requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ queue_id: 'job' })) })
  const answers = [
    // A seller cannot release a job by naming the buyer's own code, or by setting the buyer's marker: only the buyer's retirement counts.
    { statusCode: 200, headers: { 'content-type': 'application/json', 'X-Antseed-Video-Job-Retired': '1' }, body: { status: 'PROCESSING' } },
    { statusCode: 404, headers: { 'content-type': 'application/json' }, body: { error: { code: 'video_route_not_found' } } },
  ]
  ;(proxy as any)._node.sendRequestStream = async (_peer: PeerInfo, request: SerializedHttpRequest) => {
    const answer = answers.shift()!
    return { requestId: request.requestId, statusCode: answer.statusCode, headers: answer.headers, body: Buffer.from(JSON.stringify(answer.body)) }
  }
  assert.equal((await invokeProxy(proxy, makeProxyRequest({ path: '/api/v1/video/queue', body: { model: 'video-model', prompt: 'cat', duration: '5s' } }))).statusCode, 200)
  const retrieve = () => invokeProxy(proxy, makeProxyRequest({ method: 'POST', path: '/api/v1/video/retrieve', body: { model: 'video-model', queue_id: 'job' } }))
  const processing = await retrieve()
  assert.equal(processing.headers['x-antseed-video-job-retired'], undefined)
  const gone = await retrieve()
  assert.equal(gone.statusCode, 404)
  assert.equal(gone.headers['x-antseed-video-job-retired'], '1', 'the buyer retired it: the seller no longer has it')
  assert.equal((await retrieve()).statusCode, 404)
  assert.equal(answers.length, 0, 'the retired job is not sent to the seller again')
})

test('a failed job whose retirement cannot be saved is reported as unknown and kept', async () => {
  let failWrites = false
  const video = failingVideoProxy(async () => { if (failWrites) throw new Error('disk full') }, async () => ({ status: 'FAILED' }))
  assert.equal((await video.create()).statusCode, 200)
  failWrites = true
  const unsaved = await video.retrieve()
  assert.equal(unsaved.statusCode, 200)
  assert.deepEqual([JSON.parse(unsaved.body).status, JSON.parse(unsaved.body).retryable], ['unknown', true])
  assert.equal(unsaved.headers['x-antseed-video-job-retired'], undefined, 'not retired, so a gateway keeps the job held')
  // The route was put back, so the job is still polled (and retired once the write succeeds).
  failWrites = false
  assert.equal(JSON.parse((await video.retrieve()).body).status, 'failed')
  assert.equal((await video.retrieve()).statusCode, 404)
  assert.equal(video.calls.retrieves, 2)
})

test('native resource follow-ups fail when the recorded provider loses support instead of switching providers', async () => {
  for (const provider of ['venice'] as const) {
    const protocol = 'venice-video'
    const peer = makePeer('a', [provider, 'replacement'])
    peer.providerServiceApiProtocols = { [provider]: { services: { other: [protocol] } }, replacement: { services: { 'video-model': [protocol] } } }
    const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
    ;(proxy as any)._persistResourceRoutes = async () => {}
    const resourceId = 'task'
    ;(proxy as any)._resourceRoutes.record({ protocol, resourceId, sellerPeerId: peer.peerId, provider, service: 'video-model' })
    let calls = 0
    ;(proxy as any)._node.sendRequest = async () => { calls += 1; throw new Error('must not dispatch') }
    const response = await invokeProxy(proxy, makeProxyRequest({ method: 'POST', path: '/api/v1/video/retrieve', body: { model: 'video-model', queue_id: resourceId } }))
    assert.ok(response.statusCode >= 400, response.body)
    assert.equal(calls, 0)
  }
})

test('native video creates are not retried automatically', async () => {
  const peers = [makePeer('a', ['venice']), makePeer('b', ['venice'])]
  for (const peer of peers) peer.providerServiceApiProtocols = { venice: { services: { model: ['venice-video'] } } }
  const proxy = makeBuyerProxyWithPeers(peers, peers, permissiveRouter())
  const sent: SerializedHttpRequest[] = []
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: SerializedHttpRequest) => {
    sent.push(request)
    throw new Error('uncertain connection loss')
  }
  const result = await invokeProxy(proxy, makeProxyRequest({ path: '/api/v1/video/queue', body: { model: 'model', duration: '8s' } }))
  assert.ok(result.statusCode >= 400)
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.headers['x-antseed-pin-peer'], undefined)
})

test('native video options are validated by the seller without buyer filtering or retries', async () => {
  const peers = [makePeer('a', ['venice']), makePeer('b', ['venice'])]
  for (const peer of peers) peer.providerServiceApiProtocols = { venice: { services: { model: ['venice-video'] } } }
  peers[0]!.reputationScore = 99
  peers[1]!.reputationScore = 70
  peers[0]!.providerServiceCapabilities = { venice: { services: { model: { video: { durationsSeconds: [5] } } } } }
  peers[1]!.providerServiceCapabilities = { venice: { services: { model: { video: { durationsSeconds: [5, 10, 15] } } } } }
  const proxy = makeBuyerProxyWithPeers(peers, peers, permissiveRouter())
  ;(proxy as any)._persistResourceRoutes = async () => {}
  const selected: string[] = []
  const forwarded: unknown[] = []
  const sellerError = { error: { code: 'unsupported_video_options', message: 'Seller does not support this duration' } }
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    selected.push(peer.peerId)
    const body = JSON.parse(Buffer.from(request.body).toString())
    forwarded.push(body)
    if (body.duration === '15s') {
      return { requestId: request.requestId, statusCode: 422, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(sellerError)) }
    }
    return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ id: 'task' })) }
  }
  const create = (duration: number) => invokeProxy(proxy, makeProxyRequest({ path: '/api/v1/video/queue', body: { model: 'model', duration: `${duration}s` } }))
  assert.equal((await create(10)).statusCode, 200)
  assert.deepEqual(selected, [peers[0]!.peerId])
  const rejected = await create(15)
  assert.equal(rejected.statusCode, 422, rejected.body)
  assert.deepEqual(JSON.parse(rejected.body), sellerError)
  assert.deepEqual(selected, [peers[0]!.peerId, peers[0]!.peerId])
  assert.deepEqual(forwarded, [{ model: 'model', duration: '10s' }, { model: 'model', duration: '15s' }])
})

test('existing required CLI verification rejects a failed pin without payment/inference and auto falls back to a verified seller', async () => {
  const rejected = makePeer('a', ['openai'])
  const accepted = makePeer('b', ['openai'])
  for (const peer of [rejected, accepted]) {
    peer.capabilities = ['verifier.antseed-verifier']
    peer.providerServiceApiProtocols = { openai: { services: { 'gpt-4o': ['openai-chat-completions'] } } }
  }
  rejected.reputationScore = 99
  accepted.reputationScore = 90
  const peers = [rejected, accepted]
  const proxy = makeBuyerProxyWithPeers(peers, peers, permissiveRouter())
  const policy = { require: true, prefer: ['antseed-verifier'] }
  const verification = new TeeVerification(policy)
  ;(proxy as any)._verifier = policy
  ;(proxy as any)._teeVerification = verification
  ;(proxy as any)._cachedPeers = peers
  await verification.verify(rejected, policy, async () => ({ ok: false, verified: false, reason: 'Seller binding failed' }))
  await verification.verify(accepted, policy, async () => ({ ok: true, verified: true, sellerNodeVerified: true, channelBinding: 'c'.repeat(64) }))
  ;(proxy as any)._node.getChannelBinding = () => 'c'.repeat(64)
  const dispatches: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }, options?: { channelBinding?: string }) => {
    assert.equal(options?.channelBinding, 'c'.repeat(64))
    dispatches.push(peer.peerId)
    return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{}') }
  }
  const pinned = await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-antseed-pin-peer': rejected.peerId } }))
  assert.equal(pinned.statusCode, 502)
  assert.match(pinned.body, /failed required verification/)
  assert.deepEqual(dispatches, [])
  const automatic = await invokeProxy(proxy, makeProxyRequest({}))
  assert.equal(automatic.statusCode, 200)
  assert.deepEqual(dispatches, [accepted.peerId])
  const explicit = await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-antseed-pin-peer': accepted.peerId } }))
  assert.equal(explicit.statusCode, 200)
  assert.deepEqual(dispatches, [accepted.peerId, accepted.peerId])
});

const TEST_ROUTER_MODELS = ['model-a', 'model-b', 'gpt-4o']

function listModelsWith(models = TEST_ROUTER_MODELS): ModelRoutingClientApi['listModels'] {
  return async () => models.map(id => ({ id }))
}

function makeBuyerProxyWithPeers(
  initialPeers: PeerInfo[],
  refreshedPeers = initialPeers,
  router: unknown = null,
  now?: () => number,
  routingPreferences?: ModelRoutingPreferences,
  modelRoutingClient?: ModelRoutingClientApi,
  options: Pick<BuyerProxyConfig, 'referencePrices' | 'maxVideoDownloadBytes' | 'telemetry'> = {},
): BuyerProxy {
  const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
    port: 0,
    dataDir: '/tmp/antseed-test',
    modelRoutingClient,
    node: {
      router,
    } as any,
    ...(now ? { now } : {}),
    ...(routingPreferences ? { routingPreferences } : {}),
    ...options,
  })
  ;(proxy as any)._getPeers = async (options?: { forceRefresh?: boolean }) =>
    options?.forceRefresh ? refreshedPeers : initialPeers
  ;(proxy as any)._cacheLastUpdatedAtMs = Date.now()
  return proxy
}

const priceAndTrustPreferences: ModelRoutingPreferences = {
  preferFreePeers: false,
  maxInputUsdPerMillion: 25,
  minTrustScore: 60,
  allowedPeerIds: [],
  blockedPeerIds: [],
}

/**
 * A hand-cranked clock for peer-health tests.
 *
 * Health bookkeeping coalesces failures landing within a second of each other,
 * so back-to-back in-process requests would otherwise register as one episode.
 * Real failures are spaced by connect/request timeouts; these tests advance the
 * clock explicitly to model that without sleeping.
 */
function makeTestClock(start = 1_700_000_000_000) {
  let current = start
  return {
    now: () => current,
    advance(ms: number) { current += ms },
  }
}

/** Router stub that permits every peer and ignores result telemetry. */
function permissiveRouter() {
  return { allowsPeerForPolicy: () => true, onResult: () => {} }
}

/** Drive `times` failed requests at a pinned peer, spaced past the coalesce window. */
async function failRepeatedly(
  proxy: BuyerProxy,
  peer: PeerInfo,
  clock: ReturnType<typeof makeTestClock>,
  times = 3,
): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-antseed-pin-peer': peer.peerId } }))
    clock.advance(5_000)
  }
}

function healthOf(proxy: BuyerProxy, peer: PeerInfo) {
  return (proxy as any)._peerHealth.get(peer.peerId)
}

/** What each dispatch to a peer returns, in order, for the rest of the test. */
function spyOnDispatch(t: TestContext, proxy: BuyerProxy): unknown[] {
  const results: unknown[] = []
  const dispatch = (proxy as any)._dispatchToPeer.bind(proxy)
  t.mock.method(proxy as any, '_dispatchToPeer', async (...args: unknown[]) => {
    const result = await dispatch(...args)
    results.push(result)
    return result
  })
  return results
}

test('BuyerProxy defaults to the configured 5 min background refresh interval', () => {
  const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
    port: 0,
    dataDir: '/tmp/antseed-test',
    node: { router: null } as any,
  })

  assert.equal((proxy as any)._bgRefreshIntervalMs, DEFAULT_BUYER_PEER_REFRESH_INTERVAL_MS)
})

test('BuyerProxy accepts a custom background refresh interval', () => {
  const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
    port: 0,
    dataDir: '/tmp/antseed-test',
    node: { router: null } as any,
    backgroundRefreshIntervalMs: 15_000,
  })

  assert.equal((proxy as any)._bgRefreshIntervalMs, 15_000)
})

test('BuyerProxy rewrites upstream 413 responses into a clear request size error', () => {
  const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
    port: 0,
    dataDir: '/tmp/antseed-test',
    node: { router: null } as any,
  })
  const upstream = {
    requestId: 'req-413',
    statusCode: 413,
    headers: { 'content-type': 'text/html' },
    body: Buffer.from('<html><title>413 Request Entity Too Large</title></html>'),
  }

  const rewritten = (proxy as any)._withFriendlyUploadLimitError(upstream, 37 * 1024 * 1024, 'opus-5.5')
  const { error } = JSON.parse(Buffer.from(rewritten.body).toString('utf-8'))

  assert.equal(rewritten.headers['content-type'], 'application/json')
  assert.equal(error.code, 'request_too_large')
  assert.match(error.message, /Request body for opus-5\.5 is 37 MiB/)
  assert.match(error.message, /Images and large attachments/)
})

test('BuyerProxy reloads model routing preferences from config', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'antseed-routing-config-'))
  const configPath = join(dataDir, 'config.json')
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const allowedPeerId = 'a'.repeat(40)

  await writeFile(configPath, JSON.stringify({
    buyer: {
      routingPreferences: {
        preferFreePeers: true,
        maxInputUsdPerMillion: 8,
        minTrustScore: 72,
        allowedPeerIds: [allowedPeerId],
        blockedPeerIds: [],
      },
    },
  }))

  const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
    port: 0,
    dataDir,
    configPath,
    routingPreferences: priceAndTrustPreferences,
    node: { router: null } as any,
  })

  await (proxy as any)._reloadRoutingPreferences()

  assert.deepEqual((proxy as any)._routingPreferences, {
    preferFreePeers: true,
    maxInputUsdPerMillion: 8,
    minTrustScore: 72,
    allowedPeerIds: [allowedPeerId],
    blockedPeerIds: [],
  })
})

test('the complete startup sweep is written when it ends, not after the batch interval', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-buyer-proxy-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let finishSweep!: () => void
  const sweep = new Promise<PeerInfo[]>((resolve) => { finishSweep = () => resolve([]) })
  const discovered = new EventEmitter()
  const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
    port: 0,
    dataDir: dir,
    node: {
      router: null,
      on: discovered.on.bind(discovered),
      startBackgroundPeerDiscoverySweep: () => {},
      get peerDiscoverySweep() { return sweep },
    } as any,
    backgroundRefreshIntervalMs: 60 * 60_000,
  })
  ;(proxy as any)._refreshPeersNow = async () => []
  t.after(() => proxy.stop())
  const onDisk = () => persistedPeerIds(dir)
  await proxy.start()

  const first = makePeer('a', ['anthropic'])
  const later = makePeer('b', ['openai'])
  discovered.emit('peers:discovered', [first])
  await (proxy as any)._stateWriteChain
  assert.deepEqual(await onDisk(), [first.peerId], 'the first partial list is written at once')
  discovered.emit('peers:discovered', [first, later])
  await (proxy as any)._stateWriteChain
  assert.deepEqual(await onDisk(), [first.peerId], 'later partial lists wait for the batch')

  finishSweep()
  await sweep
  await new Promise((resolve) => setImmediate(resolve))
  await (proxy as any)._stateWriteChain
  assert.deepEqual((await onDisk()).sort(), [first.peerId, later.peerId].sort())
})

test('BuyerProxy starts incremental discovery on startup', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-buyer-proxy-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let sweepCalls = 0
  const discovered = new EventEmitter()
  const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
    port: 0,
    dataDir: dir,
    node: {
      router: null,
      on: discovered.on.bind(discovered),
      startBackgroundPeerDiscoverySweep: () => { sweepCalls += 1 },
    } as any,
    backgroundRefreshIntervalMs: 60 * 60_000,
  })
  ;(proxy as any)._refreshPeersNow = async () => []

  await proxy.start()
  await proxy.stop()

  assert.equal(sweepCalls, 1)
  await proxy.start()
  // Peers found after a restart of the same instance still reach the state file.
  const peer = makePeer('a', ['anthropic'])
  discovered.emit('peers:discovered', [peer])
  await proxy.stop()
  assert.equal(sweepCalls, 2)
  assert.deepEqual(await persistedPeerIds(dir), [peer.peerId])
})

test('selectCandidatePeersForRouting enforces explicit provider overrides even without request protocol', () => {
  const peers = [
    makePeer('a', ['anthropic']),
    makePeer('b', ['openai']),
  ]

  const result = selectCandidatePeersForRouting(peers, null, null, 'openai')
  assert.equal(result.candidatePeers.length, 1)
  assert.equal(result.candidatePeers[0]?.peerId, peers[1]?.peerId)
  assert.equal(result.routePlanByPeerId.get(peers[1]!.peerId)?.provider, 'openai')
  assert.equal(result.routePlanByPeerId.get(peers[1]!.peerId)?.selection, null)
})

test('selectCandidatePeersForRouting returns no candidates when explicit provider is unavailable', () => {
  const peers = [
    makePeer('a', ['anthropic']),
    makePeer('b', ['local-llm']),
  ]

  const result = selectCandidatePeersForRouting(peers, null, null, 'openai')
  assert.equal(result.candidatePeers.length, 0)
  assert.equal(result.routePlanByPeerId.size, 0)
})

test('selectCandidatePeersForRouting keeps all peers when no protocol or provider override is set', () => {
  const peers = [
    makePeer('a', ['anthropic']),
    makePeer('b', ['openai']),
  ]

  const result = selectCandidatePeersForRouting(peers, null, null, null)
  assert.deepEqual(result.candidatePeers.map((peer) => peer.peerId), peers.map((peer) => peer.peerId))
  assert.equal(result.routePlanByPeerId.size, 0)
})

test('sweep control endpoint validates and dispatches sequentially via the running node', async () => {
  const validSweep = {
    version: 1,
    evmChainId: 31337,
    relayAddress: '0x' + '8a'.repeat(20),
    from: '0x' + '11'.repeat(20),
    amount: '5000000',
    validAfter: 0,
    validBefore: 2_000_000_000,
    nonce: '0x' + 'aa'.repeat(32),
    sig3009: '0x' + 'ab'.repeat(65),
  }

  const dispatches: unknown[] = []
  const listeners = new Map<string, (event: unknown) => void>()
  const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
    port: 0,
    dataDir: '/tmp/antseed-test',
    node: {
      router: null,
      on: (event: string, listener: (event: unknown) => void) => listeners.set(event, listener),
      dispatchSweepRequest: async (payload: unknown) => {
        dispatches.push(payload)
        return { offered: 3, accepted: true }
      },
    } as any,
  })

  const res = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/sweep', body: validSweep }))
  assert.equal(res.statusCode, 200)
  assert.deepEqual(JSON.parse(res.body), { ok: true, sent: 3, accepted: true })
  assert.equal(dispatches.length, 1)

  // Malformed payloads are rejected by the wire codec, not dispatched.
  const bad = await invokeProxy(proxy, makeProxyRequest({
    path: '/_antseed/sweep',
    body: { ...validSweep, sig3009: 'garbage' },
  }))
  assert.equal(bad.statusCode, 400)
  assert.equal(dispatches.length, 1)

  // Receipts surfaced via node events are readable per-nonce.
  const emit = listeners.get('sweep:receipt')
  assert.ok(emit, 'proxy subscribes to sweep:receipt')
  emit!({ peerId: 'p1', payload: { version: 1, authNonce: validSweep.nonce, status: 'confirmed', txHash: '0x' + '77'.repeat(32) } })

  const receiptRes = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: `/_antseed/sweep/${validSweep.nonce}` }))
  assert.equal(receiptRes.statusCode, 200)
  const receiptBody = JSON.parse(receiptRes.body) as { ok: boolean; receipt: { status: string; txHash: string } }
  assert.equal(receiptBody.receipt.status, 'confirmed')
  assert.equal(receiptBody.receipt.txHash, '0x' + '77'.repeat(32))

  // A late refusal from a relayer offered the sweep earlier does not hide the accepting relayer's progress...
  const second = '0x' + 'cc'.repeat(32)
  const receiptOf = async (nonce: string) =>
    (JSON.parse((await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: `/_antseed/sweep/${nonce}` }))).body) as { receipt: { status: string } }).receipt
  emit!({ peerId: 'p2', payload: { version: 1, authNonce: second, status: 'submitted' } })
  emit!({ peerId: 'p1', payload: { version: 1, authNonce: second, status: 'rejected', reason: 'simulation failed' } })
  assert.equal((await receiptOf(second)).status, 'submitted')
  // ...but the accepting relayer's own failure does.
  emit!({ peerId: 'p2', payload: { version: 1, authNonce: second, status: 'rejected', reason: 'submission failed' } })
  assert.equal((await receiptOf(second)).status, 'rejected')

  // Unknown nonce returns null receipt.
  const missing = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: `/_antseed/sweep/0x${'bb'.repeat(32)}` }))
  assert.deepEqual(JSON.parse(missing.body), { ok: true, receipt: null })
})

test('peer refresh drops services a seller stopped advertising', () => {
  const advertised = makePeer('a', ['venice-video'])
  advertised.providerPricing = { 'venice-video': { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }, services: { 'video-model': { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } } }
  advertised.providerServiceApiProtocols = { 'venice-video': { services: { 'video-model': ['venice-video'] } } }
  const proxy = makeBuyerProxyWithPeers([])
  ;(proxy as any)._replacePeers([advertised])
  const reachedAt = Date.now() - 1000
  ;(proxy as any)._cachedPeers[0].lastReachedAt = reachedAt
  const unadvertised = makePeer('a', [])
  ;(proxy as any)._replacePeers([unadvertised])
  const cached = (proxy as any)._cachedPeers as PeerInfo[]
  assert.equal(cached.length, 1)
  assert.deepEqual(cached[0]!.providers, [])
  assert.equal(cached[0]!.providerPricing, undefined)
  assert.equal(cached[0]!.providerServiceApiProtocols, undefined)
  assert.equal(cached[0]!.lastReachedAt, reachedAt)
})

test('peer refresh control endpoint triggers immediate refresh', async () => {
  const refreshedPeer = makePeer('a', ['anthropic'])
  const proxy = makeBuyerProxyWithPeers([], [refreshedPeer])
  let refreshCalled = false
  ;(proxy as any)._refreshPeersNow = async () => {
    refreshCalled = true
    return [refreshedPeer]
  }

  const res = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/peers/refresh' }))
  const body = JSON.parse(res.body) as { ok: boolean; total: number }

  assert.equal(refreshCalled, true)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(body, { ok: true, total: 1 })
})

test('peer refresh control endpoint answers once the refreshed peers are on disk', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-refresh-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const discovered = [[makePeer('a', ['anthropic'])], [makePeer('b', ['anthropic'])]]
  const proxy = new BuyerProxy({
    adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
    port: 0,
    dataDir: dir,
    node: { discoverPeers: async () => discovered.shift() ?? [] } as any,
  })
  const onDisk = () => persistedPeerIds(dir)

  // The first refresh fills an empty file; the second replaces a list already on disk.
  for (const expected of [makePeer('a', []).peerId, makePeer('b', []).peerId]) {
    const res = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/peers/refresh' }))
    assert.equal(res.statusCode, 200)
    assert.ok((await onDisk()).includes(expected))
  }
  await proxy.stop()
})

test('peers control endpoint exposes relay capability metadata', async () => {
  const peer = makePeer('a', ['openai'])
  peer.capabilities = [CONNECTION_CAPABILITY_RELAYS_SWEEPS_V1]
  const proxy = makeBuyerProxyWithPeers([peer])

  const res = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/_antseed/peers' }))
  const body = JSON.parse(res.body) as { peers: Array<{ capabilities: string[] }> }

  assert.equal(res.statusCode, 200)
  assert.deepEqual(body.peers[0]?.capabilities, [CONNECTION_CAPABILITY_RELAYS_SWEEPS_V1])
})

test('channels endpoint exposes cooperative-close support from peer capabilities', async () => {
  const supportedPeer = makePeer('a', ['openai'])
  supportedPeer.displayName = '  Seller One  '
  supportedPeer.capabilities = [CONNECTION_CAPABILITY_COOPERATIVE_CLOSE_V1]
  const unsupportedPeer = makePeer('b', ['openai'])
  const proxy = makeBuyerProxyWithPeers([supportedPeer, unsupportedPeer])
  ;(proxy as any)._node.getAllBuyerChannels = () => [
    { sessionId: 'supported', peerId: supportedPeer.peerId },
    { sessionId: 'unsupported', peerId: unsupportedPeer.peerId },
    { sessionId: 'unknown', peerId: 'c'.repeat(40) },
  ]

  const res = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/_antseed/channels?all=1' }))
  const body = JSON.parse(res.body) as {
    channels: Array<{ sessionId: string; sellerDisplayName: string | null; cooperativeCloseSupported: boolean }>
  }

  assert.equal(res.statusCode, 200)
  assert.deepEqual(
    body.channels.map((channel) => [channel.sessionId, channel.sellerDisplayName, channel.cooperativeCloseSupported]),
    [
      ['supported', 'Seller One', true],
      ['unsupported', null, false],
      ['unknown', null, false],
    ],
  )
})

test('selectCandidatePeersForRouting excludes peers when requested service is not in provider metadata', () => {
  const openAiPeer = makePeer('a', ['openai'])
  openAiPeer.providerServiceApiProtocols = {
    openai: {
      services: {
        'gpt-4o': ['openai-chat-completions'],
      },
    },
  }
  const claudePeer = makePeer('b', ['claude-oauth'])
  claudePeer.providerServiceApiProtocols = {
    'claude-oauth': {
      services: {
        'claude-opus-4-6': ['anthropic-messages'],
      },
    },
  }

  const result = selectCandidatePeersForRouting(
    [openAiPeer, claudePeer],
    'anthropic-messages',
    'claude-opus-4-6',
    null,
  )

  assert.equal(result.candidatePeers.length, 1)
  assert.equal(result.candidatePeers[0]?.peerId, claudePeer.peerId)
  assert.equal(result.routePlanByPeerId.has(openAiPeer.peerId), false)
  assert.equal(result.routePlanByPeerId.get(claudePeer.peerId)?.provider, 'claude-oauth')
})

test('automatic routing skips a model the seller announces as failing, and a pin still reaches it', () => {
  const failingPeer = makePeer('a', ['openai'])
  failingPeer.providerPricing = { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { 'gpt-6-sol': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } } }
  failingPeer.providerServiceApiProtocols = { openai: { services: { 'gpt-6-sol': ['openai-chat-completions'] } } }
  failingPeer.providerServiceHealth = { openai: { services: { 'gpt-6-sol': { status: 'failing', reason: 'timeout', consecutiveFailures: 3 } } } }
  const healthyPeer = makePeer('b', ['openai'])
  healthyPeer.providerPricing = { openai: { defaults: { inputUsdPerMillion: 2, outputUsdPerMillion: 2 }, services: { 'gpt-6-sol': { inputUsdPerMillion: 2, outputUsdPerMillion: 2 } } } }
  healthyPeer.providerServiceApiProtocols = { openai: { services: { 'gpt-6-sol': ['openai-chat-completions'] } } }

  const strict = selectCandidatePeersForRouting([failingPeer, healthyPeer], 'openai-chat-completions', 'gpt-6-sol', null, { serviceFilterMode: 'strict' })
  assert.deepEqual(strict.candidatePeers.map((peer) => peer.peerId), [healthyPeer.peerId])
  // Model-only requests are ranked from a strict plan per peer, which a failing model never gets.
  assert.equal(resolvePeerRoutePlan(failingPeer, null, 'gpt-6-sol', null, { serviceFilterMode: 'strict' }), null)
  assert.equal(resolvePeerRoutePlan(healthyPeer, null, 'gpt-6-sol', null, { serviceFilterMode: 'strict' })?.serviceId, 'gpt-6-sol')
  const pinned = selectCandidatePeersForRouting([failingPeer], 'openai-chat-completions', 'gpt-6-sol', null, { serviceFilterMode: 'lenient' })
  assert.equal(pinned.routePlanByPeerId.get(failingPeer.peerId)?.serviceId, 'gpt-6-sol')
})

test('a pinned request prefers the provider whose health check passes, even when the failing one is cheaper', () => {
  const peer = makePeer('a', ['openai', 'openrouter'])
  peer.providerPricing = {
    openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { 'gpt-6-sol': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } },
    openrouter: { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 5 }, services: { 'gpt-6-sol': { inputUsdPerMillion: 5, outputUsdPerMillion: 5 } } },
  }
  peer.providerServiceApiProtocols = {
    openai: { services: { 'gpt-6-sol': ['openai-chat-completions'] } },
    openrouter: { services: { 'gpt-6-sol': ['openai-chat-completions'] } },
  }
  peer.providerServiceHealth = { openai: { services: { 'gpt-6-sol': { status: 'failing', reason: 'timeout' } } } }
  assert.equal(resolvePeerRoutePlan(peer, 'openai-chat-completions', 'gpt-6-sol', null, { serviceFilterMode: 'lenient' })?.provider, 'openrouter')
  assert.equal(resolvePeerRoutePlan(peer, null, 'gpt-6-sol', null, { serviceFilterMode: 'lenient' })?.provider, 'openrouter')
  // With only failing providers left, the pin still reaches the seller.
  peer.providerServiceHealth.openrouter = { services: { 'gpt-6-sol': { status: 'failing' } } }
  assert.equal(resolvePeerRoutePlan(peer, 'openai-chat-completions', 'gpt-6-sol', null, { serviceFilterMode: 'lenient' })?.provider, 'openai')
  assert.deepEqual(findFailingServiceOffers([peer], 'gpt-6-sol').map((offer) => offer.provider).sort(), ['openai', 'openrouter'])
  assert.deepEqual(findFailingServiceOffers([peer], 'other-model'), [])
})

test('selectCandidatePeersForRouting in lenient mode keeps a peer whose advertised services miss the requested model, as long as the provider protocol set matches', () => {
  // The buyer explicitly pinned this peer. It advertises one service
  // (kimi-k2.6 over openai-chat-completions) but the request asks for
  // anthropic-messages with model="claude-4". Strict mode would drop the
  // peer; lenient mode keeps it and relies on the cross-protocol adapter
  // plus the seller's upstream error to surface "model not found".
  const peer = makePeer('a', ['openai'])
  peer.providerServiceApiProtocols = {
    openai: {
      services: {
        'kimi-k2.6': ['openai-chat-completions'],
      },
    },
  }

  const strict = selectCandidatePeersForRouting([peer], 'anthropic-messages', 'claude-4', null, { serviceFilterMode: 'strict' })
  assert.equal(strict.candidatePeers.length, 0, 'strict mode should drop the peer on service mismatch')

  const lenient = selectCandidatePeersForRouting([peer], 'anthropic-messages', 'claude-4', null, { serviceFilterMode: 'lenient' })
  assert.equal(lenient.candidatePeers.length, 1, 'lenient mode should keep the peer on service mismatch')
  const plan = lenient.routePlanByPeerId.get(peer.peerId)
  assert.ok(plan, 'expected a route plan for the lenient-kept peer')
  assert.equal(plan!.provider, 'openai')
  // Anthropic→openai transform should be the selected path.
  assert.equal(plan!.selection?.requiresTransform, true)
})

test('selectCandidatePeersForRouting in lenient mode prefers exact service matches before provider fallback', () => {
  const peer = makePeer('a', ['openai', 'local-llm'])
  peer.providerServiceApiProtocols = {
    openai: {
      services: {
        'gpt-4o': ['openai-chat-completions'],
      },
    },
    'local-llm': {
      services: {
        llama: ['openai-chat-completions'],
      },
    },
  }

  const result = selectCandidatePeersForRouting(
    [peer],
    'openai-chat-completions',
    'llama',
    null,
    { serviceFilterMode: 'lenient' },
  )

  assert.equal(result.candidatePeers.length, 1)
  const plan = result.routePlanByPeerId.get(peer.peerId)
  assert.ok(plan, 'expected a route plan for the lenient-kept peer')
  assert.equal(plan!.provider, 'local-llm')
  assert.equal(plan!.selection?.requiresTransform, false)
  assert.equal(plan!.serviceId, 'llama')
})

test('selectCandidatePeersForRouting derives protocol from the selected cheapest alias', () => {
  const peer = makePeer('a', ['openai', 'claude-oauth'])
  peer.providerPricing = {
    openai: { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 25 }, services: { 'claude-opus-5': { inputUsdPerMillion: 5, outputUsdPerMillion: 25 } } },
    'claude-oauth': { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 5 }, services: { 'opus-5': { inputUsdPerMillion: 1, outputUsdPerMillion: 5 } } },
  }
  peer.providerServiceApiProtocols = {
    openai: { services: { 'claude-opus-5': ['openai-chat-completions'] } },
    'claude-oauth': { services: { 'opus-5': ['anthropic-messages'] } },
  }

  const result = selectCandidatePeersForRouting(
    [peer],
    'openai-chat-completions',
    'Claude Opus 5',
    null,
  )

  const plan = result.routePlanByPeerId.get(peer.peerId)
  assert.ok(plan)
  assert.equal(plan.provider, 'claude-oauth')
  assert.equal(plan.serviceId, 'opus-5')
  assert.equal(plan.selection?.targetProtocol, 'anthropic-messages')
  assert.equal(plan.selection?.requiresTransform, true)
})

test('selectCandidatePeersForRouting prefers a full service over a cheaper coding-only alias', () => {
  const peer = makePeer('a', ['anthropic', 'claude-oauth'])
  peer.providerPricing = {
    anthropic: { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 25 }, services: { 'claude-opus-5': { inputUsdPerMillion: 5, outputUsdPerMillion: 25 } } },
    'claude-oauth': { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 5 }, services: { 'opus-5-coding-only': { inputUsdPerMillion: 1, outputUsdPerMillion: 5 } } },
  }
  peer.providerServiceApiProtocols = {
    anthropic: { services: { 'claude-opus-5': ['anthropic-messages'] } },
    'claude-oauth': { services: { 'opus-5-coding-only': ['anthropic-messages'] } },
  }

  const result = selectCandidatePeersForRouting([peer], 'anthropic-messages', 'opus-5', null)
  const plan = result.routePlanByPeerId.get(peer.peerId)
  assert.ok(plan)
  assert.equal(plan.provider, 'anthropic')
  assert.equal(plan.serviceId, 'claude-opus-5')
})

test('selectCandidatePeersForRouting excludes coding-only-only peers from unrestricted requests', () => {
  const peer = makePeer('a', ['claude-oauth'])
  peer.providerServiceApiProtocols = {
    'claude-oauth': { services: { 'opus-5-coding-only': ['anthropic-messages'] } },
  }

  const unrestricted = selectCandidatePeersForRouting([peer], 'anthropic-messages', 'opus-5', null)
  assert.equal(unrestricted.candidatePeers.length, 0)

  const explicit = selectCandidatePeersForRouting([peer], 'anthropic-messages', 'opus-5-coding-only', null)
  assert.equal(explicit.candidatePeers.length, 1)
  assert.equal(explicit.routePlanByPeerId.get(peer.peerId)?.serviceId, 'opus-5-coding-only')
})

test('selectCandidatePeersForRouting can still include peers without service protocol metadata', () => {
  const peerWithoutMetadata = makePeer('a', ['openai'])
  const result = selectCandidatePeersForRouting(
    [peerWithoutMetadata],
    'openai-chat-completions',
    'gpt-4o',
    null,
  )

  assert.equal(result.candidatePeers.length, 1)
  assert.equal(result.candidatePeers[0]?.peerId, peerWithoutMetadata.peerId)
})

test('model-only request routes to the highest-ranked canonical service match', async () => {
  const lower = makePeer('a', ['anthropic'])
  lower.onChainReputationScore = 40
  lower.providerServiceApiProtocols = {
    anthropic: { services: { 'Claude Opus 5': ['anthropic-messages'] } },
  }
  const higher = makePeer('b', ['anthropic'])
  higher.onChainReputationScore = 90
  higher.providerServiceApiProtocols = {
    anthropic: { services: { 'opus-5': ['anthropic-messages'] } },
  }
  const proxy = makeBuyerProxyWithPeers([lower, higher], [lower, higher], permissiveRouter())
  let selectedPeerId = ''
  let selectedBody: Record<string, unknown> | null = null
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string; body: Uint8Array }) => {
    selectedPeerId = peer.peerId
    selectedBody = parseJsonBody(request.body)
    return {
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ ok: true })),
    }
  }

  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/messages',
    body: { model: 'claude-opus-5', max_tokens: 32, messages: [] },
  }))

  assert.equal(res.statusCode, 200)
  assert.equal(selectedPeerId, higher.peerId)
  assert.equal(selectedBody?.['model'], 'opus-5')
})

test('required parameters filter automatic routes and are stripped before seller dispatch', async () => {
  const unsupported = makePeer('a', ['openai'])
  unsupported.reputationScore = 99
  unsupported.providerServiceApiProtocols = {
    openai: { services: { 'venice-sd35': ['openai-images'] } },
  }
  unsupported.providerServiceCapabilities = {
    openai: { services: { 'venice-sd35': { outputs: ['image'] } } },
  }
  const supported = makePeer('b', ['openai'])
  supported.reputationScore = 70
  supported.providerServiceApiProtocols = {
    openai: { services: { 'venice-sd35': ['openai-images'] } },
  }
  supported.providerServiceCapabilities = {
    openai: {
      services: {
        'venice-sd35': { outputs: ['image'], supportedParameters: ['moderation'] },
      },
    },
  }
  const proxy = makeBuyerProxyWithPeers(
    [unsupported, supported],
    [unsupported, supported],
    permissiveRouter(),
  )
  let selectedPeerId = ''
  let forwardedHeaders: Record<string, string> = {}
  ;(proxy as any)._node.sendRequest = async (
    peer: PeerInfo,
    request: { requestId: string; headers: Record<string, string> },
  ) => {
    selectedPeerId = peer.peerId
    forwardedHeaders = request.headers
    return {
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ data: [{ b64_json: 'image' }] })),
    }
  }

  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/images/generations',
    headers: { 'x-antseed-required-parameters': 'moderation' },
    body: { model: 'venice-sd35', prompt: 'a landscape', moderation: 'low' },
  }))

  assert.equal(res.statusCode, 200)
  assert.equal(selectedPeerId, supported.peerId)
  assert.equal(forwardedHeaders['x-antseed-required-parameters'], undefined)
})

test('required parameters fail clearly when no automatic route advertises support', async () => {
  const peer = makePeer('a', ['openai'])
  peer.providerServiceApiProtocols = {
    openai: { services: { 'venice-sd35': ['openai-images'] } },
  }
  peer.providerServiceCapabilities = {
    openai: { services: { 'venice-sd35': { outputs: ['image'] } } },
  }
  const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
  let dispatches = 0
  ;(proxy as any)._node.sendRequest = async () => {
    dispatches += 1
    throw new Error('must not dispatch')
  }

  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/images/generations',
    headers: { 'x-antseed-required-parameters': 'moderation' },
    body: { model: 'venice-sd35', prompt: 'a landscape', moderation: 'low' },
  }))

  assert.equal(res.statusCode, 422)
  assert.equal(JSON.parse(res.body).error.code, 'required_capability_unavailable')
  assert.equal(dispatches, 0)
})

test('image edits route automatically only to sellers that advertise image input', async () => {
  const boundary = 'image-edit-boundary'
  const editForm = [
    `--${boundary}`,
    'Content-Disposition: form-data; name="model"',
    '',
    'gpt-image-2',
    `--${boundary}`,
    'Content-Disposition: form-data; name="image"; filename="source.png"',
    'Content-Type: image/png',
    '',
    'image-bytes',
    `--${boundary}--`,
    '',
  ].join('\r\n')
  const textOnly = makePeer('a', ['openai'])
  textOnly.reputationScore = 95
  textOnly.providerServiceApiProtocols = { openai: { services: { 'gpt-image-2': ['openai-images'] } } }
  textOnly.providerServiceCapabilities = {
    openai: { services: { 'gpt-image-2': { outputs: ['image'], supportedParameters: ['size'] } } },
  }
  const editCapable = makePeer('b', ['openai'])
  editCapable.reputationScore = 70
  editCapable.providerServiceApiProtocols = { openai: { services: { 'gpt-image-2': ['openai-images'] } } }
  editCapable.providerServiceCapabilities = {
    openai: { services: { 'gpt-image-2': { outputs: ['image'], supportedParameters: ['image', 'size'] } } },
  }
  const editRequest = () => makeProxyRequest({
    path: '/v1/images/edits',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    rawBody: editForm,
  })
  const selected: string[] = []
  const respond = async (peer: PeerInfo, request: { requestId: string }) => {
    selected.push(peer.peerId)
    return {
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ data: [{ b64_json: 'image' }] })),
    }
  }

  const proxy = makeBuyerProxyWithPeers([textOnly, editCapable], [textOnly, editCapable], permissiveRouter())
  ;(proxy as any)._node.sendRequest = respond
  const res = await invokeProxy(proxy, editRequest())
  assert.equal(res.statusCode, 200)
  assert.deepEqual(selected, [editCapable.peerId])

  const textOnlyProxy = makeBuyerProxyWithPeers([textOnly], [textOnly], permissiveRouter())
  ;(textOnlyProxy as any)._node.sendRequest = respond
  const refused = await invokeProxy(textOnlyProxy, editRequest())
  assert.equal(refused.statusCode, 422)
  assert.equal(JSON.parse(refused.body).error.code, 'required_capability_unavailable')
  assert.deepEqual(selected, [editCapable.peerId])
})

test('pinned routes fail clearly when the seller lacks a required parameter', async () => {
  const peer = makePeer('a', ['openai'])
  peer.providerServiceApiProtocols = {
    openai: { services: { 'venice-sd35': ['openai-images'] } },
  }
  peer.providerServiceCapabilities = {
    openai: { services: { 'venice-sd35': { outputs: ['image'] } } },
  }
  const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
  let dispatches = 0
  ;(proxy as any)._node.sendRequest = async () => {
    dispatches += 1
    throw new Error('must not dispatch')
  }

  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/images/generations',
    headers: {
      'x-antseed-pin-peer': peer.peerId,
      'x-antseed-required-parameters': 'moderation',
    },
    body: { model: 'venice-sd35', prompt: 'a landscape', moderation: 'low' },
  }))

  assert.equal(res.statusCode, 422)
  assert.equal(JSON.parse(res.body).error.code, 'required_capability_unavailable')
  assert.equal(dispatches, 0)
})

test('conversation routing keeps the actual peer as a soft preference and fails over when needed', async () => {
  const preferred = makePeer('c', ['openai'])
  preferred.reputationScore = 70
  preferred.providerServiceApiProtocols = {
    openai: { services: { 'kimi-k3': ['openai-chat-completions'] } },
  }
  const rankedFirst = makePeer('d', ['openai'])
  rankedFirst.reputationScore = 95
  rankedFirst.providerServiceApiProtocols = {
    openai: { services: { 'Kimi K3': ['openai-chat-completions'] } },
  }
  const proxy = makeBuyerProxyWithPeers([rankedFirst, preferred], [rankedFirst, preferred], permissiveRouter())
  const attempts: string[] = []
  let preferredReachable = true
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string; headers: Record<string, string> }) => {
    attempts.push(peer.peerId)
    assert.equal(request.headers['x-vpr-session-id'], undefined)
    assert.equal(request.headers['x-antstation-session-id'], undefined)
    assert.equal(request.headers['x-antseed-prefer-peer'], undefined)
    return {
      requestId: request.requestId,
      statusCode: peer.peerId === preferred.peerId && !preferredReachable ? 503 : 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ peerId: peer.peerId })),
    }
  }

  const conversationHeaders = {
    'x-vpr-session-id': 'conversation-soft-affinity',
    'x-antseed-prefer-peer': preferred.peerId,
  }
  await invokeProxy(proxy, makeProxyRequest({
    headers: conversationHeaders,
    body: { model: 'kimi-k3', messages: [{ role: 'user', content: 'hello' }] },
  }))
  assert.deepEqual(attempts, [preferred.peerId])

  preferredReachable = false
  attempts.length = 0
  await invokeProxy(proxy, makeProxyRequest({
    headers: { 'x-vpr-session-id': 'conversation-soft-affinity' },
    body: { model: 'kimi-k3', messages: [{ role: 'user', content: 'again' }] },
  }))
  assert.deepEqual(attempts, [preferred.peerId, rankedFirst.peerId])

  const stored = (proxy as any)._conversations.get('vpr:conversation-soft-affinity')
  assert.equal(stored?.pinnedModel, `${rankedFirst.peerId}@Kimi K3`)
  assert.equal(stored?.lastModel, `${rankedFirst.peerId}@Kimi K3`)

  attempts.length = 0
  await invokeProxy(proxy, makeProxyRequest({
    headers: { 'x-vpr-session-id': 'conversation-soft-affinity' },
    body: { model: 'kimi-k3', messages: [{ role: 'user', content: 'third' }] },
  }))
  assert.equal(attempts[0], rankedFirst.peerId)

  const route = await invokeProxy(proxy, makeProxyRequest({
    method: 'GET',
    path: `/_antseed/conversations/${encodeURIComponent('vpr:conversation-soft-affinity')}`,
  }))
  assert.equal(route.statusCode, 200)
  assert.equal(JSON.parse(route.body).conversation.lastModel, `${rankedFirst.peerId}@Kimi K3`)
})

test('BuyerProxy does not forward the Expect header to the seller', async () => {
  const peer = makePeer('c', ['openai'])
  peer.providerServiceApiProtocols = {
    openai: { services: { 'kimi-k3': ['openai-chat-completions'] } },
  }
  const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
  let forwardedHeaders: Record<string, string> | undefined
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: { requestId: string; headers: Record<string, string> }) => {
    forwardedHeaders = request.headers
    return {
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{}'),
    }
  }

  await invokeProxy(proxy, makeProxyRequest({
    headers: { expect: '100-continue' },
    body: { model: 'kimi-k3', messages: [{ role: 'user', content: 'hello' }] },
  }))
  assert.ok(forwardedHeaders)
  assert.equal(forwardedHeaders['expect'], undefined)
})

test('a route preview does not use up the next live seller when reputation ties', async () => {
  const alpha = makePeer('a', ['openai'])
  alpha.reputationScore = 80
  alpha.providerServiceApiProtocols = { openai: { services: { 'tie-model': ['openai-chat-completions'] } } }
  const beta = makePeer('b', ['openai'])
  beta.reputationScore = 80
  beta.providerServiceApiProtocols = { openai: { services: { 'tie-model': ['openai-chat-completions'] } } }
  const proxy = makeBuyerProxyWithPeers([alpha, beta], [alpha, beta], permissiveRouter())
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    attempts.push(peer.peerId)
    return {
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{}'),
    }
  }
  const body = { model: 'tie-model', messages: [] }
  await invokeProxy(proxy, makeProxyRequest({ body }))
  await (proxy as any)._routePreview('tie-model', null)
  await invokeProxy(proxy, makeProxyRequest({ body }))
  await (proxy as any)._routePreview('tie-model', null)
  await invokeProxy(proxy, makeProxyRequest({ body }))
  assert.equal(attempts.length, 3)
  assert.notEqual(attempts[0], attempts[1])
  assert.notEqual(attempts[1], attempts[2])
  assert.equal(new Set(attempts).size, 2)
})

test('model-only request applies a cached-input pricing reputation penalty', async () => {
  const priced = makePeer('a', ['openai'])
  priced.reputationScore = 75
  priced.providerPricing = {
    openai: {
      defaults: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 },
      services: {
        'cache-model': { inputUsdPerMillion: 2, outputUsdPerMillion: 4, cachedInputUsdPerMillion: 0.2 },
      },
    },
  }
  priced.providerServiceApiProtocols = {
    openai: { services: { 'cache-model': ['openai-chat-completions'] } },
  }
  const unpriced = makePeer('b', ['openai'])
  unpriced.reputationScore = 90
  unpriced.providerPricing = {
    openai: {
      defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
      services: { 'cache-model': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } },
    },
  }
  unpriced.providerServiceApiProtocols = {
    openai: { services: { 'cache-model': ['openai-chat-completions'] } },
  }
  const proxy = makeBuyerProxyWithPeers([unpriced, priced], [unpriced, priced], permissiveRouter())
  let selectedPeerId = ''
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    selectedPeerId = peer.peerId
    return {
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ ok: true })),
    }
  }

  const res = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'cache-model', messages: [] } }))

  assert.equal(res.statusCode, 200)
  assert.equal(selectedPeerId, priced.peerId)
})

test('model-only routing never picks a seller this buyer flagged', async () => {
  const pricing = { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'flag-model': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } }
  const protocols: PeerInfo['providerServiceApiProtocols'] = { openai: { services: { 'flag-model': ['openai-chat-completions'] } } }
  const cheat = makePeer('a', ['openai'])
  cheat.providerPricing = { openai: { defaults: { inputUsdPerMillion: 0.01, outputUsdPerMillion: 0.01 }, services: { 'flag-model': { inputUsdPerMillion: 0.01, outputUsdPerMillion: 0.01 } } } }
  cheat.providerServiceApiProtocols = protocols
  const honest = makePeer('b', ['openai'])
  honest.providerPricing = pricing
  honest.providerServiceApiProtocols = protocols
  const proxy = makeBuyerProxyWithPeers([cheat, honest], [cheat, honest], permissiveRouter())
  const dir = mkdtempSync(join(tmpdir(), 'flagged-sellers-'))
  try {
    ;(proxy as any)._flaggedSellers = new FlaggedPeers(join(dir, 'flagged-sellers.json'))
    ;(proxy as any)._flaggedSellers.flag(cheat.peerId, 'reported usage it could not have served')
    let selectedPeerId = ''
    ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
      selectedPeerId = peer.peerId
      return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{}') }
    }

    const res = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'flag-model', messages: [] } }))
    assert.equal(res.statusCode, 200)
    assert.equal(selectedPeerId, honest.peerId)
    const preview = await (proxy as any)._routePreview('flag-model', null)
    const excluded = preview.find((candidate: { peerId: string }) => candidate.peerId === cheat.peerId)
    assert.equal(excluded?.eligible, false)
    assert.ok(excluded?.reasons.includes('flagged: reported usage it could not have served'), JSON.stringify(excluded?.reasons))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('model-only routing cuts a live DIFF service to 10% and excludes it under the trust minimum', async () => {
  const pricing = { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'diff-model': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } }
  const protocols: PeerInfo['providerServiceApiProtocols'] = { openai: { services: { 'diff-model': ['openai-chat-completions'] } } }
  const flagged = makePeer('a', ['openai'])
  flagged.onChainReputationScore = 95
  flagged.onChainDiffServices = ['diff-model']
  flagged.onChainVerificationFetchedAt = Date.now()
  flagged.providerPricing = pricing
  flagged.providerServiceApiProtocols = protocols
  const clean = makePeer('b', ['openai'])
  clean.onChainReputationScore = 70
  clean.providerPricing = pricing
  clean.providerServiceApiProtocols = protocols
  const proxy = makeBuyerProxyWithPeers([flagged, clean], [flagged, clean], permissiveRouter(), undefined, priceAndTrustPreferences)
  let selectedPeerId = ''
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    selectedPeerId = peer.peerId
    return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{}') }
  }

  const res = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'diff-model', messages: [] } }))
  assert.equal(res.statusCode, 200)
  assert.equal(selectedPeerId, clean.peerId)

  const preview = await (proxy as any)._routePreview('diff-model', null)
  const excluded = preview.find((candidate: { peerId: string }) => candidate.peerId === flagged.peerId)
  assert.equal(excluded?.eligible, false)
  assert.ok(
    excluded?.reasons.includes('trust 10 (cut to 10% from 95: live DIFF verification verdict) below buyer minimum 60'),
    JSON.stringify(excluded?.reasons),
  )
  // A pin still reaches the DIFF seller: the penalty only affects automatic routing.
  selectedPeerId = ''
  await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-antseed-pin-peer': flagged.peerId }, body: { model: 'diff-model', messages: [] } }))
  assert.equal(selectedPeerId, flagged.peerId)
})

test('gateway policies judge trust per model: a live DIFF cuts it for the trust sort and the trust minimum', async () => {
  const pricing = { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'diff-model': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } }
  const protocols: PeerInfo['providerServiceApiProtocols'] = { openai: { services: { 'diff-model': ['openai-chat-completions'] } } }
  const flagged = makePeer('a', ['openai'])
  flagged.onChainReputationScore = 95
  flagged.onChainDiffServices = ['diff-model']
  flagged.onChainVerificationFetchedAt = Date.now()
  flagged.providerPricing = pricing
  flagged.providerServiceApiProtocols = protocols
  const clean = makePeer('b', ['openai'])
  clean.onChainReputationScore = 70
  clean.providerPricing = pricing
  clean.providerServiceApiProtocols = protocols
  const proxy = makeBuyerProxyWithPeers([flagged, clean], [flagged, clean], permissiveRouter())

  const sorted = await (proxy as any)._routePreview('diff-model', { sort: 'trust' })
  const byPeer = new Map(sorted.map((candidate: { peerId: string }) => [candidate.peerId, candidate]))
  assert.deepEqual(sorted.filter((candidate: { eligible: boolean }) => candidate.eligible).map((candidate: { peerId: string }) => candidate.peerId), [clean.peerId, flagged.peerId])
  assert.equal((byPeer.get(flagged.peerId) as { trustScore: number }).trustScore, 9.5)
  assert.equal((byPeer.get(flagged.peerId) as { trustScoreBeforeCut?: number }).trustScoreBeforeCut, 95)
  assert.equal((byPeer.get(clean.peerId) as { trustScoreBeforeCut?: number }).trustScoreBeforeCut, undefined)

  const floored = await (proxy as any)._routePreview('diff-model', { minTrustScore: 50 })
  const excluded = floored.find((candidate: { peerId: string }) => candidate.peerId === flagged.peerId)
  assert.equal(excluded?.eligible, false)
  assert.ok(excluded?.reasons.some((reason: string) => reason.includes('cut to 10% from 95: live DIFF verification verdict')), JSON.stringify(excluded?.reasons))
  assert.equal(floored.find((candidate: { peerId: string }) => candidate.peerId === clean.peerId)?.eligible, true)

  // Pins and offer listings share these facts: a pinned DIFF model is judged on the cut trust too.
  const pinnedFacts = (proxy as any)._policyFacts(flagged, { serviceId: 'diff-model' })
  assert.equal(pinnedFacts.trustScore, 9.5)
  assert.match(pinnedFacts.trustPenalty, /cut to 10% from 95/)
  assert.equal((proxy as any)._policyFacts(flagged, { serviceId: 'other-model' }).trustScore, 95)
  assert.equal((proxy as any)._policyFacts(flagged, null).trustScore, 95)
})

test('model-only cached-input pricing penalty does not bury a substantially stronger peer', async () => {
  const priced = makePeer('a', ['openai'])
  priced.onChainReputationScore = 20
  priced.providerPricing = {
    openai: {
      defaults: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 },
      services: {
        'cache-model': { inputUsdPerMillion: 2, outputUsdPerMillion: 4, cachedInputUsdPerMillion: 0.2 },
      },
    },
  }
  priced.providerServiceApiProtocols = {
    openai: { services: { 'cache-model': ['openai-chat-completions'] } },
  }
  const unpriced = makePeer('b', ['openai'])
  unpriced.onChainReputationScore = 100
  unpriced.providerServiceApiProtocols = {
    openai: { services: { 'cache-model': ['openai-chat-completions'] } },
  }
  const proxy = makeBuyerProxyWithPeers([priced, unpriced], [priced, unpriced], permissiveRouter())
  let selectedPeerId = ''
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    selectedPeerId = peer.peerId
    return {
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ ok: true })),
    }
  }

  const res = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'cache-model', messages: [] } }))

  assert.equal(res.statusCode, 200)
  assert.equal(selectedPeerId, unpriced.peerId)
})

test('model-only request keeps reputation ordering when cached-input pricing is absent for all peers', async () => {
  const lower = makePeer('a', ['openai'])
  lower.onChainReputationScore = 20
  lower.providerServiceApiProtocols = {
    openai: { services: { 'no-cache-model': ['openai-chat-completions'] } },
  }
  const higher = makePeer('b', ['openai'])
  higher.onChainReputationScore = 100
  higher.providerServiceApiProtocols = {
    openai: { services: { 'no-cache-model': ['openai-chat-completions'] } },
  }
  const proxy = makeBuyerProxyWithPeers([lower, higher], [lower, higher], permissiveRouter())
  let selectedPeerId = ''
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    selectedPeerId = peer.peerId
    return {
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ ok: true })),
    }
  }

  const res = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'no-cache-model', messages: [] } }))

  assert.equal(res.statusCode, 200)
  assert.equal(selectedPeerId, higher.peerId)
})

test('model-only request routes through a legacy peer-wide service announcement', async () => {
  const peer = makePeer('a', ['openai']) as PeerInfo & { services: string[] }
  peer.services = ['gpt-5.6-terra']
  const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
  let selectedPeerId = ''
  let selectedBody: Record<string, unknown> | null = null
  ;(proxy as any)._node.sendRequest = async (selectedPeer: PeerInfo, request: { requestId: string; body: Uint8Array }) => {
    selectedPeerId = selectedPeer.peerId
    selectedBody = parseJsonBody(request.body)
    return {
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ ok: true })),
    }
  }

  const res = await invokeProxy(proxy, makeProxyRequest({
    body: { model: 'gpt-56-terra', messages: [] },
  }))

  assert.equal(res.statusCode, 200)
  assert.equal(selectedPeerId, peer.peerId)
  assert.equal(selectedBody?.['model'], 'gpt-5.6-terra')
})

test('model-only request routes when the request path has no detectable protocol', async () => {
  const peer = makePeer('a', ['openai'])
  peer.providerServiceApiProtocols = {
    openai: { services: { 'embedding-model': ['openai-chat-completions'] } },
  }
  const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
  let selectedBody: Record<string, unknown> | null = null
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: { requestId: string; body: Uint8Array }) => {
    selectedBody = parseJsonBody(request.body)
    return {
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{}'),
    }
  }

  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/models/custom-operation',
    body: { model: 'embedding-model', input: 'hello' },
  }))

  assert.equal(res.statusCode, 200)
  assert.equal(selectedBody?.['model'], 'embedding-model')
})

test('model-only request uses the cheapest duplicate service advertised by one peer', async () => {
  const peer = makePeer('a', ['openai'])
  peer.providerPricing = {
    openai: {
      defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
      services: {
        'gpt-5.6-sol': { inputUsdPerMillion: 5, outputUsdPerMillion: 10 },
        'gpt-56-sol': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
      },
    },
  }
  peer.providerServiceApiProtocols = {
    openai: {
      services: {
        'gpt-5.6-sol': ['openai-chat-completions'],
        'gpt-56-sol': ['openai-chat-completions'],
      },
    },
  }
  const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
  let selectedBody: Record<string, unknown> | null = null
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: { requestId: string; body: Uint8Array }) => {
    selectedBody = parseJsonBody(request.body)
    return {
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ ok: true })),
    }
  }

  const res = await invokeProxy(proxy, makeProxyRequest({
    body: { model: 'gpt-5.6-sol', messages: [] },
  }))

  assert.equal(res.statusCode, 200)
  assert.equal(selectedBody?.['model'], 'gpt-56-sol')
})

test('antseed alias with a model-only default route uses automatic peer selection', async () => {
  const lower = makePeer('a', ['openai'])
  lower.onChainReputationScore = 40
  lower.providerServiceApiProtocols = {
    openai: { services: { 'gpt-56-sol': ['openai-chat-completions'] } },
  }
  const higher = makePeer('b', ['openai'])
  higher.onChainReputationScore = 90
  higher.providerServiceApiProtocols = {
    openai: { services: { 'openai-gpt-56-sol': ['openai-chat-completions'] } },
  }
  const proxy = makeBuyerProxyWithPeers([lower, higher], [lower, higher], permissiveRouter())
  ;(proxy as any)._defaultRoutedModel = 'gpt-5.6-sol'
  let selectedPeerId = ''
  let selectedBody: Record<string, unknown> | null = null
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string; body: Uint8Array }) => {
    selectedPeerId = peer.peerId
    selectedBody = parseJsonBody(request.body)
    return {
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ ok: true })),
    }
  }

  const res = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'antseed', messages: [] } }))

  assert.equal(res.statusCode, 200)
  assert.equal(selectedPeerId, higher.peerId)
  assert.equal(selectedBody?.['model'], 'openai-gpt-56-sol')
})

test('model-only routing skips higher-reputation peers rejected by buyer policy', async () => {
  const allowed = makePeer('a', ['openai'])
  allowed.reputationScore = 60
  allowed.providerServiceApiProtocols = {
    openai: { services: { 'gpt-5': ['openai-chat-completions'] } },
  }
  const rejected = makePeer('b', ['openai'])
  rejected.reputationScore = 95
  rejected.providerServiceApiProtocols = {
    openai: { services: { 'GPT 5': ['openai-chat-completions'] } },
  }
  const router = {
    allowsPeerForPolicy: (_request: unknown, peer: PeerInfo) => peer.peerId === allowed.peerId,
    onResult: () => {},
  }
  const proxy = makeBuyerProxyWithPeers([allowed, rejected], [allowed, rejected], router)
  let selectedPeerId = ''
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    selectedPeerId = peer.peerId
    return {
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ ok: true })),
    }
  }

  const res = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-5', messages: [] } }))

  assert.equal(res.statusCode, 200)
  assert.equal(selectedPeerId, allowed.peerId)
})

test('/models order and model-only dispatch use the same Price + Trust ranking', async () => {
  const cobaltRelay = makePeer('a', ['openai'])
  cobaltRelay.onChainReputationScore = 99
  cobaltRelay.providerPricing = {
    openai: { defaults: { inputUsdPerMillion: 1.88, outputUsdPerMillion: 9.38 } },
  }
  cobaltRelay.providerServiceApiProtocols = {
    openai: { services: { 'kimi-k3': ['openai-chat-completions'] } },
  }
  const emberRoute = makePeer('b', ['openai'])
  emberRoute.onChainReputationScore = 96
  emberRoute.providerPricing = {
    openai: { defaults: { inputUsdPerMillion: 0.9, outputUsdPerMillion: 2.7 } },
  }
  emberRoute.providerServiceApiProtocols = {
    openai: { services: { 'Kimi K3': ['openai-chat-completions'] } },
  }
  const proxy = makeBuyerProxyWithPeers(
    [cobaltRelay, emberRoute],
    [cobaltRelay, emberRoute],
    permissiveRouter(),
    undefined,
    priceAndTrustPreferences,
  )
  let selectedPeerId = ''
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    selectedPeerId = peer.peerId
    return {
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ peerId: peer.peerId })),
    }
  }

  const modelsRes = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/v1/models/kimi-k3' }))
  const peerOrder = (JSON.parse(modelsRes.body) as { peers: Array<{ peerId: string }> }).peers
    .map((peer) => peer.peerId)
  const completionRes = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'kimi-k3', messages: [] } }))

  assert.equal(modelsRes.statusCode, 200)
  assert.deepEqual(peerOrder, [emberRoute.peerId, cobaltRelay.peerId])
  assert.equal(completionRes.statusCode, 200)
  assert.equal(selectedPeerId, emberRoute.peerId)
})

test('/v1/models lists the reference price the proxy holds, in the list and for one model', async () => {
  const seller = makePeer('a', ['openai'])
  seller.providerPricing = { openai: { defaults: { inputUsdPerMillion: 0.9, outputUsdPerMillion: 2.7 } } }
  seller.providerServiceApiProtocols = { openai: { services: { 'kimi-k3': ['openai-chat-completions'] } } }
  let held: ReturnType<typeof parseRetailPrices> = null
  const proxy = makeBuyerProxyWithPeers([seller], [seller], permissiveRouter(), undefined, undefined, undefined, { referencePrices: { current: () => held } })
  const listed = async (path: string) => JSON.parse((await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path }))).body)

  // Before the price list is read the listing answers without it.
  assert.equal('reference_price' in (await listed('/v1/models/kimi-k3')), false)

  held = parseRetailPrices({ data: [{ id: 'moonshotai/kimi-k3', pricing: { prompt: '0.000003', completion: '0.000009' } }] })
  const expected = { input_usd_per_million: 3, output_usd_per_million: 9 }
  assert.deepEqual((await listed('/v1/models/kimi-k3')).reference_price, expected)
  const all = (await listed('/v1/models')).data as Array<{ id: string; reference_price?: unknown }>
  assert.deepEqual(all.find((model) => model.id === 'kimi-k3')?.reference_price, expected)
})

test('Price + Trust routing falls back after the preferred cheaper peer fails', async () => {
  const cobaltRelay = makePeer('a', ['openai'])
  cobaltRelay.onChainReputationScore = 99
  cobaltRelay.providerPricing = {
    openai: { defaults: { inputUsdPerMillion: 1.88, outputUsdPerMillion: 9.38 } },
  }
  cobaltRelay.providerServiceApiProtocols = {
    openai: { services: { 'kimi-k3': ['openai-chat-completions'] } },
  }
  const emberRoute = makePeer('b', ['openai'])
  emberRoute.onChainReputationScore = 96
  emberRoute.providerPricing = {
    openai: { defaults: { inputUsdPerMillion: 0.9, outputUsdPerMillion: 2.7 } },
  }
  emberRoute.providerServiceApiProtocols = {
    openai: { services: { 'Kimi K3': ['openai-chat-completions'] } },
  }
  const proxy = makeBuyerProxyWithPeers(
    [cobaltRelay, emberRoute],
    [cobaltRelay, emberRoute],
    permissiveRouter(),
    undefined,
    priceAndTrustPreferences,
  )
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    attempts.push(peer.peerId)
    return {
      requestId: request.requestId,
      statusCode: peer.peerId === emberRoute.peerId ? 503 : 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ peerId: peer.peerId })),
    }
  }

  const res = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'kimi-k3', messages: [] } }))

  assert.equal(res.statusCode, 200)
  assert.deepEqual(attempts, [emberRoute.peerId, cobaltRelay.peerId])
})

test('model-only routing falls back to the next reputable peer after a retryable failure', async () => {
  const first = makePeer('a', ['openai'])
  first.reputationScore = 95
  first.providerServiceApiProtocols = {
    openai: { services: { 'gpt-5': ['openai-chat-completions'] } },
  }
  const second = makePeer('b', ['openai'])
  second.reputationScore = 80
  second.providerServiceApiProtocols = {
    openai: { services: { 'GPT 5': ['openai-chat-completions'] } },
  }
  const proxy = makeBuyerProxyWithPeers([first, second], [first, second], permissiveRouter())
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    attempts.push(peer.peerId)
    return {
      requestId: request.requestId,
      statusCode: peer.peerId === first.peerId ? 503 : 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ peerId: peer.peerId })),
    }
  }

  const res = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt5', messages: [] } }))

  assert.equal(res.statusCode, 200)
  assert.deepEqual(attempts, [first.peerId, second.peerId])
  assert.equal(JSON.parse(res.body).peerId, second.peerId)
})

test('model-only routing retries a rate-limited peer before falling back', async () => {
  const first = makePeer('a', ['openai'])
  first.reputationScore = 95
  first.providerServiceApiProtocols = {
    openai: { services: { 'gpt-5': ['openai-chat-completions'] } },
  }
  const second = makePeer('b', ['openai'])
  second.reputationScore = 80
  second.providerServiceApiProtocols = {
    openai: { services: { 'GPT 5': ['openai-chat-completions'] } },
  }
  const proxy = makeBuyerProxyWithPeers([first, second], [first, second], permissiveRouter())
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    attempts.push(peer.peerId)
    const firstAttempts = attempts.filter((peerId) => peerId === first.peerId).length
    const statusCode = peer.peerId === first.peerId && firstAttempts < 3 ? 429 : 200
    return {
      requestId: request.requestId,
      statusCode,
      headers: { 'content-type': 'application/json', 'retry-after': '0' },
      body: Buffer.from(JSON.stringify({ peerId: peer.peerId })),
    }
  }

  const res = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-5', messages: [] } }))

  assert.equal(res.statusCode, 200)
  assert.deepEqual(attempts, [first.peerId, first.peerId, first.peerId])
})

test('model-only routing falls back after three rate-limit responses from one peer', async () => {
  const first = makePeer('a', ['openai'])
  first.reputationScore = 95
  first.providerServiceApiProtocols = {
    openai: { services: { 'gpt-5': ['openai-chat-completions'] } },
  }
  const second = makePeer('b', ['openai'])
  second.reputationScore = 80
  second.providerServiceApiProtocols = {
    openai: { services: { 'GPT 5': ['openai-chat-completions'] } },
  }
  const proxy = makeBuyerProxyWithPeers([first, second], [first, second], permissiveRouter())
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    attempts.push(peer.peerId)
    return {
      requestId: request.requestId,
      statusCode: peer.peerId === first.peerId ? 429 : 200,
      headers: { 'content-type': 'application/json', 'retry-after': '0' },
      body: Buffer.from(JSON.stringify({ peerId: peer.peerId })),
    }
  }

  const res = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-5', messages: [] } }))

  assert.equal(res.statusCode, 200)
  assert.deepEqual(attempts, [first.peerId, first.peerId, first.peerId, second.peerId])
})

/** Two sellers of one model, the first ranked higher, where `answer` decides each seller's reply. */
function reserveInFlightSellers(answer: (peer: PeerInfo, request: { requestId: string }) => SerializedHttpResponse, withSecond = true) {
  const first = makePeer('a', ['openai'])
  first.reputationScore = 95
  first.providerServiceApiProtocols = { openai: { services: { 'gpt-5': ['openai-chat-completions'] } } }
  const second = makePeer('b', ['openai'])
  second.reputationScore = 80
  second.providerServiceApiProtocols = { openai: { services: { 'gpt-5': ['openai-chat-completions'] } } }
  const peers = withSecond ? [first, second] : [first]
  const proxy = makeBuyerProxyWithPeers(peers, peers, permissiveRouter())
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    attempts.push(peer.peerId === first.peerId ? 'first' : 'second')
    return answer(peer, request)
  }
  return { proxy, first, attempts }
}
/** A seller's 429 for unpaid requests in flight on its channel, as the buyer returns it once it stopped retrying it there. */
const reserveInFlight = (requestId: string): SerializedHttpResponse => ({
  requestId,
  statusCode: 429,
  headers: { 'content-type': 'application/json', 'retry-after': '1' },
  body: Buffer.from(JSON.stringify({ error: { code: CHANNEL_RESERVE_IN_FLIGHT_CODE, message: 'retry shortly' } })),
})

test('a reserve 429 the buyer already retried on a seller goes to the next seller at once, not to the same one again', async () => {
  const { proxy, first, attempts } = reserveInFlightSellers((peer, request) => peer.peerId === first.peerId
    ? reserveInFlight(request.requestId)
    : { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ peerId: peer.peerId })) })
  const res = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-5', messages: [] } }))
  assert.equal(res.statusCode, 200)
  assert.deepEqual(attempts, ['first', 'second'])
})

test('a reserve 429 the buyer already retried on the only seller is returned, not retried there again', async () => {
  const { proxy, attempts } = reserveInFlightSellers((_peer, request) => reserveInFlight(request.requestId), false)
  const res = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-5', messages: [] } }))
  assert.equal(res.statusCode, 429)
  assert.deepEqual(attempts, ['first'])
})

test('a reserve 429 from a Chat Completions seller to a Messages client goes to the next seller, though the translation drops its code', async () => {
  const chatAnswer = (requestId: string, peerId: string): SerializedHttpResponse => ({
    requestId,
    statusCode: 200,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({
      id: 'chatcmpl-1', object: 'chat.completion', model: 'gpt-5',
      choices: [{ index: 0, message: { role: 'assistant', content: `from ${peerId.slice(0, 4)}` }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    })),
  })
  const { proxy, first, attempts } = reserveInFlightSellers((peer, request) => peer.peerId === first.peerId
    ? reserveInFlight(request.requestId)
    : chatAnswer(request.requestId, peer.peerId))
  // Whichever way the request goes out, each seller answers the same.
  const node = (proxy as any)._node
  node.sendRequestStream = async (peer: PeerInfo, request: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
    const response: SerializedHttpResponse = await node.sendRequest(peer, request)
    callbacks.onResponseStart?.(response, { streaming: false })
    return response
  }
  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/messages',
    body: { model: 'gpt-5', max_tokens: 128, messages: [{ role: 'user', content: 'hello' }] },
  }))
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(attempts, ['first', 'second'])
})

test('model-only routing skips a cooling-down peer when another offer is ready', async () => {
  const clock = makeTestClock()
  const cooling = makePeer('a', ['openai'])
  cooling.reputationScore = 95
  cooling.providerServiceApiProtocols = {
    openai: { services: { 'gpt-5': ['openai-chat-completions'] } },
  }
  const ready = makePeer('b', ['openai'])
  ready.reputationScore = 70
  ready.providerServiceApiProtocols = {
    openai: { services: { 'GPT 5': ['openai-chat-completions'] } },
  }
  const proxy = makeBuyerProxyWithPeers([cooling, ready], [cooling, ready], permissiveRouter(), clock.now)
  ;(proxy as any)._peerHealth.set(cooling.peerId, {
    failureStreak: 3,
    windowStartedAt: clock.now(),
    episodeStartedAt: clock.now(),
    cooldownUntil: clock.now() + 60_000,
    lastFailureAt: clock.now(),
    lastSuccessAt: 0,
    lastReason: 'seller-5xx',
  })
  let selectedPeerId = ''
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    selectedPeerId = peer.peerId
    return {
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{}'),
    }
  }

  const res = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-5', messages: [] } }))

  assert.equal(res.statusCode, 200)
  assert.equal(selectedPeerId, ready.peerId)
})

test('POST /v1/systemone routes only to peers advertising typesafe-systemone', async () => {
  const chatOnly = makePeer('a', ['openai'])
  chatOnly.reputationScore = 95
  chatOnly.providerServiceApiProtocols = {
    openai: { services: { jev: ['openai-chat-completions'] } },
  }
  const decision = makePeer('b', ['openai'])
  decision.reputationScore = 80
  decision.providerServiceApiProtocols = {
    openai: { services: { jev: ['typesafe-systemone'] } },
  }
  const proxy = makeBuyerProxyWithPeers([chatOnly, decision], [chatOnly, decision], permissiveRouter())
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string; path: string }) => {
    attempts.push(peer.peerId)
    assert.equal(request.path, '/v1/systemone')
    return {
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ model: 'jev', answers: {}, usage: { input_tokens: 3, output_tokens: 1 } })),
    }
  }

  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/systemone',
    body: { model: 'jev', state: 'hello', questions: { ok: { type: 'noul', instructions: 'Is it fine?' } } },
  }))

  assert.equal(res.statusCode, 200)
  assert.deepEqual(attempts, [decision.peerId])
})

test('a model whose every seller reports it failing gets a self health error, not model_not_found', async () => {
  const failing = makePeer('b', ['openai'])
  failing.providerPricing = { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { 'gpt-6-sol': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } } }
  failing.providerServiceApiProtocols = { openai: { services: { 'gpt-6-sol': ['openai-chat-completions'] } } }
  failing.providerServiceHealth = { openai: { services: { 'gpt-6-sol': { status: 'failing', reason: 'timeout', consecutiveFailures: 3 } } } }
  const proxy = makeBuyerProxyWithPeers([failing], [failing], permissiveRouter())
  ;(proxy as any)._node.sendRequest = async () => { throw new Error('must not reach a peer') }

  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/chat/completions',
    body: { model: 'gpt-6-sol', messages: [{ role: 'user', content: 'hi' }] },
  }))

  assert.equal(res.statusCode, 503)
  const body = JSON.parse(res.body)
  assert.equal(body.error.code, 'seller_self_health_failing')
  assert.match(body.error.message, /^The only seller serving "gpt-6-sol" reports it failing\.\nThe seller's self health check for "gpt-6-sol" has been failing \(the upstream timed out, 3 failed checks in a row\)\./)
})

test('a failing seller that advertises the required parameters gets the self health error, else the capability error', async () => {
  const seller = (supportedParameters: string[]) => {
    const failing = makePeer('b', ['openai'])
    failing.providerPricing = { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { 'gpt-6-sol': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } } }
    failing.providerServiceApiProtocols = { openai: { services: { 'gpt-6-sol': ['openai-chat-completions'] } } }
    failing.providerServiceCapabilities = { openai: { services: { 'gpt-6-sol': { supportedParameters } } } }
    failing.providerServiceHealth = { openai: { services: { 'gpt-6-sol': { status: 'failing', reason: 'timeout' } } } }
    return failing
  }
  const send = async (peer: PeerInfo) => {
    const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
    ;(proxy as any)._node.sendRequest = async () => { throw new Error('must not reach a peer') }
    const res = await invokeProxy(proxy, makeProxyRequest({
      path: '/v1/chat/completions',
      headers: { 'x-antseed-required-parameters': 'seed' },
      body: { model: 'gpt-6-sol', messages: [{ role: 'user', content: 'hi' }] },
    }))
    return [res.statusCode, JSON.parse(res.body).error.code]
  }

  assert.deepEqual(await send(seller(['seed'])), [503, 'seller_self_health_failing'])
  assert.deepEqual(await send(seller([])), [422, 'required_capability_unavailable'])
})

test('a healthy seller without the required parameters does not hide a capable seller failing', async () => {
  const seller = (seed: string, supportedParameters: string[], failing: boolean) => {
    const peer = makePeer(seed, ['openai'])
    peer.providerPricing = { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { 'gpt-6-sol': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } } }
    peer.providerServiceApiProtocols = { openai: { services: { 'gpt-6-sol': ['openai-chat-completions'] } } }
    peer.providerServiceCapabilities = { openai: { services: { 'gpt-6-sol': { supportedParameters } } } }
    if (failing) peer.providerServiceHealth = { openai: { services: { 'gpt-6-sol': { status: 'failing', reason: 'timeout' } } } }
    return peer
  }
  const peers = [seller('b', ['seed'], true), seller('c', [], false)]
  const proxy = makeBuyerProxyWithPeers(peers, peers, permissiveRouter())
  ;(proxy as any)._node.sendRequest = async () => { throw new Error('must not reach a peer') }

  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/chat/completions',
    headers: { 'x-antseed-required-parameters': 'seed' },
    body: { model: 'gpt-6-sol', messages: [{ role: 'user', content: 'hi' }] },
  }))

  assert.equal(res.statusCode, 503)
  assert.equal(JSON.parse(res.body).error.code, 'seller_self_health_failing')
})

test('a capable failing provider gets the self health error next to an incapable one on the same seller', async () => {
  const route = (price: number, supportedParameters: string[]) => ({
    pricing: { defaults: { inputUsdPerMillion: price, outputUsdPerMillion: price }, services: { 'gpt-6-sol': { inputUsdPerMillion: price, outputUsdPerMillion: price } } },
    protocols: { services: { 'gpt-6-sol': ['openai-chat-completions' as const] } },
    capabilities: { services: { 'gpt-6-sol': { supportedParameters } } },
  })
  const failing = { services: { 'gpt-6-sol': { status: 'failing' as const, reason: 'timeout' as const } } }
  const send = async (cheapFailing: boolean) => {
    const peer = makePeer('b', ['cheap', 'capable'])
    const cheap = route(1, [])
    const capable = route(5, ['seed'])
    peer.providerPricing = { cheap: cheap.pricing, capable: capable.pricing }
    peer.providerServiceApiProtocols = { cheap: cheap.protocols, capable: capable.protocols }
    peer.providerServiceCapabilities = { cheap: cheap.capabilities, capable: capable.capabilities }
    peer.providerServiceHealth = cheapFailing ? { cheap: failing, capable: failing } : { capable: failing }
    const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
    ;(proxy as any)._node.sendRequest = async () => { throw new Error('must not reach a peer') }
    const res = await invokeProxy(proxy, makeProxyRequest({
      path: '/v1/chat/completions',
      headers: { 'x-antseed-required-parameters': 'seed' },
      body: { model: 'gpt-6-sol', messages: [{ role: 'user', content: 'hi' }] },
    }))
    return [res.statusCode, JSON.parse(res.body).error.code]
  }

  assert.deepEqual(await send(false), [503, 'seller_self_health_failing'])
  assert.deepEqual(await send(true), [503, 'seller_self_health_failing'])
})

test('price policy checks the provider the route sends through, not the first healthy one', async () => {
  const peer = makePeer('b', ['a', 'b', 'c'])
  const price = (usd: number) => ({ defaults: { inputUsdPerMillion: usd, outputUsdPerMillion: usd }, services: { 'gpt-6-sol': { inputUsdPerMillion: usd, outputUsdPerMillion: usd } } })
  const chat = { services: { 'gpt-6-sol': ['openai-chat-completions' as const] } }
  peer.providerPricing = { a: price(1), b: price(100), c: price(2) }
  peer.providerServiceApiProtocols = { a: chat, b: chat, c: chat }
  peer.providerServiceHealth = { a: { services: { 'gpt-6-sol': { status: 'failing', reason: 'timeout' } } } }
  const router = await localPlugin.createRouter({ ANTSEED_MAX_PRICING_JSON: JSON.stringify({ defaults: { inputUsdPerMillion: 10, outputUsdPerMillion: 10 } }) })
  const proxy = makeBuyerProxyWithPeers([peer], [peer], router)
  const providers: string[] = []
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: SerializedHttpRequest) => {
    providers.push(request.headers['x-antseed-provider'] ?? '')
    return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{}') }
  }

  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/chat/completions',
    body: { model: 'gpt-6-sol', messages: [{ role: 'user', content: 'hi' }] },
  }))

  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(providers, ['c'])
})

test('a healthy seller ruled out by policy keeps the policy answer, not a self health error', async () => {
  const failing = makePeer('b', ['openai'])
  failing.providerPricing = { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { 'gpt-6-sol': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } } }
  failing.providerServiceApiProtocols = { openai: { services: { 'gpt-6-sol': ['openai-chat-completions'] } } }
  failing.providerServiceHealth = { openai: { services: { 'gpt-6-sol': { status: 'failing', reason: 'timeout' } } } }
  const pricey = makePeer('c', ['openai'])
  pricey.providerPricing = { openai: { defaults: { inputUsdPerMillion: 99, outputUsdPerMillion: 99 }, services: { 'gpt-6-sol': { inputUsdPerMillion: 99, outputUsdPerMillion: 99 } } } }
  pricey.providerServiceApiProtocols = { openai: { services: { 'gpt-6-sol': ['openai-chat-completions'] } } }
  const proxy = makeBuyerProxyWithPeers([failing, pricey], [failing, pricey], { allowsPeerForPolicy: () => false, onResult: () => {} })
  ;(proxy as any)._node.sendRequest = async () => { throw new Error('must not reach a peer') }

  for (const path of ['/v1/chat/completions', '/v1/models/custom-operation']) {
    const res = await invokeProxy(proxy, makeProxyRequest({
      path,
      body: { model: 'gpt-6-sol', messages: [{ role: 'user', content: 'hi' }] },
    }))
    assert.notEqual(JSON.parse(res.body).error.code, 'seller_self_health_failing', path)
  }
})

test('chat requests to a decision-only model get unsupported_protocol, not model_not_found', async () => {
  const decision = makePeer('b', ['typesafe'])
  decision.providerServiceApiProtocols = {
    typesafe: { services: { 'jev-latest': ['typesafe-systemone'] } },
  }
  const proxy = makeBuyerProxyWithPeers([decision], [decision], permissiveRouter())
  let forwarded = 0
  ;(proxy as any)._node.sendRequest = async () => {
    forwarded += 1
    throw new Error('must not reach a peer')
  }

  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/chat/completions',
    body: { model: 'jev-latest', messages: [{ role: 'user', content: 'hi' }] },
  }))

  assert.equal(res.statusCode, 400)
  const body = JSON.parse(res.body)
  assert.equal(body.error.code, 'unsupported_protocol')
  assert.deepEqual(body.error.supported_protocols, ['typesafe-systemone'])
  assert.match(body.error.message, /call POST \/v1\/systemone/)
  assert.equal(forwarded, 0)

  const models = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/v1/models?type=decisions' }))
  assert.equal(models.statusCode, 200)
  assert.deepEqual(JSON.parse(models.body).data.map((model: { id: string; type: string }) => [model.id, model.type]), [['jev-latest', 'decision']])
  const text = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/v1/models?type=text' }))
  assert.deepEqual(JSON.parse(text.body).data, [])
})

test('model-only routing does not fail over after a buyer-attributed failure', async () => {
  const first = makePeer('a', ['openai'])
  first.reputationScore = 95
  first.providerServiceApiProtocols = {
    openai: { services: { 'gpt-5': ['openai-chat-completions'] } },
  }
  const second = makePeer('b', ['openai'])
  second.reputationScore = 80
  second.providerServiceApiProtocols = {
    openai: { services: { 'GPT 5': ['openai-chat-completions'] } },
  }
  const proxy = makeBuyerProxyWithPeers([first, second], [first, second], permissiveRouter())
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo) => {
    attempts.push(peer.peerId)
    throw buyerFault('Buyer has insufficient deposits', 'buyer-deposits-insufficient')
  }

  const res = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-5', messages: [] } }))

  assert.equal(res.statusCode, 503)
  assert.deepEqual(attempts, [first.peerId])
  assert.equal(JSON.parse(res.body).error.code, ANTSEED_BUYER_FAULT_ERROR_CODE)
})

test('video validation and buyer budget failures return client errors without penalizing sellers', async () => {
  for (const [code, status] of [['invalid-request', 400], ['buyer-budget-too-low', 422]] as const) {
    const peer = makePeer('a', ['venice'])
    peer.providerServiceApiProtocols = { venice: { services: { video: ['venice-video'] } } }
    const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
    ;(proxy as any)._node.sendRequest = async () => { throw buyerFault('Invalid video request', code) }
    const result = await invokeProxy(proxy, makeProxyRequest({ path: '/api/v1/video/queue', body: { model: 'video', prompt: 'boat' } }))
    assert.equal(result.statusCode, status)
    assert.equal(JSON.parse(result.body).error.code, ANTSEED_BUYER_FAULT_ERROR_CODE)
    assert.equal((proxy as any)._peerHealth.get(peer.peerId)?.failureStreak ?? 0, 0)
  }
})

test('pinned proxy request reports when the pinned peer is not discoverable', async () => {
  const pinnedPeerId = 'a'.repeat(40)
  const otherPeer = makePeer('b', ['openai'])
  const proxy = makeBuyerProxyWithPeers([otherPeer])
  const req = makeProxyRequest({
    headers: {
      'x-antseed-pin-peer': pinnedPeerId,
    },
  })

  const res = await invokeProxy(proxy, req)

  assert.equal(res.statusCode, 502)
  assert.match(res.body, /is not reachable right now/)
  assert.match(res.body, /It may be offline, not announcing, or temporarily unreachable/)
})

for (const hasOtherSeller of [true, false]) {
  const scenario = hasOtherSeller ? 'the refresh misses it' : 'discovery finds no sellers'

  test(`pinned proxy request looks the peer up on its own DHT topic when ${scenario}`, async () => {
    const discoveredPeers = hasOtherSeller ? [makePeer('b', ['openai'])] : []
    const pinnedPeer = makePeer('a', ['openai'])
    pinnedPeer.publicAddress = '198.51.100.20:14532'
    pinnedPeer.providerServiceApiProtocols = { openai: { services: { 'gpt-5': ['openai-chat-completions'] } } }
    const proxy = makeBuyerProxyWithPeers([...discoveredPeers], [...discoveredPeers], permissiveRouter())
    ;(proxy as any)._mergeStateFile = async () => {}
    ;(proxy as any)._node.findPeer = async () => ({ ...pinnedPeer })
    const attempts: string[] = []
    ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
      attempts.push(peer.publicAddress ?? '')
      return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{}') }
    }

    const res = await invokeProxy(proxy, makeProxyRequest({
      headers: { 'x-antseed-pin-peer': pinnedPeer.peerId },
      body: { model: 'gpt-5', messages: [] },
    }))

    assert.equal(res.statusCode, 200)
    assert.deepEqual(attempts, ['198.51.100.20:14532'])
  })
}

test('a pinned seller found by its own lookup keeps the score the buyer knows', async () => {
  const services = { openai: { services: { 'gpt-5': ['openai-chat-completions' as const] } } }
  const pinnedPeer: PeerInfo = { ...makePeer('a', ['openai']), publicAddress: '198.51.100.10:14532', providerServiceApiProtocols: services }
  const asked: Array<[string | undefined, number | undefined]> = []
  const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 }, port: 0, dataDir: '/tmp/antseed-test', node: {
    router: permissiveRouter(),
    discoverPeers: async () => [makePeer('b', ['openai'])],
    findPeer: async () => ({ ...pinnedPeer, publicAddress: '198.51.100.20:14532' }),
    sendRequest: async (peer: PeerInfo, request: { requestId: string }) => {
      asked.push([peer.publicAddress, peer.onChainReputationScore])
      return jsonResponse(request.requestId, 200, {})
    },
  } as any }) as any
  proxy._mergeStateFile = async () => true
  // Known, but the cache is stale, so the request refreshes first.
  proxy._cachedPeers = [{ ...pinnedPeer, onChainReputationScore: 80 }]

  await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-antseed-pin-peer': pinnedPeer.peerId }, body: { model: 'gpt-5', messages: [] } }))

  assert.deepEqual(asked, [['198.51.100.20:14532', 80]])
})

test('verifier preimage capture header stays local and enables exact capture', async () => {
  const peer = makePeer('a', ['openai'])
  const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
  let capturedHeaders: Record<string, string> | null = null
  let capturedCaptureFlag: boolean | undefined
  ;(proxy as any)._node.sendRequest = async (
    _peer: PeerInfo,
    request: { requestId: string; headers: Record<string, string> },
    options: { captureResponseAuthPreimages?: boolean },
  ) => {
    capturedHeaders = request.headers
    capturedCaptureFlag = options.captureResponseAuthPreimages
    return {
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{"choices":[{"message":{"content":"ok"}}]}'),
    }
  }

  const res = await invokeProxy(proxy, makeProxyRequest({
    headers: {
      'x-antseed-pin-peer': peer.peerId,
      'x-antseed-capture-response-auth-preimages': '1',
    },
  }))

  assert.equal(res.statusCode, 200)
  assert.equal(capturedHeaders?.['x-antseed-capture-response-auth-preimages'], undefined)
  assert.equal(capturedCaptureFlag, true)
})

test('pinned proxy request surfaces a 403 without failing over to another peer', async () => {
  // An explicit pin is a hard constraint: even with another peer serving the
  // same model, the pinned peer's error is surfaced rather than re-routed.
  const pinnedPeer = makePeer('a', ['openai'])
  pinnedPeer.providerServiceApiProtocols = {
    openai: { services: { 'gpt-5': ['openai-chat-completions'] } },
  }
  const otherPeer = makePeer('b', ['openai'])
  otherPeer.providerServiceApiProtocols = {
    openai: { services: { 'GPT 5': ['openai-chat-completions'] } },
  }
  const proxy = makeBuyerProxyWithPeers([pinnedPeer, otherPeer], [pinnedPeer, otherPeer], permissiveRouter())
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    attempts.push(peer.peerId)
    return {
      requestId: request.requestId,
      statusCode: 403,
      headers: { 'content-type': 'text/html' },
      body: Buffer.from('<html><body><h1>403 Forbidden</h1></body></html>'),
    }
  }

  const res = await invokeProxy(proxy, makeProxyRequest({
    headers: { 'x-antseed-pin-peer': pinnedPeer.peerId },
    body: { model: 'gpt-5', messages: [] },
  }))

  assert.equal(res.statusCode, 403)
  assert.deepEqual(attempts, [pinnedPeer.peerId])
})

test('model-only routing fails over to the next peer after a 401 or 403', async () => {
  for (const statusCode of [401, 403]) {
    const first = makePeer('a', ['openai'])
    first.reputationScore = 95
    first.providerServiceApiProtocols = {
      openai: { services: { 'gpt-5': ['openai-chat-completions'] } },
    }
    const second = makePeer('b', ['openai'])
    second.reputationScore = 80
    second.providerServiceApiProtocols = {
      openai: { services: { 'GPT 5': ['openai-chat-completions'] } },
    }
    const proxy = makeBuyerProxyWithPeers([first, second], [first, second], permissiveRouter())
    const attempts: string[] = []
    ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
      attempts.push(peer.peerId)
      return {
        requestId: request.requestId,
        statusCode: peer.peerId === first.peerId ? statusCode : 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify({ peerId: peer.peerId })),
      }
    }

    const res = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-5', messages: [] } }))

    assert.equal(res.statusCode, 200, `expected failover to succeed for upstream ${statusCode}`)
    assert.deepEqual(attempts, [first.peerId, second.peerId])
    assert.equal(JSON.parse(res.body).peerId, second.peerId)
  }
})

test('model-only routing moves past a seller whose cached catalog still lists a model it stopped serving', async () => {
  const stale = makePeer('a', ['openai'])
  stale.reputationScore = 95
  stale.providerServiceApiProtocols = {
    openai: { services: { 'gpt-5': ['openai-chat-completions'] } },
  }
  const serving = makePeer('b', ['openai'])
  serving.reputationScore = 80
  serving.providerServiceApiProtocols = {
    openai: { services: { 'gpt-5': ['openai-chat-completions'] } },
  }
  const proxy = makeBuyerProxyWithPeers([stale, serving], [stale, serving], permissiveRouter())
  ;(proxy as any)._refreshPeersNow = async () => {}
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    attempts.push(peer.peerId)
    const notServed = peer.peerId === stale.peerId
    return {
      requestId: request.requestId,
      statusCode: notServed ? 400 : 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify(notServed
        ? { error: { message: 'Service "gpt-5" is not served by this peer.', type: 'invalid_request_error', code: 'model_not_found' } }
        : { peerId: peer.peerId })),
    }
  }

  const res = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-5', messages: [] } }))

  assert.equal(res.statusCode, 200)
  assert.deepEqual(attempts, [stale.peerId, serving.peerId])
  assert.equal(JSON.parse(res.body).peerId, serving.peerId)
})

test('pinned proxy request rewrites a canonical alias to the advertised service id', async () => {
  const pinnedPeer = makePeer('a', ['openai'])
  pinnedPeer.providerServiceApiProtocols = {
    openai: { services: { 'gpt-5.6-sol': ['openai-chat-completions'] } },
  }
  const proxy = makeBuyerProxyWithPeers([pinnedPeer], [pinnedPeer], permissiveRouter())
  let selectedBody: Record<string, unknown> | null = null
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: { requestId: string; body: Uint8Array }) => {
    selectedBody = parseJsonBody(request.body)
    return {
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{}'),
    }
  }

  const res = await invokeProxy(proxy, makeProxyRequest({
    headers: { 'x-antseed-pin-peer': pinnedPeer.peerId },
    body: { model: 'gpt-56-sol', messages: [] },
  }))

  assert.equal(res.statusCode, 200)
  assert.equal(selectedBody?.['model'], 'gpt-5.6-sol')
})

test('pinned proxy request dispatches when stale metadata misses the requested model', async () => {
  const pinnedPeer = makePeer('a', ['openai'])
  pinnedPeer.providerServiceApiProtocols = {
    openai: { services: { 'known-model': ['openai-chat-completions'] } },
  }
  const proxy = makeBuyerProxyWithPeers([pinnedPeer], [pinnedPeer], permissiveRouter())
  let selectedBody: Record<string, unknown> | null = null
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: { requestId: string; body: Uint8Array }) => {
    selectedBody = parseJsonBody(request.body)
    return {
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{}'),
    }
  }

  const res = await invokeProxy(proxy, makeProxyRequest({
    headers: { 'x-antseed-pin-peer': pinnedPeer.peerId },
    body: { model: 'new-helper-model', messages: [] },
  }))

  assert.equal(res.statusCode, 200)
  assert.equal(selectedBody?.['model'], 'new-helper-model')
})

test('a pinned request naming a provider its peer does not announce uses the peer\'s own provider', () => {
  const pinnedPeer = makePeer('a', ['local-llm'])
  pinnedPeer.providerServiceApiProtocols = { 'local-llm': { services: { llama: ['openai-chat-completions'] } } }
  const plan = resolvePeerRoutePlan(pinnedPeer, 'openai-chat-completions', 'llama', 'openai', { serviceFilterMode: 'lenient' })
  assert.equal(plan?.provider, 'local-llm')
  assert.equal(resolvePeerRoutePlan(pinnedPeer, 'openai-chat-completions', 'llama', 'openai', { serviceFilterMode: 'strict' }), null)
})

test('pinned proxy request reports protocol or service mismatch when provider is available', async () => {
  const pinnedPeer = makePeer('a', ['local-llm'])
  pinnedPeer.providerServiceApiProtocols = {
    'local-llm': {
      services: {
        llama: ['openai-completions'],
      },
    },
  }
  const proxy = makeBuyerProxyWithPeers([pinnedPeer])
  const req = makeProxyRequest({
    path: '/v1/responses',
    headers: {
      'x-antseed-pin-peer': pinnedPeer.peerId,
      'x-antseed-provider': 'local-llm',
    },
    body: { model: 'llama', input: 'hello' },
  })

  const res = await invokeProxy(proxy, req)

  assert.equal(res.statusCode, 502)
  assert.match(res.body, /does not support this request/)
  assert.match(res.body, /provider=local-llm/)
  assert.match(res.body, /protocol=openai-responses/)
})

test('pinned proxy request enforces buyer routing policy', async () => {
  const pinnedPeer = makePeer('a', ['openai'])
  const router = {
    allowsPeerForPolicy: () => false,
  }
  const proxy = makeBuyerProxyWithPeers([pinnedPeer], [pinnedPeer], router)
  const req = makeProxyRequest({
    headers: {
      'x-antseed-pin-peer': pinnedPeer.peerId,
    },
  })

  const res = await invokeProxy(proxy, req)

  assert.equal(res.statusCode, 502)
  assert.match(res.body, /outside your buyer routing policy/)
  assert.match(res.body, /pricing\/reputation limits/)
})

test('a buyer-attributed failure returns 503 and never blames the peer', async () => {
  const peer = makePeer('a', ['openai'])
  const routerResults: unknown[] = []
  const router = {
    allowsPeerForPolicy: () => true,
    onResult: (_peer: PeerInfo, result: unknown) => {
      routerResults.push(result)
    },
  }
  const proxy = makeBuyerProxyWithPeers([peer], [peer], router)
  ;(proxy as any)._cachedPeers = [peer]
  ;(proxy as any)._node.sendRequest = async () => {
    throw buyerFault(
      'Insufficient buyer deposits for reserve top-up: available=0 required=1000',
      'buyer-deposits-insufficient',
    )
  }

  const res = await invokeProxy(proxy, makeProxyRequest({
    headers: {
      'x-antseed-pin-peer': peer.peerId,
    },
  }))

  // 503, not 502: our empty deposit is not the seller's fault, and the user
  // should be pointed at the deposit rather than at a different peer.
  assert.equal(res.statusCode, 503)
  assert.equal(JSON.parse(res.body).error.code, ANTSEED_BUYER_FAULT_ERROR_CODE)
  assert.equal(JSON.parse(res.body).error.param, 'buyer-deposits-insufficient')
  assert.equal(res.headers[ANTSEED_FAULT_ATTRIBUTION_HEADER], 'buyer')
  assert.equal(routerResults.length, 0)

  const health = (proxy as any)._peerHealth.get(peer.peerId)
  assert.equal(health?.lastReason, 'buyer-local')
  assert.equal(health?.failureStreak, 0, 'a buyer fault must never build a peer streak')
  assert.equal(health?.cooldownUntil, 0)
  assert.equal((proxy as any)._cachedPeers[0]?.peerId, peer.peerId)
})

test('a buyer-authored 503 does not affect router metrics or peer health', async () => {
  const peer = makePeer('a', ['openai'])
  const routerResults: Array<{ success: boolean }> = []
  const router = {
    allowsPeerForPolicy: () => true,
    onResult: (_peer: PeerInfo, result: { success: boolean }) => {
      routerResults.push(result)
    },
  }
  const proxy = makeBuyerProxyWithPeers([peer], [peer], router)
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: { requestId: string }) => ({
    requestId: request.requestId,
    statusCode: 503,
    headers: {
      'content-type': 'application/json',
      [ANTSEED_FAULT_ATTRIBUTION_HEADER]: 'buyer',
    },
    body: Buffer.from(JSON.stringify({
      error: 'payment_negotiation_failed',
      reason: 'chain_rpc_unavailable',
    })),
  })

  const res = await invokeProxy(proxy, makeProxyRequest({
    headers: { 'x-antseed-pin-peer': peer.peerId },
  }))

  assert.equal(res.statusCode, 503)
  assert.equal(JSON.parse(res.body).error.code, ANTSEED_BUYER_FAULT_ERROR_CODE)
  assert.equal(JSON.parse(res.body).error.param, 'chain_rpc_unavailable')
  assert.equal(routerResults.length, 0)
  const health = healthOf(proxy, peer)
  assert.equal(health?.lastReason, 'buyer-local')
  assert.equal(health?.failureStreak, 0)
  assert.equal(health?.cooldownUntil, 0)
})

test('a pinned seller failure explains the peer boundary and preserves the seller message', async () => {
  const peer = makePeer('a', ['openai'])
  const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: { requestId: string }) => ({
    requestId: request.requestId,
    statusCode: 503,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({
      error: {
        type: 'billing_configuration_error',
        message: 'No billing tier matches this request.',
      },
    })),
  })

  const res = await invokeProxy(proxy, makeProxyRequest({
    headers: { 'x-antseed-pin-peer': peer.peerId },
  }))

  const parsed = JSON.parse(res.body) as {
    error: {
      type: string
      message: string
      antseed_fault: string
      antseed_pinned: boolean
      peer_message: string
      peer_status: number
    }
  }
  assert.equal(res.statusCode, 503)
  assert.equal(res.headers[ANTSEED_FAULT_ATTRIBUTION_HEADER], 'peer')
  assert.equal(parsed.error.type, 'billing_configuration_error')
  assert.equal(parsed.error.antseed_fault, 'peer')
  assert.equal(parsed.error.antseed_pinned, true)
  assert.equal(parsed.error.peer_message, 'No billing tier matches this request.')
  assert.equal(parsed.error.peer_status, 503)
  assert.equal(parsed.error.message, [
    'Oops, pinned peer could not complete the request.',
    'Antseed is a peer-to-peer network. Try another peer or use Auto routing.',
    'Original Response: {"message":"No billing tier matches this request.","status":503}',
  ].join('\n'))
})

test('a seller cannot inject the reserved buyer-fault error code', async () => {
  const peer = makePeer('a', ['openai'])
  const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: { requestId: string }) => ({
    requestId: request.requestId,
    statusCode: 503,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({
      error: {
        code: ANTSEED_BUYER_FAULT_ERROR_CODE,
        message: `literal ${ANTSEED_BUYER_FAULT_ERROR_CODE}`,
      },
    })),
  })

  const res = await invokeProxy(proxy, makeProxyRequest({
    headers: { 'x-antseed-pin-peer': peer.peerId },
  }))

  assert.equal(JSON.parse(res.body).error.code, 'upstream_error')
  assert.match(JSON.parse(res.body).error.message, new RegExp(ANTSEED_BUYER_FAULT_ERROR_CODE))
})

test('an untagged transport failure records a streak without evicting the peer', async () => {
  const peer = makePeer('a', ['openai'])
  const routerResults: Array<{ success: boolean }> = []
  const router = {
    allowsPeerForPolicy: () => true,
    onResult: (_peer: PeerInfo, result: { success: boolean }) => {
      routerResults.push(result)
    },
  }
  const proxy = makeBuyerProxyWithPeers([peer], [peer], router)
  ;(proxy as any)._cachedPeers = [peer]
  ;(proxy as any)._node.sendRequest = async () => {
    throw new Error('Request abc123 timed out')
  }

  const res = await invokeProxy(proxy, makeProxyRequest({
    headers: {
      'x-antseed-pin-peer': peer.peerId,
    },
  }))

  assert.equal(res.statusCode, 502)
  const parsed = JSON.parse(res.body) as { error: { message: string; peer_message: string } }
  assert.match(parsed.error.message, /Oops, pinned peer could not complete the request/)
  assert.equal(parsed.error.peer_message, 'Request abc123 timed out')
  assert.equal(res.headers[ANTSEED_FAULT_ATTRIBUTION_HEADER], 'peer')
  assert.equal(routerResults.length, 0)
  assert.equal((proxy as any)._peerHealth.get(peer.peerId)?.lastReason, 'request-failed')
  // Cooldown never evicts discovery metadata — the peer stays routable.
  assert.equal((proxy as any)._cachedPeers[0]?.peerId, peer.peerId)
})

test('a timeout does not cool a peer down until another peer proves the buyer is healthy', async () => {
  const clock = makeTestClock()
  const peer = makePeer('a', ['openai'])
  const other = makePeer('b', ['openai'])
  const proxy = makeBuyerProxyWithPeers([peer, other], [peer, other], permissiveRouter(), clock.now)
  ;(proxy as any)._cachedPeers = [peer, other]
  ;(proxy as any)._node.sendRequest = async () => {
    throw new Error('Request abc123 timed out')
  }

  // No success anywhere yet: the buyer itself might be the broken party, so
  // even three failures must not exile the peer.
  await failRepeatedly(proxy, peer, clock)
  assert.equal(healthOf(proxy, peer)?.cooldownUntil, 0)

  // A different peer answering proves our network, RPC and wallet are fine.
  ;(proxy as any)._rememberSuccessfulPeer(other.peerId)
  await failRepeatedly(proxy, peer, clock)
  assert.ok(
    healthOf(proxy, peer)?.cooldownUntil > clock.now(),
    'with corroboration the peer should now be cooling down',
  )
})

test('a cooling-down peer is still dispatched to when a request names it', async () => {
  const clock = makeTestClock()
  const peer = makePeer('a', ['openai'])
  const other = makePeer('b', ['openai'])
  const proxy = makeBuyerProxyWithPeers([peer, other], [peer, other], permissiveRouter(), clock.now)
  ;(proxy as any)._cachedPeers = [peer, other]
  ;(proxy as any)._rememberSuccessfulPeer(other.peerId)
  ;(proxy as any)._node.sendRequest = async () => {
    throw new Error('Request abc123 timed out')
  }
  await failRepeatedly(proxy, peer, clock)
  assert.ok(healthOf(proxy, peer)?.cooldownUntil > clock.now())

  let dispatched = false
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: { requestId: string }) => {
    dispatched = true
    return {
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{}'),
    }
  }

  const res = await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-antseed-pin-peer': peer.peerId } }))
  assert.equal(dispatched, true, 'cooldown is advisory; a named peer must still be tried')
  assert.equal(res.statusCode, 200)
  // And the response clears the cooldown, because the peer plainly answered.
  assert.equal(healthOf(proxy, peer)?.cooldownUntil, 0)
})

test('a 429 records capacity pressure without ever cooling the peer down', async () => {
  const clock = makeTestClock()
  const peer = makePeer('a', ['openai'])
  const other = makePeer('b', ['openai'])
  const proxy = makeBuyerProxyWithPeers([peer, other], [peer, other], permissiveRouter(), clock.now)
  ;(proxy as any)._cachedPeers = [peer, other]
  ;(proxy as any)._rememberSuccessfulPeer(other.peerId)
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: { requestId: string }) => ({
    requestId: request.requestId,
    statusCode: 429,
    headers: { 'content-type': 'text/plain' },
    body: Buffer.from('slow down'),
  })

  await failRepeatedly(proxy, peer, clock, 5)

  const health = healthOf(proxy, peer)
  assert.equal(health?.lastReason, 'seller-busy')
  assert.equal(health?.failureStreak, 0)
  assert.equal(health?.cooldownUntil, 0)
})

test('a seller 503 escalates once the buyer is corroborated as healthy', async () => {
  const clock = makeTestClock()
  const peer = makePeer('a', ['openai'])
  const other = makePeer('b', ['openai'])
  const proxy = makeBuyerProxyWithPeers([peer, other], [peer, other], permissiveRouter(), clock.now)
  ;(proxy as any)._cachedPeers = [peer, other]
  ;(proxy as any)._rememberSuccessfulPeer(other.peerId)
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: { requestId: string }) => ({
    requestId: request.requestId,
    statusCode: 503,
    headers: { 'content-type': 'text/plain' },
    body: Buffer.from('seller down'),
  })

  await failRepeatedly(proxy, peer, clock)

  const health = healthOf(proxy, peer)
  assert.equal(health?.lastReason, 'seller-5xx')
  assert.ok(health?.cooldownUntil > clock.now())
})

test('non-standard seller 5xx responses also build a cooldown streak', async () => {
  const clock = makeTestClock()
  const peer = makePeer('a', ['openai'])
  const other = makePeer('b', ['openai'])
  const proxy = makeBuyerProxyWithPeers([peer, other], [peer, other], permissiveRouter(), clock.now)
  ;(proxy as any)._cachedPeers = [peer, other]
  ;(proxy as any)._rememberSuccessfulPeer(other.peerId)
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: { requestId: string }) => ({
    requestId: request.requestId,
    statusCode: 522,
    headers: { 'content-type': 'text/plain' },
    body: Buffer.from('connection timed out'),
  })

  await failRepeatedly(proxy, peer, clock)

  const health = healthOf(proxy, peer)
  assert.equal(health?.lastReason, 'seller-5xx')
  assert.ok(health?.cooldownUntil > clock.now())
})

test('a clean 4xx counts as proof of life and clears a cooldown', async () => {
  const clock = makeTestClock()
  const peer = makePeer('a', ['openai'])
  const other = makePeer('b', ['openai'])
  const proxy = makeBuyerProxyWithPeers([peer, other], [peer, other], permissiveRouter(), clock.now)
  ;(proxy as any)._cachedPeers = [peer, other]
  ;(proxy as any)._rememberSuccessfulPeer(other.peerId)
  ;(proxy as any)._node.sendRequest = async () => {
    throw new Error('Request abc123 timed out')
  }
  await failRepeatedly(proxy, peer, clock)
  assert.ok(healthOf(proxy, peer)?.cooldownUntil > clock.now())

  // A peer that answers 400 to everything is still reachable. Requiring 2xx
  // here would strand a healthy peer in a cooldown it can never escape.
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: { requestId: string }) => ({
    requestId: request.requestId,
    statusCode: 400,
    headers: { 'content-type': 'text/plain' },
    body: Buffer.from('bad request'),
  })
  await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-antseed-pin-peer': peer.peerId } }))

  const health = healthOf(proxy, peer)
  assert.equal(health?.cooldownUntil, 0)
  assert.equal(health?.failureStreak, 0)
})

test('a non-standard seller 5xx after transport failures proves reachability without clearing the cooldown', async () => {
  const clock = makeTestClock()
  const peer = makePeer('a', ['openai'])
  const other = makePeer('b', ['openai'])
  const proxy = makeBuyerProxyWithPeers([peer, other], [peer, other], permissiveRouter(), clock.now)
  ;(proxy as any)._cachedPeers = [peer, other]
  ;(proxy as any)._rememberSuccessfulPeer(other.peerId)
  ;(proxy as any)._node.sendRequest = async () => { throw new Error('Request timed out') }
  await failRepeatedly(proxy, peer, clock)
  const cooling = healthOf(proxy, peer)
  assert.ok(cooling?.cooldownUntil > clock.now())

  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: { requestId: string }) => ({
    requestId: request.requestId,
    statusCode: 507,
    headers: { 'content-type': 'text/plain' },
    body: Buffer.from('insufficient storage'),
  })
  await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-antseed-pin-peer': peer.peerId } }))

  const after = healthOf(proxy, peer)
  assert.deepEqual(
    {
      cooldownUntil: after?.cooldownUntil,
      failureStreak: after?.failureStreak,
      lastReason: after?.lastReason,
      lastSuccessAt: after?.lastSuccessAt,
      lastReachedAt: peer.lastReachedAt,
    },
    {
      cooldownUntil: clock.now() + 60_000,
      failureStreak: cooling.failureStreak + 1,
      lastReason: 'seller-5xx',
      lastSuccessAt: clock.now(),
      lastReachedAt: clock.now(),
    },
  )
})

/** Seller A answers 503 to everything; by default seller B has answered to vouch for the buyer against A. */
function make503Fixture({ seedCorroboration = true } = {}) {
  const clock = makeTestClock()
  const peer = makePeer('a', ['openai'])
  const other = makePeer('b', ['openai'])
  const proxy = makeBuyerProxyWithPeers([peer, other], [peer, other], permissiveRouter(), clock.now)
  ;(proxy as any)._cachedPeers = [peer, other]
  if (seedCorroboration) (proxy as any)._rememberSuccessfulPeer(other.peerId)
  const answer503 = async (_peer: PeerInfo, request: { requestId: string }) => ({
    requestId: request.requestId, statusCode: 503, headers: { 'content-type': 'text/plain' }, body: Buffer.from('upstream down'),
  })
  ;(proxy as any)._node.sendRequest = answer503
  return { proxy, peer, other, clock, answer503 }
}

test('a 5xx from a seller cooling down after 5xx keeps and lengthens its cooldown', async () => {
  const { proxy, peer, clock } = make503Fixture()
  // failRepeatedly leaves 5 s after the third failure: past the 1 s coalescing, inside the 30 s cooldown.
  await failRepeatedly(proxy, peer, clock)
  const cooling = healthOf(proxy, peer)
  assert.ok(cooling?.cooldownUntil > clock.now(), 'three 503s start a cooldown')
  // A pinned chat (or a failover) still reaches it, and it answers 503 again.
  await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-antseed-pin-peer': peer.peerId } }))
  const after = healthOf(proxy, peer)
  assert.deepEqual({ cooldownUntil: after?.cooldownUntil, streak: after?.failureStreak, lastSuccessAt: after?.lastSuccessAt },
    { cooldownUntil: clock.now() + 60_000, streak: cooling.failureStreak + 1, lastSuccessAt: clock.now() })

  // A real answer still clears it.
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: { requestId: string }) => jsonResponse(request.requestId, 200, { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })
  clock.advance(5_000)
  await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-antseed-pin-peer': peer.peerId } }))
  assert.deepEqual({ cooldownUntil: healthOf(proxy, peer)?.cooldownUntil, streak: healthOf(proxy, peer)?.failureStreak },
    { cooldownUntil: 0, streak: 0 })
})

test('a 5xx keeps the cooldown of a seller that answered 5xx and then timed out', async () => {
  const { proxy, peer, clock, answer503 } = make503Fixture()
  await failRepeatedly(proxy, peer, clock)
  ;(proxy as any)._node.sendRequest = async () => { throw new Error('Request timed out') }
  await failRepeatedly(proxy, peer, clock, 1)
  assert.equal(healthOf(proxy, peer)?.lastReason, 'request-failed')
  ;(proxy as any)._node.sendRequest = answer503
  await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-antseed-pin-peer': peer.peerId } }))
  const after = healthOf(proxy, peer)
  assert.deepEqual({ cooling: after?.cooldownUntil > clock.now(), streak: after?.failureStreak }, { cooling: true, streak: 5 })
})

test("a 5xx that keeps a seller's cooldown still shows the buyer can reach sellers", async () => {
  // Only B has answered so far, and a peer's own answer never vouches for it.
  const { proxy, peer, other, clock } = make503Fixture()
  await failRepeatedly(proxy, peer, clock)
  // A answers 503 while cooling down: it keeps its cooldown, but it answered.
  const answeredAt = clock.now()
  await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-antseed-pin-peer': peer.peerId } }))
  assert.equal(peer.lastReachedAt, answeredAt)
  ;(proxy as any)._node.sendRequest = async () => { throw new Error('Request timed out') }
  await failRepeatedly(proxy, other, clock)
  assert.deepEqual(
    { aCooling: healthOf(proxy, peer)?.cooldownUntil > clock.now(), bCooling: healthOf(proxy, other)?.cooldownUntil > clock.now() },
    { aCooling: true, bCooling: true },
  )
})

test('a 5xx outside cooldown and a 408 both stamp reachability and corroborate the buyer without clearing cooldowns', async () => {
  // A fresh 503 (no cooldown yet) still stamps reachability and corroborates the buyer for other peers.
  const { proxy, peer, other, clock } = make503Fixture({ seedCorroboration: false })
  const firstAt = clock.now()
  await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-antseed-pin-peer': peer.peerId } }))
  assert.deepEqual(
    { lastReachedAt: peer.lastReachedAt, lastSuccessAt: healthOf(proxy, peer)?.lastSuccessAt, cooling: healthOf(proxy, peer)?.cooldownUntil > firstAt },
    { lastReachedAt: firstAt, lastSuccessAt: firstAt, cooling: false },
  )

  // Peer A's 503 proved the buyer can reach sellers, so Peer B's timeouts now cool B down.
  ;(proxy as any)._node.sendRequest = async () => { throw new Error('Request timed out') }
  await failRepeatedly(proxy, other, clock)
  const bCooling = healthOf(proxy, other)
  assert.ok(bCooling?.cooldownUntil > clock.now())

  // Peer B then answers 408 while cooling down: reachability is stamped, cooldown is kept and extended.
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: { requestId: string }) => ({
    requestId: request.requestId, statusCode: 408, headers: { 'content-type': 'text/plain' }, body: Buffer.from('request timeout'),
  })
  const timeoutAt = clock.now()
  await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-antseed-pin-peer': other.peerId } }))
  const bAfter = healthOf(proxy, other)
  assert.deepEqual(
    {
      cooldownUntil: bAfter?.cooldownUntil,
      failureStreak: bAfter?.failureStreak,
      lastReason: bAfter?.lastReason,
      lastSuccessAt: bAfter?.lastSuccessAt,
      lastReachedAt: other.lastReachedAt,
    },
    {
      cooldownUntil: timeoutAt + 60_000,
      failureStreak: bCooling.failureStreak + 1,
      lastReason: 'seller-timeout',
      lastSuccessAt: timeoutAt,
      lastReachedAt: timeoutAt,
    },
  )
})

function makeNetworkModelPeers(): PeerInfo[] {
  const textPeer = makePeer('a', ['openai'])
  textPeer.providerPricing = {
    openai: {
      defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
      services: { 'qwen3-coder': { inputUsdPerMillion: 3, outputUsdPerMillion: 4 } },
    },
  }
  textPeer.providerServiceApiProtocols = {
    openai: { services: { 'qwen3-coder': ['openai-responses'] } },
  }
  textPeer.providerServiceCapabilities = {
    openai: {
      services: {
        'qwen3-coder': {
          contextWindow: 128_000,
          maxOutputTokens: 32_000,
          inputs: ['text', 'image'],
          outputs: ['text'],
          reasoning: true,
          toolUse: true,
          structuredOutput: true,
          supportedParameters: ['temperature', 'tools'],
        },
      },
    },
  }
  textPeer.providerServiceCategories = {
    openai: { services: { 'qwen3-coder': ['chat', 'reasoning'] } },
  }
  const imagePeer = makePeer('b', ['openai'])
  imagePeer.providerServiceApiProtocols = {
    openai: { services: { 'flux-1-schnell': ['openai-images'] } },
  }
  const aliasPeer = makePeer('c', ['anthropic'])
  aliasPeer.providerServiceApiProtocols = {
    anthropic: { services: { 'Claude Opus 5': ['anthropic-messages'] } },
  }
  const secondAliasPeer = makePeer('d', ['anthropic'])
  secondAliasPeer.providerServiceApiProtocols = {
    anthropic: { services: { 'opus-5': ['anthropic-messages'] } },
  }
  return [textPeer, imagePeer, aliasPeer, secondAliasPeer]
}

test('GET /v1/models is answered locally with the network-wide model list', async () => {
  const peers = makeNetworkModelPeers()
  const proxy = makeBuyerProxyWithPeers(peers)
  let forwarded = 0
  ;(proxy as any)._node.sendRequest = async () => {
    forwarded += 1
    throw new Error('must not reach a peer')
  }

  const res = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/v1/models' }))
  assert.equal(res.statusCode, 200)
  // The port-reuse probe in `buyer start` identifies the proxy by this header.
  assert.ok(res.headers['x-antseed-request-id'])
  const body = JSON.parse(res.body)
  assert.equal(body.object, 'list')
  assert.deepEqual(body.data.map((model: { id: string }) => model.id), ['Claude Opus 5', 'flux-1-schnell', 'qwen3-coder'])
  const opus = body.data[0]
  assert.equal(opus.name, 'Claude Opus 5')
  assert.deepEqual(opus.peers.map((peer: { serviceId: string }) => peer.serviceId), ['Claude Opus 5', 'opus-5'])
  const flux = body.data[1]
  assert.equal(flux.type, 'image')
  assert.equal(flux.peers[0]?.peerId, peers[1]?.peerId)
  const qwen = body.data[2]
  assert.equal(qwen.name, 'Qwen3 Coder')
  assert.equal(qwen.type, 'text')
  assert.deepEqual(qwen.supported_protocols, ['openai-responses'])
  assert.equal(qwen.context_length, 128_000)
  assert.equal(qwen.max_output_tokens, 32_000)
  assert.deepEqual(qwen.architecture, {
    input_modalities: ['image', 'text'],
    output_modalities: ['text'],
  })
  assert.deepEqual(qwen.capabilities, {
    reasoning: true,
    tool_use: true,
    structured_output: true,
  })
  assert.deepEqual(qwen.supported_parameters, ['temperature', 'tools'])
  assert.equal(qwen.capability_coverage.context_length, 1)
  assert.equal(qwen.peers[0]?.protocol, 'openai-responses')
  assert.deepEqual(qwen.peers[0]?.categories, ['chat', 'reasoning'])
  assert.equal(qwen.peers[0]?.capabilities?.contextWindow, 128_000)
  assert.equal(qwen.peers[0]?.inputUsdPerMillion, 3)
  assert.equal(forwarded, 0)
})

test('GET /v1/models keeps a model whose cheaper provider fits the price cap, as a real request would use it', async () => {
  const twin = makePeer('a', ['pricey', 'cheap'])
  twin.providerPricing = {
    pricey: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'twin-model': { inputUsdPerMillion: 50, outputUsdPerMillion: 60 } } },
    cheap: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'twin-model': { inputUsdPerMillion: 2, outputUsdPerMillion: 3 } } },
  }
  twin.providerServiceApiProtocols = {
    pricey: { services: { 'twin-model': ['openai-chat-completions'] } },
    cheap: { services: { 'twin-model': ['openai-chat-completions'] } },
  }
  const overCap = makePeer('b', ['pricey'])
  overCap.providerPricing = {
    pricey: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'only-pricey': { inputUsdPerMillion: 50, outputUsdPerMillion: 60 } } },
  }
  overCap.providerServiceApiProtocols = { pricey: { services: { 'only-pricey': ['openai-chat-completions'] } } }
  // As the local router does: a request naming its provider is priced through that provider.
  const router = {
    allowsPeerForPolicy: (request: SerializedHttpRequest, peer: PeerInfo) => {
      const provider = request.headers['x-antseed-provider'] ?? peer.providers[0]!
      const services = peer.providerPricing![provider]!.services!
      return Object.values(services).every((price) => price.inputUsdPerMillion <= 8)
    },
    onResult: () => undefined,
  }
  const proxy = makeBuyerProxyWithPeers([twin, overCap], [twin, overCap], router)

  const res = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/v1/models' }))
  assert.equal(res.statusCode, 200, res.body)
  const ids = JSON.parse(res.body).data.map((model: { id: string }) => model.id)
  assert.ok(ids.includes('twin-model'), `listed: ${ids.join(', ')}`)
  assert.ok(!ids.includes('only-pricey'), `listed: ${ids.join(', ')}`)
})

test('route preview keeps sellers of models that are not chat models', async () => {
  const imager = makePeer('a', ['openai'])
  imager.onChainReputationScore = 90
  imager.providerPricing = { openai: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }, services: { 'picture-model': { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } } }
  imager.providerServiceApiProtocols = { openai: { services: { 'picture-model': ['openai-images'] } } }
  const proxy = makeBuyerProxyWithPeers([imager], [imager], permissiveRouter())
  const preview = await (proxy as any)._routePreview('picture-model', null)
  assert.deepEqual(preview.map((candidate: { peerId: string }) => candidate.peerId), [imager.peerId])
})

test('GET /v1/models?type= filters by model type and rejects unknown types', async () => {
  const proxy = makeBuyerProxyWithPeers(makeNetworkModelPeers())

  const images = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/v1/models?type=images' }))
  assert.equal(images.statusCode, 200)
  assert.deepEqual(JSON.parse(images.body).data.map((model: { id: string }) => model.id), ['flux-1-schnell'])

  const text = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/v1/models?type=text' }))
  assert.deepEqual(JSON.parse(text.body).data.map((model: { id: string }) => model.id), ['Claude Opus 5', 'qwen3-coder'])

  const bad = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/v1/models?type=audio' }))
  assert.equal(bad.statusCode, 400)
  assert.equal(JSON.parse(bad.body).error.param, 'type')
})

test('GET /v1/models/:id looks up a single model across the network', async () => {
  const proxy = makeBuyerProxyWithPeers(makeNetworkModelPeers())

  const hit = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/v1/models/QWEN3-coder' }))
  assert.equal(hit.statusCode, 200)
  const hitBody = JSON.parse(hit.body)
  assert.equal(hitBody.id, 'qwen3-coder')
  assert.equal(hitBody.context_length, 128_000)
  assert.equal(hitBody.peers[0]?.capabilities?.toolUse, true)

  const hitWithIgnoredType = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/v1/models/QWEN3-coder?type=audio' }))
  assert.equal(hitWithIgnoredType.statusCode, 200)
  assert.equal(JSON.parse(hitWithIgnoredType.body).id, 'qwen3-coder')

  const aliasHit = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/v1/models/opus-5' }))
  assert.equal(aliasHit.statusCode, 200)
  assert.equal(JSON.parse(aliasHit.body).id, 'Claude Opus 5')

  const miss = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/v1/models/does-not-exist' }))
  assert.equal(miss.statusCode, 404)
  assert.equal(JSON.parse(miss.body).error.code, 'model_not_found')

  const malformed = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/v1/models/gpt%zz' }))
  assert.equal(malformed.statusCode, 404)
  assert.equal(malformed.headers['content-type'], 'application/json')
  assert.equal(JSON.parse(malformed.body).error.code, 'model_not_found')
})

/** Three sellers, a fourth that vouches for the buyer, and pinned requests that fail on demand. */
function makeOutageProxy() {
  const clock = makeTestClock()
  const peers = ['a', 'b', 'c', 'd'].map((seed) => makePeer(seed, ['openai']))
  const [a, b, c, d] = peers as [PeerInfo, PeerInfo, PeerInfo, PeerInfo]
  const proxy = makeBuyerProxyWithPeers(peers, peers, permissiveRouter(), clock.now)
  ;(proxy as any)._cachedPeers = peers
  ;(proxy as any)._rememberSuccessfulPeer(d.peerId)
  const send = async (peer: PeerInfo, status: number | null) => {
    ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, req: SerializedHttpRequest) => {
      if (status === null) throw new Error('Connection to peer failed')
      return {
        requestId: req.requestId,
        statusCode: status,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode('{}'),
      }
    }
    await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-antseed-pin-peer': peer.peerId } }))
  }
  const answer503 = (peer: PeerInfo) => send(peer, 503)
  const answer200 = (peer: PeerInfo) => send(peer, 200)
  const drop = (peer: PeerInfo) => send(peer, null)
  /** Each seller's connection fails, five seconds apart. */
  const outage = async (...order: PeerInfo[]) => {
    for (const peer of order) {
      await drop(peer)
      clock.advance(5_000)
    }
  }
  const earnCooldown = async (peer: PeerInfo) => {
    for (let i = 0; i < 3; i += 1) {
      await answer503(peer)
      clock.advance(5_000)
    }
    const health = healthOf(proxy, peer)
    assert.equal(health?.failureStreak, 3)
    assert.ok(health.cooldownUntil > clock.now())
    return health
  }
  return { clock, proxy, a, b, c, d, answer503, answer200, drop, outage, earnCooldown }
}

test('a buyer-side outage rolls back the cooldowns it caused', async () => {
  const { proxy, a, b, c, outage } = makeOutageProxy()

  // Every peer failing at once is the signature of a dropped network, not of
  // three sellers dying simultaneously.
  for (const peer of [a, b, c]) await outage(peer, peer, peer)

  for (const peer of [a, b, c]) {
    const health = healthOf(proxy, peer)
    assert.equal(health?.cooldownUntil, 0, `${peer.peerId.slice(0, 4)} should not be cooling down`)
    assert.equal(health?.failureStreak, 0, `${peer.peerId.slice(0, 4)} streak should be rolled back`)
  }
})

test('a buyer-side outage keeps the cooldown a seller earned with its own errors', async () => {
  for (const sellerFailsLast of [false, true]) {
    const { proxy, a, b, c, outage, earnCooldown } = makeOutageProxy()
    const earned = await earnCooldown(a)
    await outage(...(sellerFailsLast ? [b, c, a] : [a, b, c]))
    assert.deepEqual(healthOf(proxy, a), earned)
    for (const peer of [b, c]) {
      assert.equal(healthOf(proxy, peer)?.failureStreak, 0)
      assert.equal(healthOf(proxy, peer)?.cooldownUntil, 0)
    }
  }
})

test('a cooldown a seller earned survives a restart followed by a buyer-side outage', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-peer-health-'))
  try {
    const before = makeOutageProxy()
    ;(before.proxy as any)._stateFile = join(directory, 'buyer.state.json')
    const earned = await before.earnCooldown(before.a)
    ;(before.proxy as any)._queuePeerStateWrite()
    await (before.proxy as any)._flushPeerState()

    const after = makeOutageProxy()
    ;(after.proxy as any)._stateFile = join(directory, 'buyer.state.json')
    after.clock.advance(15_000)
    await (after.proxy as any)._hydratePeersFromStateFile()
    assert.deepEqual(healthOf(after.proxy, after.a), earned)
    await after.outage(after.a, after.b, after.c)
    assert.deepEqual(healthOf(after.proxy, after.a), earned)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a buyer-side outage forgives only the dropped connections between a seller\'s errors', async () => {
  const { clock, proxy, a, b, c, answer503, drop, outage } = makeOutageProxy()
  await answer503(a)
  clock.advance(5_000)
  await answer503(a)
  clock.advance(5_000)
  await drop(a)
  assert.equal(healthOf(proxy, a)?.failureStreak, 3)
  // Within a second of the dropped connection, yet a failure of its own.
  clock.advance(500)
  await answer503(a)
  const at = clock.now()
  clock.advance(5_000)
  await outage(b, c)
  assert.equal(healthOf(proxy, a)?.failureStreak, 3)
  assert.equal(healthOf(proxy, a)?.cooldownUntil, at + 30_000)

  // The outage is still being suppressed, so this error earns nothing.
  await answer503(a)
  await outage(a, b, c)
  assert.equal(healthOf(proxy, a)?.failureStreak, 3)
  assert.equal(healthOf(proxy, a)?.cooldownUntil, at + 30_000)
})

test('a forgiven failure does not keep a seller\'s old streak alive', async () => {
  const { clock, proxy, a, b, c, d, answer503, answer200, outage } = makeOutageProxy()
  await answer503(a)
  clock.advance(5_000)
  await answer503(a)
  clock.advance(285_000)
  await outage(a, b, c)
  assert.equal(healthOf(proxy, a)?.failureStreak, 2)
  clock.advance(65_000)
  await answer200(d)
  await answer503(a)
  assert.equal(healthOf(proxy, a)?.failureStreak, 1)
  assert.equal(healthOf(proxy, a)?.cooldownUntil, 0)
})

test('a cooldown that was cleared does not come back after a buyer-side outage', async () => {
  const clears: Array<[string, (o: ReturnType<typeof makeOutageProxy>) => Promise<unknown>]> = [
    ['the seller answers', (o) => o.answer200(o.a)],
    ['the user clears it', (o) => invokeProxy(o.proxy, makeProxyRequest({
      method: 'POST',
      path: '/_antseed/peer-health/clear',
      body: { peerId: o.a.peerId },
    }))],
    ['the machine slept', async (o) => {
      ;(o.proxy as any)._rollbackPeerHealth([o.a.peerId], 'machine resumed from sleep')
    }],
    ['its entry was pruned', async (o) => {
      ;(o.proxy as any)._peerHealth.delete(o.a.peerId)
      ;(o.proxy as any)._queuePeerStateWrite()
    }],
  ]
  for (const [name, clear] of clears) {
    const o = makeOutageProxy()
    await o.earnCooldown(o.a)
    await clear(o)
    await o.outage(o.a, o.b, o.c)
    assert.equal(healthOf(o.proxy, o.a)?.failureStreak, 0, name)
    assert.equal(healthOf(o.proxy, o.a)?.cooldownUntil, 0, name)
  }
})

test('GET /_antseed/peer-health reports cooldowns and buyer health', async () => {
  const clock = makeTestClock()
  const peer = makePeer('a', ['openai'])
  const other = makePeer('b', ['openai'])
  const proxy = makeBuyerProxyWithPeers([peer, other], [peer, other], permissiveRouter(), clock.now)
  ;(proxy as any)._cachedPeers = [peer, other]
  ;(proxy as any)._rememberSuccessfulPeer(other.peerId)
  ;(proxy as any)._node.sendRequest = async () => {
    throw new Error('Request abc123 timed out')
  }
  await failRepeatedly(proxy, peer, clock)

  const res = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/_antseed/peer-health' }))
  assert.equal(res.statusCode, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.ok, true)
  assert.equal(body.buyerHealthy, true)
  const entry = body.peers.find((p: { peerId: string }) => p.peerId === peer.peerId)
  assert.equal(entry.coolingDown, true)
  assert.ok(entry.cooldownMsRemaining > 0)
  assert.equal(entry.lastReason, 'request-failed')
})

test('POST /_antseed/peer-health/clear gives a peer another chance', async () => {
  const clock = makeTestClock()
  const peer = makePeer('a', ['openai'])
  const other = makePeer('b', ['openai'])
  const proxy = makeBuyerProxyWithPeers([peer, other], [peer, other], permissiveRouter(), clock.now)
  ;(proxy as any)._cachedPeers = [peer, other]
  ;(proxy as any)._rememberSuccessfulPeer(other.peerId)
  ;(proxy as any)._node.sendRequest = async () => {
    throw new Error('Request abc123 timed out')
  }
  await failRepeatedly(proxy, peer, clock)
  assert.ok(healthOf(proxy, peer)?.cooldownUntil > clock.now())

  const res = await invokeProxy(proxy, makeProxyRequest({
    method: 'POST',
    path: '/_antseed/peer-health/clear',
    body: { peerId: peer.peerId },
  }))
  assert.equal(res.statusCode, 200)
  assert.equal(healthOf(proxy, peer)?.cooldownUntil, 0)
})

test('POST /_antseed/peer-health/clear rejects a malformed peer id', async () => {
  const peer = makePeer('a', ['openai'])
  const proxy = makeBuyerProxyWithPeers([peer], [peer], { allowsPeerForPolicy: () => true })

  const res = await invokeProxy(proxy, makeProxyRequest({
    method: 'POST',
    path: '/_antseed/peer-health/clear',
    body: { peerId: 'nope' },
  }))
  assert.equal(res.statusCode, 400)
})

// A reasoning item as the adapter makes it from a chat answer of `model-a`.
const REASONING_ITEM = {
  type: 'reasoning',
  id: 'rs_chatcmpl-1_0',
  summary: [],
  content: [{ type: 'reasoning_text', text: 'Check the disk first.' }],
  encrypted_content: 'antseed.reasoning.v1:model-a',
}
const REASONING_TURN = [
  { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'How full is the disk?' }] },
  REASONING_ITEM,
  { type: 'function_call', call_id: 'call_1', name: 'run', arguments: '{}' },
  { type: 'function_call_output', call_id: 'call_1', output: '40%' },
]

/** The raw body a pinned peer receives for a non-streamed `POST` to `path` (default `/v1/responses`) with `rawBody`. */
async function bytesSentToPeer(peer: PeerInfo, rawBody: string, path = '/v1/responses'): Promise<string> {
  let captured: string | null = null
  const proxy = makeBuyerProxyWithPeers([peer], [peer])
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: { requestId: string; body: Uint8Array }) => {
    captured = new TextDecoder().decode(request.body)
    return { requestId: request.requestId, statusCode: 500, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"error":{"message":"stop"}}') }
  }
  ;(proxy as any)._node.sendRequestStream = async () => { throw new Error('not streamed') }
  await invokeProxy(proxy, makeProxyRequest({ path, headers: { 'x-antseed-pin-peer': peer.peerId }, rawBody }))
  assert.ok(captured !== null, 'the peer got the request')
  return captured
}

/** The body a pinned peer receives for a non-streamed Responses request for `model`. */
async function bodySentToPeer(peer: PeerInfo, model: string, input: unknown[]): Promise<Record<string, unknown>> {
  const raw = await bytesSentToPeer(peer, JSON.stringify({ model, input, tools: [{ type: 'function', name: 'run', parameters: { type: 'object' } }] }))
  return JSON.parse(raw) as Record<string, unknown>
}

test('a Responses request to a chat seller returns reasoning only to the model that wrote it', async () => {
  const peer = makePeer('a', ['openai'])
  peer.providerServiceApiProtocols = { openai: { services: { 'model-a': ['openai-chat-completions'], 'model-b': ['openai-chat-completions'] } } }
  const reasoningOf = (body: Record<string, unknown>) =>
    (body.messages as Array<Record<string, unknown>>).map((m) => m.reasoning_content).filter((r) => r !== undefined)

  assert.deepEqual(reasoningOf(await bodySentToPeer(peer, 'model-a', REASONING_TURN)), ['Check the disk first.'])
  assert.deepEqual(reasoningOf(await bodySentToPeer(peer, 'model-b', REASONING_TURN)), [])
})

test('a translated request asks for structured output only when the routed service announces it', async () => {
  const schema = { type: 'object', properties: {}, required: [], additionalProperties: false }
  const answer = { name: 'answer', schema, strict: true }
  const run = { name: 'run', parameters: schema, strict: true }
  const responsesRequest = JSON.stringify({ model: 'model-a', input: 'Answer in JSON.', text: { format: { type: 'json_schema', ...answer } }, tools: [{ type: 'function', ...run }] })
  const chatRequest = JSON.stringify({
    model: 'model-a', messages: [{ role: 'user', content: 'Answer in JSON.' }],
    response_format: { type: 'json_schema', json_schema: answer }, tools: [{ type: 'function', function: run }],
  })
  const failing: Partial<PeerInfo> = { providerServiceHealth: { openai: { services: { 'model-a': { status: 'failing', checkedAt: Date.now(), reason: 'upstream_error' } } } } }

  // The last one: another service of the same seller says nothing about this one.
  const unannounced: Array<Record<string, { structuredOutput?: boolean }>> = [{ 'model-a': { structuredOutput: false } }, { 'model-a': {} }, {}, { 'model-b': { structuredOutput: true } }]

  for (const [protocol, path, request] of [
    ['openai-chat-completions', '/v1/responses', responsesRequest],
    ['openai-responses', '/v1/chat/completions', chatRequest],
    ['anthropic-messages', '/v1/responses', responsesRequest],
  ] as const) {
    /** Whether the seller gets the output format and the strict tool. */
    const asks = async (services: Record<string, { structuredOutput?: boolean }>, health: Partial<PeerInfo> = {}) => {
      const body = JSON.parse(await bytesSentToPeer({
        ...makePeer('a', ['openai']), ...health,
        providerServiceApiProtocols: { openai: { services: { 'model-a': [protocol], 'model-b': [protocol] } } },
        providerServiceCapabilities: { openai: { services } },
      }, request, path))
      assert.equal(body.tools.length, 1)
      return [Boolean(body.response_format ?? body.text?.format ?? body.output_config?.format), (body.tools[0].function ?? body.tools[0]).strict === true]
    }

    assert.deepEqual(await asks({ 'model-a': { structuredOutput: true } }), [true, true], protocol)
    // A pinned service that is failing its health check still announces it.
    assert.deepEqual(await asks({ 'model-a': { structuredOutput: true } }, failing), [true, true], protocol)
    for (const services of unannounced) {
      assert.deepEqual(await asks(services), [false, false], `${protocol} ${JSON.stringify(services)}`)
    }
  }
})

test('a chat model\'s reasoning reaches a Responses client only when it asks for reasoning state', async () => {
  const peer = makePeer('a', ['openai'])
  peer.providerServiceApiProtocols = { openai: { services: { 'model-a': ['openai-chat-completions'] } } }
  const outputTypes = async (include?: string[]) => {
    const proxy = makeBuyerProxyWithPeers([peer], [peer])
    ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: { requestId: string }) => ({
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({
        id: 'chatcmpl-1',
        model: 'model-a',
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Hello.', reasoning_content: 'Think first.' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })),
    })
    ;(proxy as any)._node.sendRequestStream = async () => { throw new Error('not streamed') }
    const res = await invokeProxy(proxy, makeProxyRequest({
      path: '/v1/responses',
      headers: { 'x-antseed-pin-peer': peer.peerId },
      body: { model: 'model-a', input: 'hi', ...(include ? { include } : {}) },
    }))
    assert.equal(res.statusCode, 200)
    return (JSON.parse(res.body) as { output: Array<{ type: string }> }).output.map((item) => item.type)
  }

  assert.deepEqual(await outputTypes(['reasoning.encrypted_content']), ['reasoning', 'message'])
  assert.deepEqual(await outputTypes(), ['message'])
})

test('a chat model\'s reasoning reaches a streaming Responses client only when it asks for reasoning state', async () => {
  const peer = makePeer('a', ['openai'])
  peer.providerServiceApiProtocols = { openai: { services: { 'model-a': ['openai-chat-completions'] } } }
  const streamed = async (include?: string[]) => {
    const proxy = makeBuyerProxyWithPeers([peer], [peer])
    let sentBody: Record<string, unknown> | null = null
    ;(proxy as any)._node.sendRequest = async () => { throw new Error('not buffered') }
    ;(proxy as any)._node.sendRequestStream = async (
      _peer: PeerInfo,
      request: { requestId: string; body: Uint8Array },
      callbacks: { onResponseStart: (...args: unknown[]) => void; onResponseChunk: (chunk: unknown) => void },
    ) => {
      sentBody = JSON.parse(new TextDecoder().decode(request.body)) as Record<string, unknown>
      const frame = (delta: Record<string, unknown>, finish: string | null = null) => Buffer.from(`data: ${JSON.stringify({
        id: 'chatcmpl-1', object: 'chat.completion.chunk', model: 'seller/label', choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`)
      const headers = { 'content-type': 'text/event-stream' }
      callbacks.onResponseStart({ requestId: request.requestId, statusCode: 200, headers, body: new Uint8Array() }, { streaming: true })
      for (const data of [frame({ role: 'assistant', content: '', reasoning: 'Think ' }), frame({ reasoning: 'first.' }), frame({ content: 'Hello.' }), frame({}, 'stop')]) {
        callbacks.onResponseChunk({ requestId: request.requestId, data, done: false })
      }
      callbacks.onResponseChunk({ requestId: request.requestId, data: Buffer.from('data: [DONE]\n\n'), done: true })
      return { requestId: request.requestId, statusCode: 200, headers, body: new Uint8Array() }
    }
    const res = await invokeProxy(proxy, makeProxyRequest({
      path: '/v1/responses',
      headers: { 'x-antseed-pin-peer': peer.peerId },
      body: { model: 'model-a', stream: true, input: 'hi', ...(include ? { include } : {}) },
    }))
    assert.equal(res.statusCode, 200)
    assert.equal((sentBody as Record<string, unknown> | null)?.stream, true)
    return res.body
  }

  const withInclude = await streamed(['reasoning.encrypted_content'])
  assert.match(withInclude, /response\.reasoning_text\.delta/)
  assert.match(withInclude, /antseed\.reasoning\.v1:model-a/)
  const completedLine = withInclude.split('\n').find((line) => line.startsWith('data: {"type":"response.completed"'))
  const completed = JSON.parse(completedLine!.slice('data: '.length)) as { response: { output: Array<{ type: string }>; end_turn: boolean } }
  assert.deepEqual(completed.response.output.map((item) => item.type), ['reasoning', 'message'])
  assert.equal(completed.response.end_turn, true)

  assert.doesNotMatch(await streamed(), /reasoning_text|antseed\.reasoning/)
})

test('a Responses request to a Responses seller loses only the reasoning items the adapter made', async () => {
  const peer = makePeer('a', ['openai-responses'])
  peer.providerServiceApiProtocols = { 'openai-responses': { services: { 'example-model': ['openai-responses'] } } }
  const native = { type: 'reasoning', id: 'rs_abc', summary: [], encrypted_content: 'opaque' }
  const plain = { type: 'reasoning', id: 'rs_plain', summary: [], content: [{ type: 'reasoning_text', text: 'Open-weight thought.' }] }
  const call = { type: 'function_call', id: 'call_abc', call_id: 'call_abc', name: 'run', arguments: '{}' }
  const user = REASONING_TURN[0]

  const body = await bodySentToPeer(peer, 'example-model', [user, REASONING_ITEM, native, plain, call])
  assert.deepEqual((body.input as Array<{ type: string; id?: string }>).map((item) => item.id ?? item.type), [
    'message', 'rs_abc', 'rs_plain', 'call_abc',
  ])

  // With nothing to drop, the seller gets the client's bytes as sent.
  const raw = `{"model": "example-model",  "input": ${JSON.stringify([user, native, plain, call])}, "store": false}`
  assert.equal(await bytesSentToPeer(peer, raw), raw)
})

test('a Messages request to a Messages seller loses only the thinking blocks the adapter made', async () => {
  const peer = makePeer('a', ['anthropic'])
  peer.providerServiceApiProtocols = { anthropic: { services: { 'example-model': ['anthropic-messages'] } } }
  const ours = { type: 'thinking', thinking: 'Translated thoughts.', signature: 'antseed.reasoning.v1:example-model#chatcmpl-1' }
  const unsigned = { type: 'thinking', thinking: 'Unsigned thoughts.' }
  const signed = { type: 'thinking', thinking: 'Real thoughts.', signature: 'EqQBCkYIBxgCKkA2b3Vy' }
  const messages = (thinking: unknown[]) => [
    { role: 'user', content: 'How full is the disk?' },
    { role: 'assistant', content: [...thinking, { type: 'text', text: '40%.' }] },
    { role: 'user', content: 'And now?' },
  ]

  const sent = JSON.parse(await bytesSentToPeer(peer, JSON.stringify({
    model: 'example-model', max_tokens: 1024, messages: messages([ours, unsigned, signed]),
  }), '/v1/messages')) as { messages: Array<{ content: unknown }> }
  assert.deepEqual(sent.messages[1]!.content, [unsigned, signed, { type: 'text', text: '40%.' }])

  // With nothing to drop, the seller gets the client's bytes as sent.
  const raw = `{"model": "example-model",  "max_tokens": 1024, "messages": ${JSON.stringify(messages([unsigned, signed]))}}`
  assert.equal(await bytesSentToPeer(peer, raw, '/v1/messages'), raw)

  // The tag in a text block is not one of ours to drop: the bytes still pass as sent.
  const quoted = { type: 'text', text: `The signature was ${ours.signature}.` }
  const rawWithTag = `{"model": "example-model",  "max_tokens": 1024, "messages": ${JSON.stringify(messages([unsigned, quoted]))}}`
  assert.equal(await bytesSentToPeer(peer, rawWithTag, '/v1/messages'), rawWithTag)
})

test('non-stream transformed responses requests force upstream stream without streaming to client', async () => {
  const peer = makePeer('a', ['openai-responses'])
  peer.providerServiceApiProtocols = {
    'openai-responses': {
      services: {
        'gpt-5.6-sol': ['openai-responses'],
      },
    },
  }
  let sendRequestCalls = 0
  let sendRequestStreamCalls = 0
  let capturedRequestBody: Record<string, unknown> | null = null
  let capturedRequestHeaders: Record<string, string> | null = null
  let capturedRequestId: string | null = null
  const callerRequestId = '123e4567-e89b-42d3-a456-426614174000'
  const proxy = makeBuyerProxyWithPeers([peer], [peer])
  ;(proxy as any)._node.sendRequest = async (
    _peer: PeerInfo,
    request: { requestId: string; body: Uint8Array; headers: Record<string, string> },
  ) => {
    sendRequestCalls += 1
    capturedRequestId = request.requestId
    capturedRequestBody = parseJsonBody(request.body)
    capturedRequestHeaders = request.headers
    return {
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({
        id: 'resp_1',
        object: 'response',
        model: 'gpt-5.6-sol',
        output: [{
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'hi' }],
        }],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      })),
    }
  }
  ;(proxy as any)._node.sendRequestStream = async () => {
    sendRequestStreamCalls += 1
    throw new Error('sendRequestStream should not be used')
  }

  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/messages',
    headers: {
      'x-antseed-pin-peer': peer.peerId,
      'x-antseed-request-id': callerRequestId,
    },
    body: {
      model: 'gpt-5.6-sol',
      max_tokens: 128,
      messages: [{ role: 'user', content: 'hello' }],
    },
  }))

  assert.equal(res.statusCode, 200)
  assert.equal(sendRequestCalls, 1)
  assert.equal(sendRequestStreamCalls, 0)
  assert.equal(capturedRequestBody?.['stream'], true)
  assert.equal(capturedRequestHeaders?.['x-antseed-client-stream-requested'], 'false')
  assert.equal(capturedRequestHeaders?.['x-antseed-request-id'], undefined)
  assert.equal(capturedRequestId, callerRequestId)
  assert.equal(res.headers['x-antseed-request-id'], callerRequestId)
  const body = JSON.parse(res.body) as { content?: Array<{ type: string; text: string }> }
  assert.equal(body.content?.[0]?.text, 'hi')
})

test('a Chat Completions developer message reaches a Messages-only seller as the system prompt', async () => {
  const peer = makePeer('a', ['seller'])
  peer.providerServiceApiProtocols = { seller: { services: { 'test-model': ['anthropic-messages'] } } }
  const forwarded = JSON.parse(await bytesSentToPeer(peer, JSON.stringify({
    model: 'test-model',
    messages: [
      { role: 'developer', content: 'Answer in French.' },
      { role: 'user', content: 'hi' },
    ],
  }), '/v1/chat/completions')) as Record<string, unknown>

  assert.equal(forwarded['system'], 'Answer in French.')
  assert.deepEqual(forwarded['messages'], [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }])
})

test('Responses developer and system input items reach a Chat-only seller as one system message', async () => {
  const peer = makePeer('a', ['seller'])
  peer.providerServiceApiProtocols = { seller: { services: { 'test-model': ['openai-chat-completions'] } } }
  const forwarded = JSON.parse(await bytesSentToPeer(peer, JSON.stringify({
    model: 'test-model',
    instructions: 'Base.',
    input: [
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Stay in the sandbox.' }] },
      { role: 'system', content: 'Read only.' },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
    ],
  }))) as Record<string, unknown>

  assert.deepEqual(forwarded['messages'], [
    { role: 'system', content: 'Base.\n\nStay in the sandbox.\n\nRead only.' },
    { role: 'user', content: 'hi' },
  ])
})

test('accept-sse transformed responses requests stream adapted client events without body stream flag', async () => {
  const peer = makePeer('a', ['openai-responses'])
  peer.providerServiceApiProtocols = {
    'openai-responses': {
      services: {
        'gpt-5.6-sol': ['openai-responses'],
      },
    },
  }
  let sendRequestCalls = 0
  let sendRequestStreamCalls = 0
  let capturedRequestBody: Record<string, unknown> | null = null
  let capturedRequestHeaders: Record<string, string> | null = null
  const proxy = makeBuyerProxyWithPeers([peer], [peer])
  ;(proxy as any)._node.sendRequest = async () => {
    sendRequestCalls += 1
    throw new Error('sendRequest should not be used')
  }
  ;(proxy as any)._node.sendRequestStream = async (
    _peer: PeerInfo,
    request: { requestId: string; body: Uint8Array; headers: Record<string, string> },
    callbacks: {
      onResponseStart: (response: { requestId: string; statusCode: number; headers: Record<string, string>; body: Uint8Array }, metadata: { streaming: boolean }) => void
      onResponseChunk: (chunk: { requestId: string; data: Uint8Array; done: boolean }) => void
    },
  ) => {
    sendRequestStreamCalls += 1
    capturedRequestBody = parseJsonBody(request.body)
    capturedRequestHeaders = request.headers
    callbacks.onResponseStart({
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: new Uint8Array(),
    }, { streaming: true })
    callbacks.onResponseChunk({
      requestId: request.requestId,
      data: Buffer.from(
        'event: response.created\n'
        + 'data: {"type":"response.created","response":{"id":"resp_1","object":"response","model":"gpt-5.6-sol","status":"in_progress","output":[],"output_text":"","usage":{"input_tokens":0,"output_tokens":0,"total_tokens":0}}}\n\n'
        + 'event: response.output_text.delta\n'
        + 'data: {"type":"response.output_text.delta","output_index":0,"item_id":"msg_1","content_index":0,"delta":"hi","logprobs":[]}\n\n'
        + 'event: response.completed\n'
        + 'data: {"type":"response.completed","response":{"id":"resp_1","object":"response","model":"gpt-5.6-sol","status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"hi"}]}],"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}\n\n',
      ),
      done: false,
    })
    return {
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: Buffer.from(''),
    }
  }

  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/messages',
    headers: {
      'accept': 'text/event-stream',
      'x-antseed-pin-peer': peer.peerId,
    },
    body: {
      model: 'gpt-5.6-sol',
      max_tokens: 128,
      messages: [{ role: 'user', content: 'hello' }],
    },
  }))

  assert.equal(res.statusCode, 200)
  assert.equal(sendRequestCalls, 0)
  assert.equal(sendRequestStreamCalls, 1)
  assert.equal(capturedRequestBody?.['stream'], true)
  assert.equal(capturedRequestHeaders?.['x-antseed-client-stream-requested'], 'true')
  assert.match(res.body, /event: message_start/)
  assert.match(res.body, /event: content_block_delta/)
  assert.match(res.body, /"text":"hi"/)
  assert.doesNotMatch(res.body, /event: response\.completed/)
})

/** A Messages stream request through the buyer proxy to a Chat Completions seller that writes its own reasoning. */
async function messagesStreamThroughChatSeller(thinking: Record<string, unknown> | undefined) {
  const peer = makePeer('a', ['openai'])
  peer.providerServiceApiProtocols = {
    openai: { services: { 'example-model': ['openai-chat-completions'] } },
  }
  let capturedRequestBody: Record<string, unknown> | null = null
  const proxy = makeBuyerProxyWithPeers([peer], [peer])
  ;(proxy as any)._node.sendRequestStream = async (
    _peer: PeerInfo,
    request: { requestId: string; body: Uint8Array },
    callbacks: {
      onResponseStart: (response: { requestId: string; statusCode: number; headers: Record<string, string>; body: Uint8Array }, metadata: { streaming: boolean }) => void
      onResponseChunk: (chunk: { requestId: string; data: Uint8Array; done: boolean }) => void
    },
  ) => {
    capturedRequestBody = parseJsonBody(request.body)
    callbacks.onResponseStart({
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: new Uint8Array(),
    }, { streaming: true })
    const frame = (delta: Record<string, unknown>, finish: string | null = null) =>
      `data: ${JSON.stringify({ id: 'chatcmpl-1', model: 'example-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
    callbacks.onResponseChunk({
      requestId: request.requestId,
      data: Buffer.from(
        frame({ reasoning_content: 'Own thoughts.' }) + frame({ content: 'hi' }) + frame({}, 'stop') + 'data: [DONE]\n\n',
      ),
      done: false,
    })
    return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: Buffer.from('') }
  }
  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/messages',
    headers: { 'accept': 'text/event-stream', 'x-antseed-pin-peer': peer.peerId },
    body: {
      model: 'example-model',
      max_tokens: 4096,
      messages: [{ role: 'user', content: 'hello' }],
      ...(thinking ? { thinking } : {}),
    },
  }))
  return { res, capturedRequestBody: capturedRequestBody as Record<string, unknown> | null }
}

test('a Messages client that asked for thinking gets the thoughts of a Chat Completions seller as a thinking block', async () => {
  const { res, capturedRequestBody } = await messagesStreamThroughChatSeller({ type: 'enabled', budget_tokens: 2000 })
  assert.equal(res.statusCode, 200)
  assert.equal(capturedRequestBody?.['reasoning_effort'], undefined)
  assert.match(res.body, /"content_block":\{"type":"thinking"/)
  assert.match(res.body, /"thinking_delta","thinking":"Own thoughts\."/)
  assert.match(res.body, /"index":1,"content_block":\{"type":"text"/)
})

test('a Messages client that did not ask for thinking gets no thinking block, whatever the seller writes', async () => {
  for (const thinking of [undefined, { type: 'disabled' }]) {
    const { res, capturedRequestBody } = await messagesStreamThroughChatSeller(thinking)
    assert.equal(res.statusCode, 200)
    assert.equal(capturedRequestBody?.['reasoning_effort'], undefined)
    assert.doesNotMatch(res.body, /thinking/)
    assert.match(res.body, /"index":0,"content_block":\{"type":"text"/)
    assert.match(res.body, /"text":"hi"/)
  }
})

test('a translated stream whose seller connection drops mid-answer tells the client it failed', async () => {
  const peer = makePeer('a', ['openai-responses'])
  peer.providerServiceApiProtocols = { 'openai-responses': { services: { 'gpt-5.6-sol': ['openai-responses'] } } }
  const proxy = makeBuyerProxyWithPeers([peer], [peer])
  ;(proxy as any)._node.sendRequestStream = async (
    _peer: PeerInfo,
    request: SerializedHttpRequest,
    callbacks: {
      onResponseStart: (response: SerializedHttpResponse, metadata: { streaming: boolean }) => void
      onResponseChunk: (chunk: { requestId: string; data: Uint8Array; done: boolean }) => void
    },
  ) => {
    callbacks.onResponseStart({ requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array() }, { streaming: true })
    callbacks.onResponseChunk({
      requestId: request.requestId,
      data: Buffer.from(
        'event: response.created\n'
        + 'data: {"type":"response.created","response":{"id":"resp_1","object":"response","model":"gpt-5.6-sol","status":"in_progress","output":[]}}\n\n'
        + 'event: response.output_text.delta\n'
        + 'data: {"type":"response.output_text.delta","output_index":0,"item_id":"msg_1","content_index":0,"delta":"The answer is"}\n\n',
      ),
      done: false,
    })
    // What the node does when the connection closes or the stream stalls: it rejects, and no final chunk comes.
    throw new Error('Connection to seller closed during request')
  }

  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/messages',
    headers: { 'accept': 'text/event-stream', 'x-antseed-pin-peer': peer.peerId },
    body: { model: 'gpt-5.6-sol', max_tokens: 128, stream: true, messages: [{ role: 'user', content: 'hello' }] },
  }))

  assert.equal(res.statusCode, 200)
  assert.match(res.body, /"text":"The answer is"/)
  assert.doesNotMatch(res.body, /event: message_stop/)
  const lastEvent = res.body.trimEnd().split('\n\n').at(-1)
  assert.equal(lastEvent, 'event: error\ndata: {"type":"error","error":{"type":"api_error","message":"The upstream ended the stream before the response finished"}}')
})

test('transformed pre-stream seller errors preserve peer guidance', async () => {
  const peer = makePeer('a', ['openai-responses'])
  peer.providerServiceApiProtocols = {
    'openai-responses': {
      services: {
        'gpt-5.6-sol': ['openai-responses'],
      },
    },
  }
  const proxy = makeBuyerProxyWithPeers([peer], [peer])
  ;(proxy as any)._node.sendRequestStream = async (
    _peer: PeerInfo,
    request: { requestId: string },
  ) => ({
    requestId: request.requestId,
    statusCode: 503,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({
      error: {
        type: 'server_error',
        message: 'The seller upstream is unavailable.',
      },
    })),
  })

  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/messages',
    headers: {
      accept: 'text/event-stream',
      'x-antseed-pin-peer': peer.peerId,
    },
    body: {
      model: 'gpt-5.6-sol',
      max_tokens: 128,
      messages: [{ role: 'user', content: 'hello' }],
    },
  }))

  assert.equal(res.statusCode, 503)
  assert.equal(res.headers[ANTSEED_FAULT_ATTRIBUTION_HEADER], 'peer')
  // JSON, as the Messages API answers an error even to a streamed request.
  assert.equal(res.headers['content-type'], 'application/json')
  const parsed = JSON.parse(res.body) as { type: string; error: { type: string; message: string } }
  assert.equal(parsed.type, 'error')
  assert.match(parsed.error.message, /Oops, pinned peer could not complete the request/)
  assert.match(parsed.error.message, /Original Response:.*The seller upstream is unavailable\./)
})

test('a free-tier refusal from a seller on another protocol reaches the client as JSON with its limit', async () => {
  const peer = makePeer('a', ['openai-responses'])
  peer.providerServiceApiProtocols = {
    'openai-responses': {
      services: {
        'gpt-5.6-sol': ['openai-responses'],
      },
    },
  }
  const proxy = makeBuyerProxyWithPeers([peer], [peer])
  ;(proxy as any)._node.sendRequestStream = async (
    _peer: PeerInfo,
    request: { requestId: string },
  ) => ({
    requestId: request.requestId,
    statusCode: 429,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({
      error: { type: 'rate_limit_error', code: 'free_tier_exhausted', message: 'Seller prose.' },
      limitedBy: 'address',
      limit: 1000,
      windowMs: 86_400_000,
      retryAfterSeconds: 60,
      stakeTiers: [{ minPower: 520_000, multiplier: 5 }],
      stakePower: 0,
    })),
  })

  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/messages',
    headers: {
      accept: 'text/event-stream',
      'x-antseed-pin-peer': peer.peerId,
    },
    body: {
      model: 'gpt-5.6-sol',
      max_tokens: 128,
      stream: true,
      messages: [{ role: 'user', content: 'hello' }],
    },
  }))

  assert.equal(res.statusCode, 429)
  assert.match(res.headers['content-type'] ?? '', /application\/json/)
  const body = JSON.parse(res.body) as { type: string; error: { code: string }; free_tier: { peerId: string; limit: number } }
  assert.equal(body.type, 'error')
  assert.equal(body.error.code, 'free_tier_exhausted')
  assert.equal(body.free_tier.peerId, peer.peerId)
  assert.equal(body.free_tier.limit, 1000)
})

test('model peer prefix pins the request peer and strips the routed model', async () => {
  const pinnedPeer = makePeer('a', ['openai'])
  let capturedRequestBody: Record<string, unknown> | null = null
  let capturedPeerId: string | null = null
  const router = {
    allowsPeerForPolicy: (req: { body: Uint8Array }, peer: PeerInfo) => {
      capturedRequestBody = parseJsonBody(req.body)
      capturedPeerId = peer.peerId
      return false
    },
  }
  const proxy = makeBuyerProxyWithPeers([pinnedPeer], [pinnedPeer], router)
  const req = makeProxyRequest({
    body: { model: `${pinnedPeer.peerId}@gpt-4o`, messages: [] },
  })

  const res = await invokeProxy(proxy, req)

  assert.equal(res.statusCode, 502)
  assert.equal(capturedPeerId, pinnedPeer.peerId)
  assert.equal(capturedRequestBody?.['model'], 'gpt-4o')
  assert.equal(capturedRequestBody?.['service'], 'gpt-4o')
})

test('x-antseed-pin-peer header takes precedence over model peer prefix', async () => {
  const modelPinnedPeer = makePeer('a', ['openai'])
  const headerPinnedPeer = makePeer('b', ['openai'])
  let capturedRequestBody: Record<string, unknown> | null = null
  let capturedPeerId: string | null = null
  const router = {
    allowsPeerForPolicy: (req: { body: Uint8Array }, peer: PeerInfo) => {
      capturedRequestBody = parseJsonBody(req.body)
      capturedPeerId = peer.peerId
      return false
    },
  }
  const proxy = makeBuyerProxyWithPeers([modelPinnedPeer, headerPinnedPeer], [modelPinnedPeer, headerPinnedPeer], router)
  const req = makeProxyRequest({
    headers: {
      'x-antseed-pin-peer': headerPinnedPeer.peerId,
    },
    body: { model: `${modelPinnedPeer.peerId}@gpt-4o`, messages: [] },
  })

  const res = await invokeProxy(proxy, req)

  assert.equal(res.statusCode, 502)
  assert.equal(capturedPeerId, headerPinnedPeer.peerId)
  assert.equal(capturedRequestBody?.['model'], 'gpt-4o')
  assert.equal(capturedRequestBody?.['service'], 'gpt-4o')
})

// parsePersistedPeers — hydrates _cachedPeers from buyer.state.json at startup
// so the first request after launch can route from the warm cache without
// blocking on DHT discovery.

const validPeerId = 'a'.repeat(40)
const MAX_AGE_MS = 2 * 60 * 60_000
const NOW = 1_700_000_000_000

test('parsePersistedPeers carries live DIFF services through buyer state', () => {
  const [peer] = parsePersistedPeers({
    discoveredPeers: [{
      peerId: validPeerId,
      providers: ['openai'],
      lastSeen: NOW,
      onChainDiffServices: [' GPT-6.1-Sol ', 42, '', 'gpt-6.1-sol'],
      onChainVerificationFetchedAt: NOW - 1_000,
    }],
  }, NOW)
  assert.deepEqual(peer?.onChainDiffServices, ['gpt-6.1-sol'])
  assert.equal(peer?.onChainVerificationFetchedAt, NOW - 1_000)
})

test('parsePersistedPeers keeps a fresh verification penalty on the restored trust score, and drops a stale one', () => {
  const entry = {
    peerId: validPeerId,
    providers: ['openai'],
    lastSeen: NOW,
    onChainChannelCount: 100,
    onChainTotalVolumeUsdcMicros: 100_000_000,
    onChainWashFlagged: false,
    onChainSameServices: ['Claude-Opus-5.5'],
    onChainVerificationStatus: { sameCount: 2, diffCount: 4, pointsMultiplierBps: 4_000 },
    onChainVerificationFetchedAt: NOW - 60_000,
  }
  const [fresh] = parsePersistedPeers({ discoveredPeers: [entry] }, NOW)
  const [raw] = parsePersistedPeers({ discoveredPeers: [{ ...entry, onChainVerificationStatus: undefined }] }, NOW)
  assert.deepEqual(fresh?.onChainSameServices, ['claude-opus-5.5'])
  assert.deepEqual(fresh?.onChainVerificationStatus, { sameCount: 2, diffCount: 4, pointsMultiplierBps: 4_000 })
  assert.ok(Math.abs(fresh!.onChainReputationScore! - raw!.onChainReputationScore! * 0.4) < 1e-9)
  const [stale] = parsePersistedPeers({ discoveredPeers: [{ ...entry, onChainVerificationFetchedAt: NOW - 16 * 60_000 }] }, NOW)
  assert.equal(stale?.onChainReputationScore, raw?.onChainReputationScore)
  const [junk] = parsePersistedPeers({ discoveredPeers: [{ ...entry, onChainVerificationStatus: { sameCount: -1, diffCount: 'x' } }] }, NOW)
  assert.equal(junk?.onChainVerificationStatus, undefined)
})

test('parsePersistedPeers returns [] for null/undefined/junk input', () => {
  assert.deepEqual(parsePersistedPeers(null, NOW), [])
  assert.deepEqual(parsePersistedPeers(undefined, NOW), [])
  assert.deepEqual(parsePersistedPeers(42, NOW), [])
  assert.deepEqual(parsePersistedPeers('nope', NOW), [])
})

test('parsePersistedPeers returns [] when discoveredPeers is missing or not an array', () => {
  assert.deepEqual(parsePersistedPeers({}, NOW), [])
  assert.deepEqual(parsePersistedPeers({ discoveredPeers: 'oops' }, NOW), [])
  assert.deepEqual(parsePersistedPeers({ discoveredPeers: null }, NOW), [])
})

test('parsePersistedPeers drops entries with invalid peerIds and normalizes case', () => {
  const result = parsePersistedPeers(
    {
      discoveredPeers: [
        { peerId: 'too-short', providers: [], lastSeen: NOW },
        { peerId: 123, providers: [], lastSeen: NOW },
        { peerId: validPeerId.toUpperCase(), providers: ['openai'], lastSeen: NOW },
      ],
    },
    NOW,
  )
  assert.equal(result.length, 1)
  assert.equal(result[0]?.peerId, validPeerId)
})

test('parsePersistedPeers drops entries with non-array providers', () => {
  const result = parsePersistedPeers(
    {
      discoveredPeers: [
        { peerId: validPeerId, providers: 'openai', lastSeen: NOW },
      ],
    },
    NOW,
  )
  assert.equal(result.length, 0)
})

test('parsePersistedPeers removes decorative icons from legacy display names', () => {
  const result = parsePersistedPeers(
    {
      discoveredPeers: [
        {
          peerId: validPeerId,
          displayName: '▲ Example Seller ✅ 🌐',
          providers: ['openai'],
          lastSeen: NOW,
        },
      ],
    },
    NOW,
  )
  assert.equal(result[0]?.displayName, 'Example Seller')
})

test('parsePersistedPeers drops entries with stale or missing freshness anchors', () => {
  const result = parsePersistedPeers(
    {
      discoveredPeers: [
        { peerId: validPeerId, providers: ['openai'], lastSeen: NOW - MAX_AGE_MS },
        { peerId: 'b'.repeat(40), providers: ['openai'] },
        { peerId: 'c'.repeat(40), providers: ['openai'], lastSeen: 'nope' },
      ],
    },
    NOW,
  )
  assert.equal(result.length, 0)
})

test('parsePersistedPeers keeps peer with stale lastSeen but recent lastReachedAt', () => {
  // A peer whose DHT announcement record aged out but the buyer recently
  // transported a request through is known-alive locally — survive.
  const result = parsePersistedPeers(
    {
      discoveredPeers: [
        {
          peerId: validPeerId,
          providers: ['openai'],
          lastSeen: NOW - MAX_AGE_MS - 60_000,
          lastReachedAt: NOW - 60_000,
        },
      ],
    },
    NOW,
  )
  assert.equal(result.length, 1)
  assert.equal(result[0]?.lastReachedAt, NOW - 60_000)
})

test('parsePersistedPeers keeps peer with missing lastSeen but valid lastReachedAt', () => {
  const result = parsePersistedPeers(
    {
      discoveredPeers: [
        {
          peerId: validPeerId,
          providers: ['openai'],
          // lastSeen omitted entirely — freshness anchor comes solely from lastReachedAt.
          lastReachedAt: NOW - 10_000,
        },
      ],
    },
    NOW,
  )
  assert.equal(result.length, 1)
  assert.equal(result[0]?.lastReachedAt, NOW - 10_000)
})

test('a contact saved without its endpoint, as by older versions, does not hold the seller at the saved one', () => {
  const row = { peerId: validPeerId, providers: ['openai'], publicAddress: '198.51.100.10:14532', lastSeen: NOW - 60_000, lastReachedAt: NOW - 10_000 }
  const load = (fields: object) => parsePersistedPeers({ discoveredPeers: [{ ...row, ...fields }] }, NOW).map((peer: any) => [peer.lastReachedAt, peer.endpointReachedAt])
  assert.deepEqual(load({}), [[NOW - 10_000, undefined]])
  assert.deepEqual(load({ endpointReachedAt: null }), [[NOW - 10_000, undefined]])
  assert.deepEqual(load({ endpointReachedAt: NOW - 20_000 }), [[NOW - 10_000, NOW - 20_000]])
  const now = Date.now()
  const { discovered, seller } = discoveringProxy(parsePersistedPeers({ discoveredPeers: [{ ...row, lastSeen: now - 5_000, lastReachedAt: now - 1_000 }] }))
  discovered(announcedSeller(2_000, {}, { peerId: validPeerId as PeerInfo['peerId'], publicAddress: '198.51.100.20:14532', lastSeen: now - 3_000 }))
  assert.equal(seller().publicAddress, '198.51.100.20:14532')
})

test('parsePersistedPeers drops peer when both lastSeen and lastReachedAt are stale', () => {
  const result = parsePersistedPeers(
    {
      discoveredPeers: [
        {
          peerId: validPeerId,
          providers: ['openai'],
          lastSeen: NOW - MAX_AGE_MS - 1,
          lastReachedAt: NOW - MAX_AGE_MS - 1,
        },
      ],
    },
    NOW,
  )
  assert.equal(result.length, 0)
})

test('parsePersistedPeers preserves provider metadata so routing filters still work', () => {
  const persisted = {
    discoveredPeers: [
      {
        peerId: validPeerId,
        displayName: 'Alice',
        publicAddress: '1.2.3.4:1234',
        providers: ['claude-oauth'],
        capabilities: ['verification.response-auth.v1'],
        services: ['claude-opus-4-6'],
        providerPricing: null,
        providerServiceCategories: null,
        providerServiceApiProtocols: {
          'claude-oauth': {
            services: {
              'claude-opus-4-6': ['anthropic-messages'],
            },
          },
        },
        providerServiceUnitBillingModels: {
          'claude-oauth': {
            services: {
              'claude-opus-4-6': {},
            },
          },
        },
        providerServiceCapabilities: {
          'claude-oauth': {
            services: {
              'claude-opus-4-6': { contextWindow: 200000 },
            },
          },
        },
        defaultInputUsdPerMillion: 3,
        defaultOutputUsdPerMillion: 15,
        maxConcurrency: 4,
        lastSeen: NOW - 5_000,
      },
    ],
  }
  const [peer] = parsePersistedPeers(persisted, NOW)
  assert.ok(peer, 'expected a peer')
  assert.equal(peer!.peerId, validPeerId)
  assert.equal(peer!.displayName, 'Alice')
  assert.equal(peer!.publicAddress, '1.2.3.4:1234')
  assert.deepEqual(peer!.providers, ['claude-oauth'])
  assert.deepEqual(peer!.capabilities, ['verification.response-auth.v1'])
  assert.deepEqual(peer!.metadata?.capabilities, ['verification.response-auth.v1'])
  assert.deepEqual(peer!.providerServiceUnitBillingModels, {
    'claude-oauth': { services: { 'claude-opus-4-6': {} } },
  })
  assert.deepEqual(peer!.providerServiceCapabilities, {
    'claude-oauth': { services: { 'claude-opus-4-6': { contextWindow: 200000 } } },
  })
  assert.equal(peer!.defaultInputUsdPerMillion, 3)
  assert.equal(peer!.defaultOutputUsdPerMillion, 15)
  assert.equal(peer!.maxConcurrency, 4)
  assert.equal(peer!.lastSeen, NOW - 5_000)

  // The hydrated peer should still satisfy the routing filter for its service.
  const result = selectCandidatePeersForRouting(
    [peer!],
    'anthropic-messages',
    'claude-opus-4-6',
    null,
  )
  assert.equal(result.candidatePeers.length, 1)
  assert.equal(result.candidatePeers[0]?.peerId, validPeerId)
  assert.equal(result.routePlanByPeerId.get(validPeerId)?.provider, 'claude-oauth')
  // Older persisted entries without discoveryAddress stay cleanly readable.
  assert.equal(peer!.discoveryAddress, undefined)
})

test('buyer peer cache round-trips discoveryAddress so warm-cache routing retains DHT fallback before discovery completes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'buyer-proxy-discovery-fallback-'))
  const stateFile = join(dir, 'buyer.state.json')
  try {
    const cachedPeer: PeerInfo = {
      ...makePeer('a', ['openai']),
      publicAddress: 'split-horizon.seller.example:6882',
      discoveryAddress: '34.134.97.133:6882',
      lastSeen: Date.now(),
      providerPricing: {
        openai: {
          defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
          services: { 'gpt-4o': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } },
        },
      },
      providerServiceApiProtocols: {
        openai: { services: { 'gpt-4o': ['openai-chat-completions'] } },
      },
    }
    const writer = new BuyerProxy({ port: 0, dataDir: dir, node: { router: permissiveRouter() } as any })
    ;(writer as any)._cachedPeers = [cachedPeer]
    const patch = (writer as any)._peersStatePatch() as Record<string, unknown>
    await writeFile(stateFile, JSON.stringify(patch))

    const routedPeers: PeerInfo[] = []
    const handleSend = async (peer: PeerInfo, request: SerializedHttpRequest): Promise<SerializedHttpResponse> => {
      routedPeers.push(peer)
      assert.equal(peer.publicAddress, 'split-horizon.seller.example:6882')
      assert.equal(peer.discoveryAddress, '34.134.97.133:6882')
      return {
        requestId: request.requestId,
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify({ id: 'chatcmpl-fallback', choices: [] })),
      }
    }
    const restarted = new BuyerProxy({
      port: 0,
      dataDir: dir,
      node: {
        router: permissiveRouter(),
        discoverPeers: () => new Promise(() => {}),
        sendRequest: handleSend,
        sendRequestStream: handleSend,
      } as any,
    })
    ;(restarted as any)._startedAtMs = Date.now()
    ;(restarted as any)._initialDiscoveryPending = true
    ;(restarted as any)._getPeers = async () => {
      throw new Error('should route from hydrated cache while initial discovery is running')
    }
    assert.equal((restarted as any)._initialDiscoveryRunning(), true)

    await (restarted as any)._hydratePeersFromStateFile()
    const hydratedPeers = (restarted as any)._cachedPeers as PeerInfo[]
    assert.equal(hydratedPeers.length, 1)
    assert.equal(hydratedPeers[0]!.publicAddress, 'split-horizon.seller.example:6882')
    assert.equal(hydratedPeers[0]!.discoveryAddress, '34.134.97.133:6882')

    const response = await invokeProxy(
      restarted,
      makeProxyRequest({
        path: '/v1/chat/completions',
        body: { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] },
      }),
    )
    assert.equal(response.statusCode, 200)
    assert.equal(routedPeers.length, 1)
    assert.equal(routedPeers[0]!.discoveryAddress, '34.134.97.133:6882')
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('_replacePeers makes fresh observations authoritative for discoveryAddress including when absent', async () => {
  const peerWithFallback: PeerInfo = {
    ...makePeer('a', ['openai']),
    publicAddress: 'split-horizon.seller.example:6882',
    discoveryAddress: '34.134.97.133:6882',
    lastSeen: Date.now() - 5_000,
    lastReachedAt: Date.now() - 1_000,
  }
  const proxy = makeBuyerProxyWithPeers([peerWithFallback], [peerWithFallback])
  ;(proxy as any)._cachedPeers = [peerWithFallback]
  ;(proxy as any)._mergeStateFile = async () => true

  // Fresh observation with a rotated fallback updates discoveryAddress while preserving lastReachedAt.
  const rotatedFallback: PeerInfo = {
    ...makePeer('a', ['openai']),
    publicAddress: 'split-horizon.seller.example:6882',
    discoveryAddress: '34.134.97.200:6882',
    lastSeen: Date.now(),
  }
  ;(proxy as any)._replacePeers([rotatedFallback])
  let cached = ((proxy as any)._cachedPeers as PeerInfo[])[0]!
  assert.equal(cached.discoveryAddress, '34.134.97.200:6882')
  assert.equal(cached.lastReachedAt, peerWithFallback.lastReachedAt)

  // Fresh observation converging to a single endpoint omits discoveryAddress; the retired fallback must be cleared.
  const singleEndpoint: PeerInfo = {
    ...makePeer('a', ['openai']),
    publicAddress: '34.134.97.200:6882',
    lastSeen: Date.now() + 1_000,
  }
  ;(proxy as any)._replacePeers([singleEndpoint])
  cached = ((proxy as any)._cachedPeers as PeerInfo[])[0]!
  assert.equal(cached.publicAddress, '34.134.97.200:6882')
  assert.equal(cached.discoveryAddress, undefined)
  assert.equal('discoveryAddress' in cached, false)
  assert.equal(cached.lastReachedAt, peerWithFallback.lastReachedAt)
  if ((proxy as any)._peerStatePersistTimer) {
    clearTimeout((proxy as any)._peerStatePersistTimer)
    ;(proxy as any)._peerStatePersistTimer = null
  }
})

test('parsePersistedPeers re-derives the trust score from persisted on-chain signals', () => {
  const persisted = {
    discoveredPeers: [
      {
        peerId: validPeerId,
        providers: ['claude-oauth'],
        lastSeen: NOW - 5_000,
        // A stale cached score and breakdown must never win over the signals.
        onChainReputationScore: 3,
        trust: { score: 3, history: null, usage: null, power: null, identity: null, washFlagged: null },
        onChainChannelCount: 20,
        onChainGhostCount: 0,
        onChainTotalVolumeUsdcMicros: 100_000_000,
        onChainLastSettledAtSec: Math.floor((NOW - 60_000) / 1000),
        onChainStakedAtSec: Math.floor((NOW - 40 * 86_400_000) / 1000),
        onChainUsageEpoch: 22,
        onChainUsageShareBps: 1_000,
        onChainUsageLastEpochUsdcMicros: 500_000_000,
        onChainPoolStakeAnts: 1_250.5,
        onChainPoolPowerShareBps: 1_000,
        onChainWashFlagged: false,
        onChainWashShareBps: 0,
      },
    ],
  }

  const [peer] = parsePersistedPeers(persisted, NOW)
  assert.ok(peer)
  assert.equal(peer.onChainUsageEpoch, 22)
  assert.equal(peer.onChainUsageShareBps, 1_000)
  assert.equal(peer.onChainUsageLastEpochUsdcMicros, 500_000_000)
  assert.equal(peer.onChainPoolStakeAnts, 1_250.5)
  assert.equal(peer.onChainPoolPowerShareBps, 1_000)
  assert.equal(peer.onChainWashFlagged, false)
  assert.equal(peer.onChainWashShareBps, 0)
  assert.equal(peer.onChainStakedAtSec, Math.floor((NOW - 40 * 86_400_000) / 1000))
  assert.ok(!('onChainStakeUsdcMicros' in peer))
  assert.ok(!('onChainTrustScore' in peer))
  assert.deepEqual(peer.trust, computeTrustScore(peer, NOW))
  assert.equal(peer.onChainReputationScore, peer.trust?.score)
  // 10% usage and power shares each reach 0.77 of the curve, on weights summing to 100.
  // Twenty settled sessions and 100 USDC of volume are kept for display and add nothing.
  assert.equal(Math.round(peer.onChainReputationScore ?? 0), 77)
  assert.equal(peer.trust?.history?.channelCount, 20)
  assert.equal(peer.trust?.history?.totalVolumeUsdcMicros, 100_000_000)
  assert.equal(peer.trust?.usage?.epoch, 21)
  assert.equal(peer.trust?.usage?.shareBps, 1_000)
  assert.equal(peer.trust?.power?.shareBps, 1_000)
  assert.equal(peer.trust?.washFlagged, false)
})

test('parsePersistedPeers scores a proven wash trader at zero regardless of usage', () => {
  const [peer] = parsePersistedPeers({
    discoveredPeers: [{
      peerId: validPeerId,
      providers: ['openai'],
      lastSeen: NOW - 5_000,
      onChainReputationScore: 95,
      onChainUsageEpoch: 22,
      onChainUsageShareBps: 10_000,
      onChainPoolPowerShareBps: 10_000,
      onChainWashFlagged: true,
      onChainWashShareBps: 9_800,
    }],
  }, NOW)
  assert.ok(peer)
  assert.equal(peer.onChainWashFlagged, true)
  assert.equal(peer.onChainWashShareBps, 9_800)
  assert.equal(peer.onChainReputationScore, 0)
  assert.equal(peer.trust?.washFlagged, true)
  assert.equal(peer.trust?.score, 0)
})

test('parsePersistedPeers keeps the persisted score when nothing scoreable was stored', () => {
  const [peer] = parsePersistedPeers({
    discoveredPeers: [{
      peerId: validPeerId,
      providers: ['openai'],
      lastSeen: NOW - 5_000,
      onChainReputationScore: 42,
      onChainChannelCount: 3,
    }],
  }, NOW)
  assert.ok(peer)
  assert.equal(computeTrustScore(peer, NOW), null)
  assert.equal(peer.onChainReputationScore, 42)
  assert.equal(peer.trust, undefined)
})

test('parsePersistedPeers restores sellerContract into peer.metadata', () => {
  // Regression: dropping sellerContract through the persistence layer caused
  // SellerAddressResolver to fall back to peerIdToAddress, so the buyer signed
  // channelId derived from the peer wallet instead of the facade address.
  // On-chain reserve() then reverted with InvalidSignature() because the
  // contract derives channelId from msg.sender (the facade).
  const facade = '1f228613116e2d08014dfdcc198377c8dedf18c9'
  const [peer] = parsePersistedPeers(
    {
      discoveredPeers: [
        {
          peerId: validPeerId,
          providers: ['openai'],
          lastSeen: NOW - 1_000,
          sellerContract: facade,
        },
      ],
    },
    NOW,
  )
  assert.ok(peer)
  assert.equal(peer!.metadata?.sellerContract, facade)
})

test('parsePersistedPeers restores external verification claims and results', () => {
  const verificationResults = {
    identityHistory: { version: 1, identities: [{ kind: 'domain', claim: 'example.com', identityId: 'domain:example.com',
      status: 'available', fetchedAtMs: NOW - 500, createdAtMs: NOW - 10 * 365.25 * 86_400_000 }] },
    verified: true,
    checkedAtMs: NOW - 500,
    domains: [
      {
        domain: 'example.com',
        peerId: validPeerId,
        verified: true,
        method: 'dns-txt',
        checkedAtMs: NOW - 500,
        attempts: [{ method: 'dns-txt', verified: true }],
      },
    ],
    github: [],
  }
  const [peer] = parsePersistedPeers(
    {
      discoveredPeers: [
        {
          peerId: validPeerId,
          providers: ['openai'],
          lastSeen: NOW - 1_000,
          verifications: {
            domains: [{ domain: 'example.com', methods: ['dns-txt'] }],
          },
          verificationResults,
        },
      ],
    },
    NOW,
  )
  assert.ok(peer)
  assert.deepEqual(peer!.metadata?.verifications, {
    domains: [{ domain: 'example.com', methods: ['dns-txt'] }],
  })
  assert.deepEqual(peer!.verificationResults, verificationResults)
  // A ten-year-old verified domain earns the full 12 identity points, worth 20 * 12 / 70 trust.
  assert.equal(peer!.onChainReputationScore, 20 * 12 / 70)
  assert.deepEqual(peer!.trust?.identity, { score: 20 * 12 / 70, kind: 'domain', claim: 'example.com' })
  assert.equal(peer!.trust?.history, null)
  assert.equal(peer!.trust?.usage, null)
  assert.equal(peer!.trust?.washFlagged, null)
  // Ownership proofs and identity evidence expire after seven days: once
  // stale the peer is unscored again rather than keeping the cached score.
  const [stale] = parsePersistedPeers(
    { discoveredPeers: [{ peerId: validPeerId, providers: ['openai'], lastSeen: NOW + 8 * 86_400_000 - 1_000,
      verifications: { domains: [{ domain: 'example.com', methods: ['dns-txt'] }] }, verificationResults }] },
    NOW + 8 * 86_400_000,
  )
  assert.ok(stale)
  assert.equal(computeTrustScore(stale, NOW + 8 * 86_400_000), null)
  assert.equal(stale.onChainReputationScore, undefined)
  assert.equal(stale.trust, undefined)
})

test('parsePersistedPeers restores GitHub identity history but never trusts persisted score breakdowns', () => {
  const stored = { discoveredPeers: [{ peerId: validPeerId, providers: ['openai'], lastSeen: NOW - 1_000,
    verifications: { github: [{ username: 'portfolio', repository: 'proof' }] },
    onChainReputationScore: 100,
    trust: { score: 100, history: { score: 0, channelCount: 100, totalVolumeUsdcMicros: 100_000_000 }, usage: { score: 20, shareBps: 10_000, epoch: 1 }, power: { score: 10, shareBps: 10_000, epoch: 1 }, identity: { score: 20, kind: 'github', claim: 'portfolio' }, washFlagged: false },
    verificationResults: { verified: true, checkedAtMs: NOW - 500, domains: [],
      github: [{ username: 'portfolio', repository: 'proof', peerId: validPeerId, verified: true, checkedAtMs: NOW - 500 }],
      identityHistory: { version: 1, identities: [{ kind: 'github', claim: 'portfolio', identityId: 'github:42', status: 'available',
        fetchedAtMs: NOW - 500, createdAtMs: NOW - 2 * 365.25 * 86_400_000,
        projects: [
          { id: 1, name: 'alpha', createdAtMs: NOW - 365.25 * 86_400_000, stars: 31, archived: false },
          // The ownership-proof repository never counts, however popular.
          { id: 2, name: 'proof', createdAtMs: NOW - 365.25 * 86_400_000, stars: 5_000, archived: false },
        ] }] } },
  }] }
  const [peer] = parsePersistedPeers(JSON.parse(JSON.stringify(stored)), NOW)
  assert.ok(peer)
  assert.equal(peer.verificationResults?.identityHistory?.version, 1)
  assert.equal(peer.verificationResults?.identityHistory?.identities[0]?.projects?.length, 2)
  const trust = computeTrustScore(peer, NOW)
  assert.ok(trust)
  assert.deepEqual(peer.trust, trust)
  assert.equal(peer.onChainReputationScore, trust.score)
  assert.equal(trust.identity?.kind, 'github')
  assert.equal(trust.identity?.claim, 'portfolio')
  assert.equal(trust.usage, null)
  assert.ok(trust.score > 0 && trust.score < 20, `expected a modest identity-only score, got ${trust.score}`)
  const [stale] = parsePersistedPeers(JSON.parse(JSON.stringify(stored)), NOW + 8 * 86_400_000)
  assert.equal(stale, undefined)
  // Saved as unscored (the chain had not answered): a restart does not score it on identity alone.
  const [unscored] = parsePersistedPeers({ discoveredPeers: [{ ...stored.discoveredPeers[0], onChainReputationScore: null, trust: null }] }, NOW)
  assert.equal(unscored?.verificationResults?.verified, true)
  assert.equal(unscored?.onChainReputationScore, undefined)
  assert.equal(unscored?.trust, undefined)
})

/** Check results of a seller whose GitHub identity was verified at `now`, worth identity points. */
function verifiedIdentity(now: number): Pick<PeerInfo, 'verificationResults'> {
  const year = 365.25 * 86_400_000
  return { verificationResults: { verified: true, checkedAtMs: now, domains: [],
    github: [{ username: 'portfolio', repository: 'proof', peerId: 'a'.repeat(40), verified: true, checkedAtMs: now }],
    identityHistory: { version: 1, identities: [{ kind: 'github', claim: 'portfolio', identityId: 'github:42', status: 'available',
      fetchedAtMs: now, createdAtMs: now - 5 * year, projects: [{ id: 1, name: 'alpha', createdAtMs: now - 4 * year, stars: 100, archived: false }] }] } } }
}

/** A buyer proxy that knows a well-scored seller, and `refresh`, a node read of that seller merged into the proxy. */
async function proxyWithScoredSeller(verified: boolean, verification: Partial<PeerInfo>) {
  const now = Date.now()
  const node = new AntseedNode({ role: 'buyer' }) as any
  node._sellerAddressResolver = { resolveSellerAddress: async () => 'seller' }
  const proxy = makeBuyerProxyWithPeers([], [], permissiveRouter()) as any
  proxy._mergeStateFile = async () => true
  const refresh = async (signals: Record<string, unknown> | null): Promise<PeerInfo> => {
    node._onChainStatsCache.clear()
    node._trustSignalsClient = { readWithMisses: async () => ({ signals: new Map(signals ? [['seller', signals]] : []), unregistered: new Set(signals ? [] : ['seller']) }) }
    const peer: PeerInfo = { ...makePeer('a', ['openai']), lastSeen: Date.now(), ...(verified ? verifiedIdentity(now) : {}) }
    await node._enrichPeersWithOnChainStats([peer])
    proxy._replacePeers([peer])
    return proxy._cachedPeers[0]
  }
  const restart = (): PeerInfo => parsePersistedPeers(JSON.parse(JSON.stringify(proxy._peersStatePatch())))[0]!
  await refresh({ agentId: 7, channelCount: 20, totalVolumeUsdcMicros: 100_000_000, usageEpoch: 22, usageShareBps: 1_500, poolStakeAnts: 10, poolPowerShareBps: 1_500, washFlagged: false })
  assert.ok(proxy._cachedPeers[0].onChainReputationScore > 60)
  Object.assign(proxy._cachedPeers[0], { onChainVerificationFetchedAt: now, ...verification })
  return { proxy, refresh, restart, trust: (peer: PeerInfo, service: string) => proxy._modelTrust(peer, service).trust as number | null }
}

test('a seller that gives up its agent id keeps only its identity score, and no verification bonus, live and after a restart', async () => {
  for (const pointsMultiplierBps of [null, 10_200]) {
    const { refresh, restart } = await proxyWithScoredSeller(true, { onChainVerificationStatus: { sameCount: 1, diffCount: 0, pointsMultiplierBps } })
    const live = await refresh(null)
    assert.equal(live.onChainAgentId, undefined)
    assert.equal(live.onChainVerificationStatus, undefined)
    assert.ok(live.trust!.identity!.score > 0)
    assert.equal(live.onChainReputationScore, live.trust!.identity!.score)
    assert.equal(restart().onChainReputationScore, live.onChainReputationScore)
  }
  const { refresh, restart } = await proxyWithScoredSeller(false, {})
  assert.equal((await refresh(null)).onChainReputationScore, undefined)
  assert.equal(restart().onChainReputationScore, undefined)
})

test('giving up the agent id does not lift a live DIFF penalty before it expires, live or after a restart', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const penalty = { onChainDiffServices: ['gpt-4o'], onChainVerificationStatus: { sameCount: 0, diffCount: 5, pointsMultiplierBps: 0 } }
  const { proxy, refresh, restart, trust } = await proxyWithScoredSeller(true, penalty)
  await refresh(null)
  // An identity check that ends later brings a score without chain fields.
  proxy._replacePeers([{ ...makePeer('a', ['openai']), lastSeen: NOW, trust: { score: 20 }, onChainReputationScore: 20 }])
  t.mock.timers.setTime(NOW + VERIFICATION_STATUS_STALE_MAX_MS - 1)
  for (const peer of [await refresh(null), restart()]) {
    assert.equal(peer.onChainReputationScore, 0)
    assert.equal(trust(peer, 'other-model'), 0)
    assert.equal(hasLiveDiffVerdict(peer, 'gpt-4o'), true)
    assert.equal(peer.onChainVerificationFetchedAt, NOW)
  }
  t.mock.timers.setTime(NOW + VERIFICATION_STATUS_STALE_MAX_MS)
  for (const peer of [restart(), await refresh(null)]) {
    assert.ok(peer.onChainReputationScore! > 0)
    assert.equal(peer.onChainReputationScore, peer.trust!.identity!.score)
    assert.equal(trust(peer, 'other-model'), peer.onChainReputationScore)
    assert.equal(trust(peer, 'gpt-4o'), peer.onChainReputationScore)
  }
})

/**
 * Sends the first request after a restart: the saved seller list is stale, so it runs a real discovery first.
 * With `pinned`, the request pins the seller and only the lookup on the seller's own DHT topic finds it.
 */
async function firstRequestAfterRestart(saved: Record<string, unknown>, scanned: Partial<PeerInfo>, minTrustScore: number, pinned = false) {
  const seller: PeerInfo = { ...makePeer('a', ['openai']), providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } },
    providerServiceApiProtocols: { openai: { services: { 'gpt-4o': ['openai-chat-completions'] } } } }
  const sent: PeerInfo[] = []
  const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 }, port: 0, dataDir: '/tmp/antseed-test',
    routingPreferences: { ...priceAndTrustPreferences, minTrustScore },
    node: {
      router: permissiveRouter(),
      discoverPeers: async () => [pinned ? makePeer('b', ['openai']) : { ...seller, ...scanned }],
      findPeer: async () => ({ ...seller, ...scanned }),
      sendRequest: async (peer: PeerInfo, request: { requestId: string }) => {
        sent.push(peer)
        return jsonResponse(request.requestId, 200, {})
      },
    } as any }) as any
  proxy._mergeStateFile = async () => true
  proxy._cachedPeers = parsePersistedPeers(JSON.parse(JSON.stringify({ discoveredPeers: [{ ...seller, ...saved }] })))
  assert.equal(proxy._cachedPeers.length, 1)
  await invokeProxy(proxy, makeProxyRequest({ headers: pinned ? { 'x-antseed-pin-peer': seller.peerId } : {}, body: { model: 'gpt-4o', messages: [] } }))
  const state = proxy._peersStatePatch().discoveredPeers.find((peer: { peerId: string }) => peer.peerId === seller.peerId)
  return { sentTo: sent.map((peer) => peer.peerId), sent, state, proxy }
}

test('the first request after a restart ranks a seller by its saved score when the chain does not answer', async () => {
  assert.deepEqual((await firstRequestAfterRestart({ onChainReputationScore: 72 }, {}, 60)).sentTo, ['a'.repeat(40)])
})

test('the first request after a restart applies a live DIFF penalty to a seller that gave up its agent id', async () => {
  const now = Date.now()
  const identity = verifiedIdentity(now)
  const noAgentId = { ...identity, onChainAgentId: undefined, onChainVerificationStatus: undefined, onChainReputationScore: 5, trust: { score: 5 } } as unknown as Partial<PeerInfo>
  const penalized = { ...identity, onChainAgentId: 7, onChainVerificationFetchedAt: now, onChainVerificationStatus: { sameCount: 0, diffCount: 5, pointsMultiplierBps: 0 } }
  assert.deepEqual((await firstRequestAfterRestart({ ...identity, onChainAgentId: 7 }, noAgentId, 1)).sentTo, ['a'.repeat(40)])
  assert.deepEqual((await firstRequestAfterRestart(penalized, noAgentId, 1)).sentTo, [])
})

test('after a restart, a seller without an agent id is scored on its saved identity until the identity check has run again', async (t) => {
  const now = Date.now()
  const verifications = { github: [{ username: 'portfolio' }] }
  const saved = { ...verifiedIdentity(now), verifications, onChainAgentId: 7, onChainChannelCount: 20, onChainTotalVolumeUsdcMicros: 100_000_000,
    onChainUsageEpoch: 22, onChainUsageShareBps: 1_500, onChainPoolPowerShareBps: 1_500, onChainReputationScore: 60 }
  // What the restarted node reports: the chain confirmed "no agent id", and the identity check is still running.
  const node = new AntseedNode({ role: 'buyer' }) as any
  node._sellerAddressResolver = { resolveSellerAddress: async () => 'seller' }
  node._trustSignalsClient = { readWithMisses: async () => ({ signals: new Map(), unregistered: new Set(['seller']) }) }
  const scan = async (claims: object): Promise<Partial<PeerInfo>> => {
    const peer = { ...makePeer('a', ['openai']), metadata: { peerId: 'a'.repeat(40), version: 19, providers: [], region: 'unknown', timestamp: now, signature: '', ...claims } } as unknown as PeerInfo
    await node._enrichPeersWithOnChainStats([peer])
    assert.equal(peer.onChainReputationScore, undefined)
    return peer
  }
  const identityScore = computeTrustScore({ ...makePeer('a', ['openai']), ...verifiedIdentity(now) })!.score
  assert.ok(identityScore > 1)

  const { sentTo, state } = await firstRequestAfterRestart(saved, await scan({ verifications }), 1)
  assert.deepEqual(sentTo, ['a'.repeat(40)])
  assert.equal(Math.round(state.onChainReputationScore * 1_000), Math.round(identityScore * 1_000))
  for (const field of ['onChainAgentId', 'onChainChannelCount', 'onChainTotalVolumeUsdcMicros', 'onChainUsageEpoch', 'onChainUsageShareBps', 'onChainPoolPowerShareBps']) {
    assert.equal(state[field], null, field)
  }

  const penalty = { onChainVerificationFetchedAt: now, onChainVerificationStatus: { sameCount: 0, diffCount: 5, pointsMultiplierBps: 0 } }
  const penalized = await firstRequestAfterRestart({ ...saved, ...penalty }, await scan({ verifications }), 1)
  assert.deepEqual(penalized.sentTo, [])
  assert.equal(penalized.state.onChainReputationScore, 0)

  // Evidence that no longer counts: the check is too old, or the seller dropped its claims.
  const expired = { ...saved, ...verifiedIdentity(now - 8 * 86_400_000) }
  assert.equal((await firstRequestAfterRestart(expired, await scan({ verifications }), 1)).state.onChainReputationScore, null)

  // Dropped claims stay dropped when the cached seller is merged again, and when an older announcement still has them.
  const other = makePeer('b', ['openai'])
  const late = await scan({ verifications, timestamp: now - 1 })
  for (const again of ['an empty scan', 'a pinned lookup of another seller', 'a late older announcement']) {
    await t.test(`dropped claims stay dropped after ${again}`, async () => {
      const { proxy, sent } = await firstRequestAfterRestart(saved, await scan({}), 1)
      if (again === 'an empty scan') {
        proxy._node.discoverPeers = async () => []
        proxy._cacheLastUpdatedAtMs = 0
      } else if (again === 'a pinned lookup of another seller') {
        proxy._node.discoverPeers = async () => [makePeer('c', ['openai'])]
        proxy._node.findPeer = async () => other
        await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-antseed-pin-peer': other.peerId }, body: { model: 'gpt-4o', messages: [] } }))
        assert.ok(proxy._cachedPeers.some((peer: PeerInfo) => peer.peerId === other.peerId))
      } else {
        proxy._replacePeers([{ ...proxy._cachedPeers[0], ...late }])
      }
      await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-4o', messages: [] } }))
      assert.ok(!sent.some((peer) => peer.peerId === 'a'.repeat(40)))
      const state = proxy._peersStatePatch().discoveredPeers.find((peer: { peerId: string }) => peer.peerId === 'a'.repeat(40))
      assert.deepEqual([state.onChainReputationScore, state.trust, state.verifications, state.verificationResults], [null, null, null, null])
    })
  }
})

for (const kind of ['chat', 'video'] as const) {
  test(`a forced refresh routes a ${kind} request to a seller it found, not to a cached one with more trust that it missed`, async () => {
    const [protocol, path, body] = kind === 'video'
      ? ['venice-video', '/api/v1/video/queue', { model: 'some-model', prompt: 'cat', duration: '5s' }] as const
      : ['openai-chat-completions', '/v1/chat/completions', { model: 'some-model', messages: [] }] as const
    const seller = (seed: string, onChainReputationScore?: number): PeerInfo => ({ ...makePeer(seed, ['openai']),
      ...(onChainReputationScore === undefined ? {} : { onChainReputationScore }),
      providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } },
      providerServiceApiProtocols: { openai: { services: { 'some-model': [protocol] } } } })
    const offline = seller('a', 95)
    const live = seller('b', 70)
    const attempts: string[] = []
    const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 }, port: 0, dataDir: '/tmp/antseed-test',
      routingPreferences: priceAndTrustPreferences,
      node: {
        router: permissiveRouter(),
        // The scan finds only the live seller, and its trust read failed.
        discoverPeers: async () => [seller('b')],
        sendRequest: async (peer: PeerInfo, request: { requestId: string }) => {
          attempts.push(peer.peerId)
          if (peer.peerId === offline.peerId) throw new Error('connect ECONNREFUSED')
          return jsonResponse(request.requestId, 200, { queue_id: 'job' })
        },
      } as any }) as any
    proxy._mergeStateFile = async () => true
    proxy._persistResourceRoutes = async () => {}
    // Both are known, but the cache is stale, so the request refreshes first.
    proxy._cachedPeers = [offline, live]

    const res = await invokeProxy(proxy, makeProxyRequest({ path, body }))

    assert.deepEqual(attempts, [live.peerId])
    assert.equal(res.statusCode, 200)
    // The missed seller stays known for later requests.
    assert.ok(proxy._cachedPeers.some((peer: PeerInfo) => peer.peerId === offline.peerId))
  })
}

for (const pinned of [false, true]) {
  const path = pinned ? 'a pinned lookup' : 'a forced refresh'
  const saved = { sellerContract: 'c'.repeat(40), onChainReputationScore: 72 }

  test(`a seller that stopped using a seller contract is not paid through it after ${path}`, async () => {
    // The new announcement names no contract, and the trust read failed, so there is no new score.
    const metadata: PeerInfo['metadata'] = { peerId: 'a'.repeat(40) as PeerInfo['peerId'], version: 19, providers: [], region: 'unknown', timestamp: Date.now(), signature: '' }
    const { sent, state } = await firstRequestAfterRestart(saved, { metadata }, 0, pinned)
    assert.equal(sent.length, 1)
    assert.equal(sent[0]!.metadata?.sellerContract, undefined)
    assert.equal(state.sellerContract, null)
    // The contract earned the saved score, not the address used now.
    assert.equal(sent[0]!.onChainReputationScore, undefined)
    assert.equal(state.onChainReputationScore, null)
    // With a trust minimum, automatic routing leaves it out until the chain answers; a pin stays the user's choice.
    assert.equal((await firstRequestAfterRestart(saved, { metadata }, 60, pinned)).sent.length, pinned ? 1 : 0)
  })

  test(`an update without metadata keeps the seller contract after ${path}`, async () => {
    const { sent, state } = await firstRequestAfterRestart(saved, {}, 60, pinned)
    assert.equal(sent[0]!.metadata?.sellerContract, saved.sellerContract)
    assert.equal(state.sellerContract, saved.sellerContract)
  })
}

/** Background discovery reports announcements of one seller in the order given; after each, a request goes to the seller. */
async function contractsAfterAnnouncements(announcements: Array<{ timestamp: number; sellerContract?: string }>) {
  let discovered: (peers: PeerInfo[]) => void = () => {}
  const contracts: Array<{ sent: string | null; saved: string | null }> = []
  let sent: PeerInfo | undefined
  const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 }, port: 0, dataDir: '/tmp/antseed-test', node: {
    router: permissiveRouter(),
    on: (event: string, listener: typeof discovered) => { if (event === 'peers:discovered') discovered = listener },
    sendRequest: async (peer: PeerInfo, request: { requestId: string }) => {
      sent = peer
      return jsonResponse(request.requestId, 200, {})
    },
  } as any }) as any
  proxy._mergeStateFile = async () => true
  for (const announcement of announcements) {
    const seller = makePeer('a', ['openai'])
    discovered([{ ...seller, providerServiceApiProtocols: { openai: { services: { 'gpt-4o': ['openai-chat-completions'] } } },
      metadata: { peerId: seller.peerId, version: 19, providers: [], region: 'unknown', signature: '', ...announcement } }])
    sent = undefined
    await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-antseed-pin-peer': seller.peerId }, body: { model: 'gpt-4o', messages: [] } }))
    assert.ok(sent)
    contracts.push({ sent: (sent as PeerInfo).metadata?.sellerContract ?? null, saved: proxy._peersStatePatch().discoveredPeers[0].sellerContract })
  }
  return contracts
}

test('a late older announcement does not drop the seller contract a newer one named', async () => {
  const contract = 'c'.repeat(40)
  const kept = { sent: contract, saved: contract }
  // The second late one checks that the first did not turn the known time back.
  assert.deepEqual(await contractsAfterAnnouncements([{ timestamp: 3_000, sellerContract: contract }, { timestamp: 1_000 }, { timestamp: 2_000 }, { timestamp: 4_000 }]),
    [kept, kept, kept, { sent: null, saved: null }])
})

test('a late older announcement does not bring a retired seller contract back', async () => {
  const none = { sent: null, saved: null }
  const contract = 'c'.repeat(40)
  assert.deepEqual(await contractsAfterAnnouncements([{ timestamp: 3_000 }, { timestamp: 1_000, sellerContract: contract }, { timestamp: 2_000, sellerContract: contract }, { timestamp: 4_000, sellerContract: contract }]),
    [none, none, none, { sent: contract, saved: contract }])
})

/** What discovery reports for seller `a`: an announcement signed at `timestamp`, with `fields` read or derived by the node. */
function announcedSeller(timestamp: number, metadata: Partial<NonNullable<PeerInfo['metadata']>>, fields: Partial<PeerInfo> = {}): PeerInfo {
  const seller = makePeer('a', ['openai'])
  return { ...seller, metadata: { peerId: seller.peerId, version: 19, providers: [], region: 'unknown', timestamp, signature: '', ...metadata }, ...fields }
}

/** `peer` as the node reports it after a chain read: with chain signals and the trust score they give. */
function chainScored(peer: PeerInfo, fields: Partial<PeerInfo> = {}): PeerInfo {
  const read = { ...peer, onChainAgentId: 7, onChainChannelCount: 20, onChainGhostCount: 0, onChainTotalVolumeUsdcMicros: 100_000_000, onChainUsageEpoch: 22,
    onChainUsageShareBps: 300, onChainPoolStakeAnts: 10, onChainPoolPowerShareBps: 300, onChainWashFlagged: false, onChainStatsFetchedAt: Date.now(), ...fields }
  const trust = computeTrustScore(read)!
  return { ...read, trust, onChainReputationScore: trust.score }
}

/** The row `buyer.state.json` keeps for `peer`. */
function persisted(peer: PeerInfo): Record<string, any> {
  const proxy = makeBuyerProxyWithPeers([], [], permissiveRouter()) as any
  proxy._cachedPeers = [peer]
  return proxy._peersStatePatch().discoveredPeers[0]
}

/** Record that the seller answered at `at`, at the endpoint `peer` has. */
const reached = (peer: PeerInfo, at: number) => Object.assign(peer, { lastReachedAt: at, endpointReachedAt: at })

/** A buyer proxy that knows `peers` and whose background discovery reports peers through `discovered`; `seller` is what it then knows of seller `a`. */
function discoveringProxy(peers: PeerInfo[] = []) {
  let discovered: (peers: PeerInfo[]) => void = () => {}
  const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 }, port: 0, dataDir: '/tmp/antseed-test', node: {
    router: permissiveRouter(),
    on: (event: string, listener: typeof discovered) => { if (event === 'peers:discovered') discovered = listener },
  } as any }) as any
  proxy._mergeStateFile = async () => true
  proxy._cachedPeers = peers
  return {
    proxy,
    discovered: (peer: PeerInfo): void => discovered([peer]),
    sellers: (): PeerInfo[] => proxy._cachedPeers,
    seller: (): PeerInfo => proxy._cachedPeers[0],
    trust: (): number | null => proxy._modelTrust(proxy._cachedPeers[0], 'gpt-4o').trust,
  }
}

const portfolioClaim = { github: [{ username: 'portfolio', repository: 'proof' }] }

for (const [change, verifications] of [
  ['withdraws its identity', undefined],
  ['claims another identity', { github: [{ username: 'other', repository: 'proof' }] }],
  ['moves its ownership proof', { github: [{ username: 'portfolio', repository: 'moved' }] }],
] as const) {
  test(`a seller that ${change} while the chain does not answer keeps only its chain score`, () => {
    const { discovered, seller, trust } = discoveringProxy()
    discovered(chainScored(announcedSeller(1_000, { verifications: portfolioClaim }, verifiedIdentity(Date.now()))))
    const withIdentity = trust()!
    const chainOnly = chainScored(announcedSeller(1_000, {})).onChainReputationScore!
    assert.ok(chainOnly > 0 && withIdentity > chainOnly + 1)

    // The failed read leaves only what the announcement says itself.
    discovered(announcedSeller(2_000, verifications ? { verifications: { github: [...verifications.github] } } : {}, { onChainChannelCount: undefined, onChainGhostCount: undefined }))
    assert.equal(trust(), chainOnly)
    assert.equal(seller().trust?.identity, null)
    assert.equal(seller().verificationResults, undefined)
    assert.equal(seller().onChainChannelCount, 20)
  })
}

test('a seller that withdraws one of two identities while the chain does not answer keeps the evidence of the other', () => {
  const now = Date.now()
  const { discovered, seller, trust } = discoveringProxy()
  const { verificationResults } = verifiedIdentity(now)
  const domains = [{ domain: 'example.com' }]
  const both = { ...verificationResults!,
    domains: [{ domain: 'example.com', peerId: 'a'.repeat(40), verified: true, method: 'dns-txt' as const, checkedAtMs: now, attempts: [{ method: 'dns-txt' as const, verified: true }] }],
    identityHistory: { version: 1 as const, identities: [...verificationResults!.identityHistory!.identities,
      { kind: 'domain' as const, claim: 'example.com', identityId: 'domain:example.com', status: 'available' as const, fetchedAtMs: now, createdAtMs: now - 365.25 * 86_400_000 }] } }
  discovered(chainScored(announcedSeller(1_000, { verifications: { ...portfolioClaim, domains } }, { verificationResults: both })))
  assert.equal(seller().trust?.identity?.kind, 'github')

  discovered(announcedSeller(2_000, { verifications: { domains } }))
  assert.equal(seller().trust?.identity?.kind, 'domain')
  assert.equal(trust(), seller().trust?.score)
  assert.deepEqual([seller().verificationResults?.github, seller().verificationResults?.domains, seller().verificationResults?.verified], [[], both.domains, true])
})

test('an identity check that ends after the seller withdrew its claims brings neither its evidence nor its score back', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const { discovered, seller } = discoveringProxy()
  const claiming = announcedSeller(1_000, { verifications: portfolioClaim })
  discovered(chainScored(claiming))
  discovered(chainScored(announcedSeller(2_000, {})))
  const before = { ...seller() }

  discovered(chainScored({ ...claiming, ...verifiedIdentity(Date.now()) }))
  assert.equal(before.trust?.identity, null)
  assert.deepEqual(seller(), before)
})

test('an identity check that ends after a newer announcement with the same claims still counts, once the chain has answered', () => {
  const claiming = (timestamp: number) => announcedSeller(timestamp, { verifications: portfolioClaim })
  const checked = { ...claiming(1_000), ...verifiedIdentity(Date.now()) }
  const { discovered, seller } = discoveringProxy()
  discovered(claiming(1_000))
  discovered(claiming(2_000))
  discovered(checked)
  assert.deepEqual(seller().verificationResults, checked.verificationResults)
  assert.equal(seller().onChainReputationScore, undefined)

  const scored = discoveringProxy()
  scored.discovered(chainScored(claiming(2_000)))
  scored.discovered(checked)
  assert.ok(scored.seller().trust!.identity!.score > 0)
  assert.equal(scored.trust(), chainScored(checked).onChainReputationScore)
  assert.equal(scored.seller().metadata?.timestamp, 2_000)
})

test('a late older announcement with an older chain read changes neither the address, the catalog nor the chain data of a seller', () => {
  const { discovered, seller } = discoveringProxy()
  const catalog = (service: string, price: number): Partial<PeerInfo> => ({ defaultInputUsdPerMillion: price,
    providerPricing: { openai: { defaults: { inputUsdPerMillion: price, outputUsdPerMillion: price }, services: { [service]: { inputUsdPerMillion: price, outputUsdPerMillion: price } } } },
    providerServiceApiProtocols: { openai: { services: { [service]: ['openai-chat-completions'] } } } })
  discovered(chainScored(announcedSeller(2_000, {}, { publicAddress: 'new.seller.example:6882', ...catalog('new-model', 1) })))
  const before = { ...seller() }

  // Seen before the newer one was: the report is late.
  discovered(chainScored(announcedSeller(1_000, { verifications: portfolioClaim }, { lastSeen: before.lastSeen - 1, publicAddress: 'old.seller.example:6882', discoveryAddress: '192.0.2.1:6882',
    providers: ['retired'], capabilities: ['retired.v1'], ...catalog('old-model', 9), ...verifiedIdentity(Date.now()) }), { onChainAgentId: 6, onChainPoolPowerShareBps: 5_000, onChainStatsFetchedAt: before.onChainStatsFetchedAt! - 1 }))
  assert.deepEqual(seller(), before)
})

for (const pinned of [false, true]) {
  test(`a seller that ${pinned ? 'its own lookup' : 'a refresh'} finds only at an endpoint with an older announcement is dialed there, by its newer announcement`, async () => {
    const offline = '198.51.100.10:14532'
    const reachable = '198.51.100.20:14532'
    const contract = 'c'.repeat(40)
    const now = Date.now()
    const offers = (...services: string[]): Partial<PeerInfo> => ({ providerServiceApiProtocols: { openai: { services: Object.fromEntries(services.map((service) => [service, ['openai-chat-completions' as const]])) } } })
    const older = (sellerContract: string) => announcedSeller(1_000, { sellerContract, verifications: portfolioClaim }, { publicAddress: reachable, lastSeen: now, ...offers('gpt-5', 'dropped-model') })
    const dialed: Array<string | undefined> = []
    let found = older(contract)
    const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 }, port: 0, dataDir: '/tmp/antseed-test', node: {
      router: permissiveRouter(),
      discoverPeers: async () => [pinned ? makePeer('b', ['openai']) : found],
      findPeer: async () => found,
      sendRequest: async (peer: PeerInfo, request: { requestId: string }) => {
        dialed.push(peer.publicAddress)
        if (peer.publicAddress !== reachable) throw new Error('connect ECONNREFUSED')
        return jsonResponse(request.requestId, 200, {})
      },
    } as any }) as any
    proxy._mergeStateFile = async () => true
    const known = announcedSeller(2_000, { sellerContract: contract }, { publicAddress: offline, lastSeen: now - 60_000, lastReachedAt: now - 30_000, ...offers('gpt-5') })
    const request = () => {
      // The cache is stale, so the request refreshes first.
      proxy._cachedPeers = [known]
      proxy._cacheLastUpdatedAtMs = 0
      return invokeProxy(proxy, makeProxyRequest({ headers: { 'x-antseed-pin-peer': known.peerId }, body: { model: 'gpt-5', messages: [] } }))
    }
    assert.equal((await request()).statusCode, 200)
    assert.deepEqual(dialed, [reachable])
    const seller = proxy._cachedPeers.find((peer: PeerInfo) => peer.peerId === known.peerId)
    assert.deepEqual([seller.lastSeen, seller.metadata, seller.providerServiceApiProtocols], [now, known.metadata, known.providerServiceApiProtocols])

    // An endpoint that is paid at a retired contract is no way to reach the seller at the one it names now.
    found = older('d'.repeat(40))
    await request()
    assert.deepEqual([dialed[1], proxy._cachedPeers.find((peer: PeerInfo) => peer.peerId === known.peerId).metadata.sellerContract], [offline, contract])
  })
}

test('a seller is dialed where it was seen last, and a late report does not turn that back', () => {
  const now = Date.now()
  const { discovered, seller } = discoveringProxy()
  const seen = (timestamp: number, lastSeen: number, publicAddress: string, discoveryAddress?: string) =>
    discovered(announcedSeller(timestamp, { resolvedAtMs: lastSeen }, { lastSeen, publicAddress, ...(discoveryAddress ? { discoveryAddress } : {}) }))
  const endpoint = () => [seller().publicAddress, seller().discoveryAddress, seller().lastSeen]
  const [first, second] = ['198.51.100.10:14532', '198.51.100.20:14532']
  seen(2_000, now - 60_000, first)
  seen(1_000, now - 30_000, second, '192.0.2.1:6882')
  assert.deepEqual(endpoint(), [second, '192.0.2.1:6882', now - 30_000])
  // What an identity check that started with the first sighting reports.
  seen(2_000, now - 60_000, first)
  assert.deepEqual(endpoint(), [second, '192.0.2.1:6882', now - 30_000])
  // The newest announcement found again, but before the older one was.
  seen(2_000, now - 40_000, first)
  assert.deepEqual(endpoint(), [second, '192.0.2.1:6882', now - 30_000])
  seen(2_000, now - 28_000, first)
  assert.deepEqual(endpoint(), [first, undefined, now - 28_000])
  // Reached after the other endpoint was seen.
  reached(seller(), now - 10_000)
  seen(1_000, now - 20_000, second)
  assert.deepEqual(endpoint(), [first, undefined, now - 28_000])
  // The same for a newer announcement, until it is seen after that.
  seen(3_000, now - 25_000, second)
  assert.deepEqual([...endpoint(), seller().metadata?.timestamp], [first, undefined, now - 28_000, 3_000])
  seen(3_000, now - 5_000, second)
  assert.deepEqual(endpoint(), [second, undefined, now - 5_000])
})

const chatOffer = { providerServiceApiProtocols: { openai: { services: { 'gpt-4o': ['openai-chat-completions'] } } } } as Partial<PeerInfo>

/** Asks the first seller `running` knows, pinned. */
const askSeller = (running: ReturnType<typeof discoveringProxy>, streamed: boolean) => invokeProxy(running.proxy, makeProxyRequest({
  headers: { 'x-antseed-pin-peer': running.seller().peerId, ...(streamed ? { accept: 'text/event-stream' } : {}) },
  body: { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }], ...(streamed ? { stream: true } : {}) },
}))

/** Lets the sellers of `running` answer, each request after `whileAnswering` has run for it. */
function answerRequests(running: ReturnType<typeof discoveringProxy>, whileAnswering: (peer: PeerInfo) => void | Promise<void>): void {
  const streamAnswer = streamingSellerStub(['data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n', 'data: [DONE]\n\n'])
  Object.assign(running.proxy._node, {
    sendRequest: async (peer: PeerInfo, request: { requestId: string }) => {
      await whileAnswering(peer)
      return jsonResponse(request.requestId, 200, { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })
    },
    sendRequestStream: async (...args: Parameters<typeof streamAnswer>) => {
      await whileAnswering(args[0] as PeerInfo)
      return streamAnswer(...args)
    },
  })
}

/**
 * The node's own choice of connection, over simulated ones: `connect` returns the address its connection to `peer` leads
 * to. One to an address in `opensLater` opens when `open` is called, one to `blocked` is refused as a private address.
 */
async function simulatedDialer({ opensLater = [], blocked }: { opensLater?: string[]; blocked?: string } = {}) {
  const load = (file: string) => import(new URL(file, import.meta.resolve('@antseed/node')).href)
  const { getOrOpenOutboundConnection } = await load('./p2p/outbound-connection.js')
  const { BlockedAddressError } = await load('./discovery/address-guard.js')
  class Connection extends EventEmitter {
    readonly transportDescription = 'simulated'
    failureReason?: Error
    constructor(readonly address: string, public state: string) { super() }
    turn(state: string) { this.state = state; this.emit('stateChange', state) }
    close() { this.turn('closed') }
  }
  let target = ''
  let latest: Connection | undefined
  const waiting: Connection[] = []
  const manager = {
    getConnection: () => latest,
    registerPeerEndpoint: (_peerId: string, endpoint: { host: string; port: number }) => { target = `${endpoint.host}:${endpoint.port}` },
    createConnection: () => {
      latest = new Connection(target, target === blocked ? 'failed' : opensLater.includes(target) ? 'connecting' : 'open')
      if (latest.state === 'connecting') waiting.push(latest)
      if (target === blocked) latest.failureReason = new BlockedAddressError('blocked')
      return latest
    },
  }
  return {
    connect: async (peer: PeerInfo): Promise<string> =>
      (await getOrOpenOutboundConnection(manager, peer, new Map(), () => {}, { allowPrivateAddresses: blocked === undefined })).address,
    open: () => { for (const conn of waiting.splice(0)) if (conn.state === 'connecting') conn.turn('open') },
  }
}

/** Lets every step run that waits for no timer. */
const settled = () => new Promise<void>((resolve) => setImmediate(resolve))

for (const restarted of [false, true]) {
  const when = restarted ? 'after a restart' : 'in one run'
  const [offline, reachable, fallback] = ['198.51.100.10:14532', '198.51.100.20:14532', '192.0.2.1:6882']
  const sighting = (timestamp: number, lastSeen: number, publicAddress: string, metadata: Partial<NonNullable<PeerInfo['metadata']>> = {}, fields: Partial<PeerInfo> = {}) =>
    announcedSeller(timestamp, { resolvedAtMs: lastSeen, ...metadata }, { lastSeen, publicAddress, ...fields })
  const endpointOf = (peer: PeerInfo) => [peer.publicAddress, peer.discoveryAddress, peer.lastSeen]
  /** `peer` after a restart, seen when it was. */
  const savedAndLoaded = (peer: PeerInfo) => parsePersistedPeers(JSON.parse(JSON.stringify({ discoveredPeers: [persisted(peer)] })))
  /** The proxy as it goes on: the same one, or one that loaded what the first saved. */
  const goOn = (running: ReturnType<typeof discoveringProxy>) => restarted ? discoveringProxy(savedAndLoaded(running.seller())) : running

  test(`several late reports of the newest announcement do not turn a reachable endpoint back, but a new sighting does (${when})`, (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW })
    const running = discoveringProxy()
    for (const ago of [10_000, 8_000]) running.discovered(sighting(2_000, NOW - ago, offline))
    const older = () => sighting(1_000, NOW - 3_000, reachable, {}, { discoveryAddress: fallback })
    running.discovered(older())
    const { discovered, seller } = goOn(running)
    for (const report of [sighting(2_000, NOW - 10_000, offline), sighting(2_000, NOW - 8_000, offline), older()]) {
      discovered(report)
      assert.deepEqual(endpointOf(seller()), [reachable, fallback, NOW - 3_000])
    }
    assert.deepEqual(endpointOf(savedAndLoaded(seller())[0]!), [reachable, fallback, NOW - 3_000])
    discovered(sighting(2_000, NOW - 1_000, offline))
    assert.deepEqual(endpointOf(seller()), [offline, undefined, NOW - 1_000])
  })

  test(`a late report of a second sighting of the newest announcement does not turn a reachable endpoint back, but a new sighting does (${when})`, (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW })
    const running = discoveringProxy()
    running.discovered(sighting(2_000, NOW - 10_000, offline))
    const older = () => sighting(1_000, NOW - 3_000, reachable, {}, { discoveryAddress: fallback })
    running.discovered(older())
    const { discovered, seller } = goOn(running)
    for (const report of [sighting(2_000, NOW - 8_000, offline), older()]) {
      discovered(report)
      for (const peer of [seller(), savedAndLoaded(seller())[0]!]) assert.deepEqual(endpointOf(peer), [reachable, fallback, NOW - 3_000])
    }
    discovered(sighting(2_000, NOW - 1_000, offline))
    assert.deepEqual(endpointOf(seller()), [offline, undefined, NOW - 1_000])
  })

  test(`an announcement signed at the same time but seen before the seller was reached changes neither its endpoint nor its payment contract (${when})`, (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW })
    const [contract, other] = ['c'.repeat(40), 'd'.repeat(40)]
    const running = discoveringProxy()
    running.discovered(sighting(2_000, NOW - 10_000, reachable, { sellerContract: contract }))
    reached(running.seller(), NOW - 1_000)
    const { discovered, seller } = goOn(running)
    discovered({ ...sighting(2_000, NOW - 5_000, offline, { sellerContract: other }), onChainAgentId: 7, ...verdicts(9_000, NOW - 2_000, ['gpt-4o']) })
    for (const peer of [seller(), savedAndLoaded(seller())[0]!]) {
      assert.deepEqual([...endpointOf(peer), peer.metadata?.sellerContract], [reachable, undefined, NOW - 10_000, contract])
      assert.equal(hasLiveDiffVerdict(peer, 'gpt-4o'), true)
    }
    // Seen after that, it counts.
    discovered(sighting(2_000, NOW, offline, { sellerContract: other }))
    assert.deepEqual([...endpointOf(seller()), seller().metadata?.sellerContract], [offline, undefined, NOW, other])
  })

  test(`of two announcements signed at the same time the one seen last counts as a whole (${when})`, (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW })
    const offers = (service: string): Partial<PeerInfo> => ({ providerServiceApiProtocols: { openai: { services: { [service]: ['openai-chat-completions'] } } } })
    const first = () => sighting(2_000, NOW - 8_000, offline, { sellerContract: 'c'.repeat(40), verifications: portfolioClaim }, offers('old-model'))
    const running = discoveringProxy()
    running.discovered(first())
    running.discovered(sighting(2_000, NOW - 3_000, reachable, { sellerContract: 'd'.repeat(40) }, offers('new-model')))
    const { discovered, seller } = goOn(running)
    // The late report also brings a verdict, which belongs to an agent id and not to the announcement.
    discovered({ ...first(), onChainAgentId: 7, ...verdicts(9_000, NOW - 1_000, ['gpt-4o']) })
    for (const peer of [seller(), savedAndLoaded(seller())[0]!]) {
      assert.deepEqual(endpointOf(peer), [reachable, undefined, NOW - 3_000])
      assert.deepEqual([peer.metadata?.sellerContract, peer.metadata?.verifications, peer.providerServiceApiProtocols], ['d'.repeat(40), undefined, offers('new-model').providerServiceApiProtocols])
      assert.equal(hasLiveDiffVerdict(peer, 'gpt-4o'), true)
    }
  })

  test(`a sighting from before the clock was set back does not turn back an endpoint reached since (${when})`, (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW + 301_000 })
    const early = () => sighting(NOW - 2_000, NOW + 301_000, offline)
    const running = discoveringProxy()
    running.discovered(early())
    t.mock.timers.setTime(NOW)
    running.discovered(sighting(NOW - 1_000, NOW - 500, reachable, {}, { discoveryAddress: fallback }))
    reached(running.seller(), NOW - 100)
    const { discovered, seller } = goOn(running)
    for (const timestamp of [NOW - 2_000, NOW - 1_000]) {
      discovered({ ...early(), metadata: { ...early().metadata!, timestamp } })
      for (const peer of [seller(), savedAndLoaded(seller())[0]!]) assert.deepEqual(endpointOf(peer), [reachable, fallback, NOW - 500])
    }
  })

  for (const streamed of [false, true]) {
    test(`a ${streamed ? 'streamed' : 'buffered'} answer from one endpoint does not hold the seller at another it was moved to meanwhile (${when})`, async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: NOW - 10_000 })
      const running = discoveringProxy()
      running.discovered(sighting(2_000, NOW - 10_000, reachable, {}, chatOffer))
      const older = (lastSeen: number) => sighting(1_000, lastSeen, offline, {}, { discoveryAddress: fallback, ...chatOffer })
      answerRequests(running, () => {
        t.mock.timers.setTime(NOW - 5_000)
        running.discovered(older(NOW - 5_000))
        t.mock.timers.setTime(NOW - 1_000)
      })
      const res = await askSeller(running, streamed)
      assert.equal(res.statusCode, 200)
      // The seller answered, wherever it is dialed next.
      assert.deepEqual([...endpointOf(running.seller()), running.seller().lastReachedAt], [offline, fallback, NOW - 5_000, NOW - 1_000])
      const { discovered, seller } = goOn(running)
      t.mock.timers.setTime(NOW)
      discovered(sighting(2_000, NOW - 3_000, reachable))
      // It answered there after the other endpoint was seen again.
      discovered(older(NOW - 2_000))
      for (const peer of [seller(), savedAndLoaded(seller())[0]!]) {
        assert.deepEqual([...endpointOf(peer), peer.lastReachedAt], [reachable, undefined, NOW - 3_000, NOW - 1_000])
      }
    })
  }

  test(`a late report of a newer announcement does not turn a reachable endpoint of the same payment contract back (${when})`, (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW })
    const contract = { sellerContract: 'c'.repeat(40) }
    const running = discoveringProxy()
    running.discovered(sighting(NOW - 60_000, NOW - 10_000, offline, contract))
    const older = () => sighting(NOW - 65_000, NOW - 3_000, reachable, contract, { discoveryAddress: fallback })
    running.discovered(older())
    reached(running.seller(), NOW - 1_000)
    const { discovered, seller } = goOn(running)
    for (const report of [sighting(NOW - 59_000, NOW - 8_000, offline, contract, { displayName: 'Renamed' }), older()]) {
      discovered(report)
      for (const peer of [seller(), savedAndLoaded(seller())[0]!]) {
        assert.deepEqual([...endpointOf(peer), peer.displayName, peer.metadata?.timestamp], [reachable, fallback, NOW - 3_000, 'Renamed', NOW - 59_000])
      }
    }
    // With another payment contract the endpoint seen before is not one for it.
    discovered(sighting(NOW - 58_000, NOW - 7_000, offline, { sellerContract: 'd'.repeat(40) }))
    assert.deepEqual([...endpointOf(seller()), seller().metadata?.sellerContract], [offline, undefined, NOW - 7_000, 'd'.repeat(40)])
  })

  for (const [since, seenAt] of [['answered', NOW - 10_000], ['was seen and answered', NOW - 3_000]] as const) {
    test(`a newer announcement that offers what the one before did not is asked at its own endpoint, though the seller ${since} at the other since (${when})`, async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: NOW - 10_000 })
      const [before, after] = ['198.51.100.10:14532', '198.51.100.20:14532']
      const catalog = (services: Record<string, [price: number, ...protocols: string[]]>): Partial<PeerInfo> => ({
        providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: Object.fromEntries(Object.entries(services)
          .map(([service, [price]]) => [service, { inputUsdPerMillion: price, outputUsdPerMillion: price }])) } },
        // Without protocols a service is offered over the one its provider is known for.
        ...(Object.values(services).some(([, ...protocols]) => protocols.length > 0) ? { providerServiceApiProtocols: { openai: { services: Object.fromEntries(Object.entries(services)
          .flatMap(([service, [, ...protocols]]) => protocols.length > 0 ? [[service, protocols]] : [])) } } } : {}),
      }) as Partial<PeerInfo>
      const chat = 'openai-chat-completions'
      type Services = Parameters<typeof catalog>[0]
      const same = { 'model-a': [1, chat], 'model-z': [1, chat] } as Services
      const cases: Array<[model: string, known: Services, services: Services, moves: boolean]> = [
        ['model-b', same, { ...same, 'model-b': [1, chat] }, true],
        ['model-a', same, { ...same, 'model-a': [2, chat] }, true],
        ['model-a', same, { ...same, 'model-a': [1, chat, 'openai-responses'] }, true],
        ['model-a', { ...same, 'model-a': [1, 'openai-responses'] }, { 'model-a': [1] }, true],
        ['model-a', same, same, false],
        ['model-a', same, { 'model-a': [1, chat] }, false],
        ['model-a', same, { 'model-a': [1] }, false],
      ]
      for (const [model, known, services, moves] of cases) {
        t.mock.timers.setTime(seenAt)
        const { connect } = await simulatedDialer()
        let running = discoveringProxy()
        const asked: string[] = []
        let held: PeerInfo | undefined
        const answer = () => answerRequests(running, async (peer) => { asked.push(await connect(peer)); held ??= peer; t.mock.timers.setTime(NOW - 1_000) })
        const ask = (requested: string) => invokeProxy(running.proxy, makeProxyRequest({ headers: { 'x-antseed-pin-peer': running.seller().peerId }, body: { model: requested, messages: [{ role: 'user', content: 'hi' }] } }))
        answer()
        running.discovered(sighting(2_000, seenAt, before, {}, catalog(known)))
        assert.equal((await ask('model-z')).statusCode, 200)
        running = goOn(running)
        answer()
        // Seen while that request ran, reported once its identity check ended.
        running.discovered(sighting(3_000, NOW - 5_000, after, {}, catalog(services)))
        // What the background sweep found is reported again when it ends.
        running.discovered(sighting(2_000, seenAt, before, {}, catalog(known)))
        const expected = moves ? [after, undefined, NOW - 5_000] : [before, undefined, seenAt]
        for (const peer of [running.seller(), savedAndLoaded(running.seller())[0]!]) {
          assert.deepEqual([...endpointOf(peer), peer.providerPricing], [...expected, catalog(services).providerPricing])
        }
        running.proxy._cacheLastUpdatedAtMs = Date.now()
        assert.equal((await ask(model)).statusCode, 200)
        assert.deepEqual(asked, [before, expected[0]])
        // A request that still holds the older state does not move the connection back.
        assert.equal(await connect(held!), expected[0])
      }
    })
  }

  test(`a seller is asked where it lists the service, not where it was only described before (${when})`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW })
    const price = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }
    const categories = { providerServiceCategories: { openai: { services: { 'model-b': ['chat'] } } } }
    const running = discoveringProxy()
    running.discovered(sighting(2_000, NOW - 3_000, offline, {}, { providerPricing: { openai: { defaults: price } }, ...categories }))
    const { discovered, seller } = goOn(running)
    discovered(sighting(3_000, NOW - 5_000, reachable, {}, { providerPricing: { openai: { defaults: price, services: { 'model-b': price } } }, ...categories }))
    for (const peer of [seller(), savedAndLoaded(seller())[0]!]) assert.deepEqual(endpointOf(peer), [reachable, undefined, NOW - 5_000])
  })

  for (const discoveryAddress of ['192.0.2.2:6882', undefined]) {
    test(`a newer announcement that offers more at the same hostname brings ${discoveryAddress ? 'its own fallback address' : 'no fallback address'} (${when})`, (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: NOW })
      const hostname = 'seller.example:6882'
      const offers = (...services: string[]): Partial<PeerInfo> => ({ providerServiceApiProtocols: { openai: { services: Object.fromEntries(services.map((service) => [service, ['openai-chat-completions' as const]])) } } })
      const older = () => sighting(2_000, NOW - 3_000, hostname, {}, { discoveryAddress: fallback, ...offers('model-a') })
      const newer = (services: string[]) => sighting(3_000, NOW - 5_000, hostname, {}, { ...(discoveryAddress ? { discoveryAddress } : {}), ...offers(...services) })
      for (const [services, expected] of [[['model-a', 'model-b'], [hostname, discoveryAddress, NOW - 5_000]], [['model-a'], [hostname, fallback, NOW - 3_000]]] as const) {
        const running = discoveringProxy()
        running.discovered(older())
        const { discovered, seller } = goOn(running)
        for (const report of [newer([...services]), older()]) {
          discovered(report)
          for (const peer of [seller(), savedAndLoaded(seller())[0]!]) assert.deepEqual(endpointOf(peer), expected)
        }
      }
    })
  }

  for (const isReplayedAtOnce of [true, false]) {
    test(`announcements from before the clock was set back stay replaced while it catches up${isReplayedAtOnce ? ', also when reported at once' : ''} (${when})`, (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: NOW + 315_000 })
      const [retired, latest] = [{ sellerContract: 'c'.repeat(40) }, { sellerContract: 'd'.repeat(40) }]
      const a = (lastSeen: number) => sighting(NOW + 305_000, lastSeen, offline, retired)
      const b = (lastSeen: number) => sighting(NOW + 310_000, lastSeen, reachable, {})
      const known = () => {
        t.mock.timers.setTime(NOW + 315_000)
        const running = discoveringProxy()
        running.discovered(a(NOW + 312_000))
        running.discovered(b(NOW + 314_000))
        t.mock.timers.setTime(NOW)
        if (isReplayedAtOnce) running.discovered(a(NOW + 312_000))
        return goOn(running)
      }
      const shown = (peer: PeerInfo) => [peer.publicAddress, peer.metadata?.sellerContract]
      const replay = (running: ReturnType<typeof discoveringProxy>, reports: Array<typeof a>, expected: unknown[], times: number[]) => {
        let current = running
        for (const after of times) {
          t.mock.timers.setTime(NOW + after)
          for (const report of reports) {
            current.discovered(report(NOW + after))
            for (const peer of [current.seller(), savedAndLoaded(current.seller())[0]!]) assert.deepEqual(shown(peer), expected)
          }
          current = goOn(current)
        }
        return current
      }
      const times = [4_900, 5_000, 5_100, 10_100, 200_000, 315_000]
      replay(known(), [a], [reachable, undefined], times)

      // One that is signed after that counts at once, and those from before do not undo it.
      const running = known()
      t.mock.timers.setTime(NOW + 200)
      running.discovered(sighting(NOW - 1_000, NOW, '198.51.100.30:14532', latest))
      const later = replay(running, [a, b], ['198.51.100.30:14532', 'd'.repeat(40)], times)
      // So does the next one, though signed before the time those have.
      later.discovered(sighting(NOW + 304_000, NOW + 315_000, offline, { sellerContract: 'e'.repeat(40) }))
      assert.deepEqual(shown(later.seller()), [offline, 'e'.repeat(40)])
    })
  }

  test(`a payment contract retired before the clock was set back stays retired when discovery accepts its announcement again (${when})`, (t) => {
    // The older one is too old for discovery by then, but not once the clock is set back to NOW.
    for (const [signedAt, acceptedAt] of [[-1_490_000, 306_000], [-1_790_000, 5_000]] as const) {
      t.mock.timers.reset()
      t.mock.timers.enable({ apis: ['Date'], now: NOW + acceptedAt })
      const a = (lastSeen: number) => sighting(NOW + signedAt, lastSeen, offline, { sellerContract: 'c'.repeat(40) })
      const running = discoveringProxy()
      running.discovered(a(NOW + acceptedAt))
      t.mock.timers.setTime(NOW + 307_000)
      running.discovered(sighting(NOW + 306_000, NOW + 307_000, reachable, {}))
      t.mock.timers.setTime(NOW + 315_000)
      running.discovered(sighting(NOW + 310_000, NOW + 315_000, reachable, {}))
      t.mock.timers.setTime(NOW)
      const { discovered, seller } = goOn(running)
      discovered(a(NOW))
      for (const peer of [seller(), savedAndLoaded(seller())[0]!]) assert.deepEqual([peer.publicAddress, peer.metadata?.sellerContract], [reachable, undefined])
    }
  })

  test(`a late announcement from before the clock was set back does not bring back a payment contract that a later one from then retired (${when})`, (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW + 315_000 })
    const early = () => sighting(NOW + 305_000, NOW + 312_000, offline, { sellerContract: 'c'.repeat(40), verifications: portfolioClaim }, { displayName: 'Early', ...chatOffer })
    const running = discoveringProxy()
    running.discovered(early())
    running.discovered(sighting(NOW + 310_000, NOW + 314_000, reachable, { verifications: portfolioClaim }, { displayName: 'Latest' }))
    t.mock.timers.setTime(NOW)
    const { discovered, seller } = goOn(running)
    discovered({ ...chainScored(early(), { onChainStatsFetchedAt: NOW - 200 }), ...verifiedIdentity(NOW - 100), ...verdicts(9_000, NOW - 200, ['gpt-4o']) })
    for (const peer of [seller(), savedAndLoaded(seller())[0]!]) {
      assert.deepEqual([peer.publicAddress, peer.displayName, peer.providerServiceApiProtocols, peer.metadata?.sellerContract], [reachable, 'Latest', undefined, undefined])
      assert.equal(hasLiveDiffVerdict(peer, 'gpt-4o'), true)
      assert.equal(peer.verificationResults?.verified, true)
      assert.equal(peer.onChainStatsFetchedAt, undefined)
    }
    // One that is signed after that counts.
    discovered(sighting(NOW - 1_000, NOW, offline, { sellerContract: 'd'.repeat(40) }))
    assert.deepEqual([...endpointOf(seller()), seller().metadata?.sellerContract], [offline, undefined, NOW, 'd'.repeat(40)])
  })

  for (const moved of [false, true]) {
    test(`an announcement signed before the clock was set back does not undo a later one with ${moved ? 'another' : 'the same'} payment contract, but what the buyer found out counts (${when})`, (t) => {
      const contract = { sellerContract: 'c'.repeat(40), verifications: portfolioClaim }
      const early = (lastSeen: number) => sighting(NOW + 301_000, lastSeen, offline, { ...contract, ...(moved ? { sellerContract: 'd'.repeat(40) } : {}) }, { displayName: 'Early', discoveryAddress: fallback, ...chatOffer })
      // The sighting itself can be so little ahead of the clock that it counts, and the late report can be the first one.
      for (const [lastSeen, isKnown] of [[NOW + 301_000, true], [NOW + 299_000, false]] as const) {
        t.mock.timers.enable({ apis: ['Date'], now: NOW + 301_000 })
        const running = discoveringProxy()
        if (isKnown) running.discovered(early(lastSeen))
        t.mock.timers.setTime(NOW)
        const latest = sighting(NOW - 1_000, NOW - 500, reachable, contract, { displayName: 'Latest' })
        running.discovered(latest)
        const { discovered, seller } = goOn(running)
        discovered({ ...chainScored(early(lastSeen), { onChainStatsFetchedAt: NOW - 200 }), ...verifiedIdentity(NOW - 100), ...verdicts(9_000, NOW - 200, ['gpt-4o']) })
        for (const peer of [seller(), savedAndLoaded(seller())[0]!]) {
          assert.deepEqual([...endpointOf(peer), peer.displayName, peer.providerServiceApiProtocols, peer.metadata?.sellerContract, peer.metadata?.timestamp],
            [reachable, undefined, NOW - 500, 'Latest', undefined, contract.sellerContract, NOW - 1_000])
          assert.equal(hasLiveDiffVerdict(peer, 'gpt-4o'), true)
          assert.equal(peer.verificationResults?.verified, true)
          // A chain read is of the address it was made for.
          assert.equal(peer.onChainStatsFetchedAt, moved ? undefined : NOW - 200)
        }
        t.mock.timers.reset()
      }
    })
  }

  for (const streamed of [false, true]) {
    test(`a ${streamed ? 'streamed' : 'buffered'} answer to an older request does not undo that the seller was reached at its endpoint since (${when})`, async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: NOW - 15_000 })
      const running = discoveringProxy()
      running.discovered(sighting(NOW - 60_000, NOW - 15_000, offline, {}, chatOffer))
      const dialed: Array<string | undefined> = []
      answerRequests(running, async (peer) => {
        dialed.push(peer.publicAddress)
        if (dialed.length > 1) return
        // While the first request is answered, the seller is found and reached at another endpoint.
        t.mock.timers.setTime(NOW - 10_000)
        running.discovered(sighting(NOW - 65_000, NOW - 10_000, reachable, {}, { discoveryAddress: fallback, ...chatOffer }))
        t.mock.timers.setTime(NOW - 5_000)
        assert.equal((await askSeller(running, false)).statusCode, 200)
        t.mock.timers.setTime(NOW - 1_000)
      })
      assert.equal((await askSeller(running, streamed)).statusCode, 200)
      assert.deepEqual(dialed, [offline, reachable])
      const { discovered, seller } = goOn(running)
      t.mock.timers.setTime(NOW)
      discovered(sighting(NOW - 66_000, NOW - 8_000, '198.51.100.30:14532'))
      for (const peer of [seller(), savedAndLoaded(seller())[0]!]) {
        assert.deepEqual([...endpointOf(peer), peer.lastReachedAt], [reachable, fallback, NOW - 10_000, NOW - 1_000])
      }
    })
  }

  for (const streamed of [false, true]) {
    const kind = streamed ? 'streamed' : 'buffered'
    const third = '198.51.100.30:14532'
    const [before, now] = [{ sellerContract: 'c'.repeat(40) }, { sellerContract: 'd'.repeat(40) }]
    const start = (t: TestContext, at: number) => {
      t.mock.timers.enable({ apis: ['Date'], now: at })
      return discoveringProxy()
    }

    test(`a ${kind} answer to a request paid at the seller's contract before does not hold it at its endpoint for the new one (${when})`, async (t) => {
      const running = start(t, NOW - 10_000)
      running.discovered(sighting(NOW - 60_000, NOW - 10_000, offline, before, chatOffer))
      answerRequests(running, () => {
        t.mock.timers.setTime(NOW - 5_000)
        running.discovered(sighting(NOW - 55_000, NOW - 5_000, offline, now, chatOffer))
        t.mock.timers.setTime(NOW - 1_000)
      })
      assert.equal((await askSeller(running, streamed)).statusCode, 200)
      const { discovered, seller } = goOn(running)
      t.mock.timers.setTime(NOW)
      discovered(sighting(NOW - 56_000, NOW - 3_000, reachable, now, chatOffer))
      for (const peer of [seller(), savedAndLoaded(seller())[0]!]) {
        assert.deepEqual([...endpointOf(peer), peer.lastReachedAt], [reachable, undefined, NOW - 3_000, NOW - 1_000])
      }
    })

    test(`a seller that moved with a new payment contract is asked there, not over the open connection to its endpoint before, by a ${kind} request (${when})`, async (t) => {
      const { connect } = await simulatedDialer()
      const running = start(t, NOW - 2_000)
      const asked: string[] = []
      answerRequests(running, async (peer) => { asked.push(await connect(peer)) })
      running.discovered(sighting(NOW - 65_000, NOW - 3_000, offline, before, chatOffer))
      await askSeller(running, streamed)
      running.discovered(sighting(NOW - 60_000, NOW - 7_000, reachable, now, chatOffer))
      t.mock.timers.setTime(NOW - 1_000)
      await askSeller(running, streamed)
      assert.deepEqual(asked, [offline, reachable])
      // So it was reached there.
      const { discovered, seller } = goOn(running)
      discovered(sighting(NOW - 66_000, NOW - 5_000, third, now))
      assert.deepEqual(endpointOf(seller()), [reachable, undefined, NOW - 7_000])
    })

    test(`a seller found elsewhere after the clock was set back is asked there, not over the connection opened before, by a ${kind} request (${when})`, async (t) => {
      const { connect } = await simulatedDialer()
      let running = start(t, NOW + 300_500)
      const asked: string[] = []
      const answer = async (peer: PeerInfo) => { asked.push(await connect(peer)) }
      answerRequests(running, answer)
      running.discovered(sighting(NOW - 60_000, NOW + 300_500, offline, before, chatOffer))
      await askSeller(running, streamed)
      t.mock.timers.setTime(NOW)
      running.discovered(sighting(NOW - 60_000, NOW, reachable, before, chatOffer))
      running = goOn(running)
      answerRequests(running, answer)
      running.proxy._cacheLastUpdatedAtMs = Date.now()
      t.mock.timers.setTime(NOW + 2_000)
      await askSeller(running, streamed)
      assert.deepEqual(asked, [offline, reachable])
    })

    test(`a ${kind} answer over a connection to another endpoint does not hold the seller at the one it is listed at (${when})`, async (t) => {
      const { connect } = await simulatedDialer()
      const running = start(t, NOW - 1_000)
      answerRequests(running, async (peer) => { assert.equal(await connect(peer), third) })
      running.discovered(sighting(NOW - 60_000, NOW - 10_000, offline, before, chatOffer))
      // Opened for a later sighting that the proxy has not been told of yet.
      await connect(sighting(NOW - 60_000, NOW - 2_000, third, before))
      assert.equal((await askSeller(running, streamed)).statusCode, 200)
      const { discovered, seller } = goOn(running)
      t.mock.timers.setTime(NOW)
      discovered(sighting(NOW - 60_000, NOW - 5_000, reachable, before))
      assert.deepEqual([...endpointOf(seller()), seller().lastReachedAt], [reachable, undefined, NOW - 5_000, NOW - 1_000])
      // It counts for the endpoint that answered.
      discovered(sighting(NOW - 60_000, NOW - 4_000, third, before))
      discovered(sighting(NOW - 60_000, NOW - 3_000, reachable, before))
      assert.deepEqual(endpointOf(seller()), [third, undefined, NOW - 4_000])
    })
  }

  for (const streamed of [false, true]) {
    test(`an answer over the discovery address does not hold the seller at its advertised one, by a ${streamed ? 'streamed' : 'buffered'} request (${when})`, async (t) => {
      const [hostname, discovery] = ['split-horizon.seller.example:6882', '34.134.97.133:6882']
      t.mock.timers.enable({ apis: ['Date'], now: NOW })
      const { connect } = await simulatedDialer({ blocked: hostname })
      const running = discoveringProxy()
      answerRequests(running, async (peer) => { assert.equal(await connect(peer), discovery) })
      running.discovered(sighting(NOW - 60_000, NOW - 6_000, hostname, {}, { ...chatOffer, discoveryAddress: discovery }))
      assert.equal((await askSeller(running, streamed)).statusCode, 200)
      const { discovered, seller } = goOn(running)
      discovered(sighting(NOW - 60_000, NOW - 3_000, reachable))
      assert.deepEqual([...endpointOf(seller()), seller().lastReachedAt], [reachable, undefined, NOW - 3_000, NOW])
    })
  }

  for (const path of ['a late report', 'loading what was saved', 'a refresh that finds another seller', 'a refresh that finds nobody', 'an unsigned report']) {
    test(`a sighting that ${path} shows to be ahead of the clock does not hold back an earlier one, and the seller stays known (${when})`, async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: NOW + 300_500 })
      const early = () => sighting(NOW - 60_000, NOW + 300_500, offline, { sellerContract: 'c'.repeat(40) })
      let running = discoveringProxy()
      running.discovered(early())
      t.mock.timers.setTime(NOW)
      if (path === 'a late report') running.discovered(early())
      if (path === 'loading what was saved') running = discoveringProxy(savedAndLoaded(running.seller()))
      if (path === 'a refresh that finds another seller') running.discovered(makePeer('b', ['openai']))
      if (path === 'an unsigned report') running.discovered({ ...early(), metadata: undefined })
      if (path === 'a refresh that finds nobody') {
        running.proxy._node.discoverPeers = async () => []
        assert.equal((await running.proxy._refreshPeersNow()).length, 1)
      }
      const known = () => running.sellers().find((peer) => peer.peerId === early().peerId)
      if (restarted) running = discoveringProxy(running.sellers().flatMap(savedAndLoaded))
      // Nobody has seen it since, which is no reason to forget it at once, but is one later.
      running.discovered(makePeer('b', ['openai']))
      assert.equal(known()?.publicAddress, offline)
      const later = discoveringProxy(running.sellers().flatMap(savedAndLoaded))
      t.mock.timers.setTime(NOW + 2 * 60 * 60_000)
      later.discovered(makePeer('b', ['openai']))
      assert.equal(later.sellers().length, 1)

      t.mock.timers.setTime(NOW)
      running.discovered(sighting(NOW - 60_000, NOW - 3_000, reachable, { sellerContract: 'd'.repeat(40) }))
      for (const peer of [known()!, savedAndLoaded(known()!)[0]!]) {
        assert.deepEqual([...endpointOf(peer), peer.metadata?.sellerContract], [reachable, undefined, NOW - 3_000, 'd'.repeat(40)])
      }
    })
  }

  for (const path of ['refresh', 'lookup of another seller']) {
    test(`a ${path} that does not find the seller does not bring back a contact from before the clock was set back (${when})`, async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: NOW + 301_000 })
      const running = discoveringProxy()
      running.discovered(sighting(NOW - 60_000, NOW + 300_500, offline, { sellerContract: 'c'.repeat(40) }))
      reached(running.seller(), NOW + 301_000)
      t.mock.timers.setTime(NOW)
      const other = { ...makePeer('b', ['openai']), publicAddress: '198.51.100.40:14532' }
      Object.assign(running.proxy._node, {
        discoverPeers: async () => [],
        findPeer: async () => other,
        sendRequest: async (_peer: PeerInfo, request: { requestId: string }) => jsonResponse(request.requestId, 200, {}),
      })
      if (path === 'refresh') await running.proxy._refreshPeersNow()
      else await invokeProxy(running.proxy, makeProxyRequest({ headers: { 'x-antseed-pin-peer': other.peerId }, body: { model: 'gpt-4o', messages: [] } }))
      t.mock.timers.setTime(NOW + 2_000)
      const { discovered, sellers } = restarted ? discoveringProxy(running.sellers().flatMap(savedAndLoaded)) : running
      const latest = sighting(NOW - 60_000, NOW + 2_000, reachable, { sellerContract: 'd'.repeat(40) }, { displayName: 'Renamed' })
      discovered(latest)
      const seller = sellers().find((peer) => peer.peerId === latest.peerId)!
      assert.deepEqual([...endpointOf(seller), seller.metadata?.sellerContract, seller.displayName], [reachable, undefined, NOW + 2_000, 'd'.repeat(40), 'Renamed'])
    })
  }

  test(`a report cannot say when the buyer reached the seller (${when})`, (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW })
    const running = discoveringProxy()
    running.discovered(reached(sighting(2_000, NOW - 10_000, offline), NOW - 1_000))
    assert.equal(running.seller().lastReachedAt, undefined)
    reached(running.seller(), NOW - 9_000)
    running.discovered(reached(sighting(2_000, NOW - 8_000, offline), NOW - 1_000))
    const { discovered, seller } = goOn(running)
    discovered(sighting(1_000, NOW - 5_000, reachable))
    assert.deepEqual([...endpointOf(seller()), seller().lastReachedAt], [reachable, undefined, NOW - 5_000, NOW - 9_000])
  })

  test(`a seller that changes its payment contract does not keep the sighting time of its endpoint before (${when})`, (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW })
    const contract = { sellerContract: 'd'.repeat(40) }
    const running = discoveringProxy()
    running.discovered(sighting(NOW - 65_000, NOW - 3_000, '198.51.100.30:14532', { sellerContract: 'c'.repeat(40) }))
    running.discovered(sighting(NOW - 60_000, NOW - 7_000, offline, contract))
    const { discovered, seller } = goOn(running)
    assert.deepEqual(endpointOf(seller()), [offline, undefined, NOW - 7_000])
    discovered(sighting(NOW - 65_000, NOW - 5_000, reachable, contract))
    for (const peer of [seller(), savedAndLoaded(seller())[0]!]) {
      assert.deepEqual([...endpointOf(peer), peer.metadata?.sellerContract], [reachable, undefined, NOW - 5_000, 'd'.repeat(40)])
    }
  })

  test(`a contact from before the clock was set back does not hold back a new sighting once the clock comes near it (${when})`, (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW + 301_000 })
    const first = () => sighting(NOW - 60_000, NOW + 300_500, offline, { sellerContract: 'c'.repeat(40) })
    const latest = () => sighting(NOW - 60_000, NOW + 2_000, reachable, { sellerContract: 'd'.repeat(40) })
    const known = () => {
      t.mock.timers.setTime(NOW + 301_000)
      const running = discoveringProxy()
      running.discovered(first())
      reached(running.seller(), NOW + 301_000)
      t.mock.timers.setTime(NOW)
      return running
    }
    // Between the two the seller is seen elsewhere, or only another seller is.
    for (const between of [sighting(NOW - 60_000, NOW, '198.51.100.30:14532', { sellerContract: 'e'.repeat(40) }), { ...makePeer('b', ['openai']), lastSeen: NOW }]) {
      const running = known()
      running.discovered(between)
      const { discovered, sellers } = restarted ? discoveringProxy(running.sellers().flatMap(savedAndLoaded)) : running
      t.mock.timers.setTime(NOW + 2_000)
      discovered(latest())
      const seller = sellers().find((peer) => peer.peerId === latest().peerId)!
      assert.deepEqual([...endpointOf(seller), seller.metadata?.sellerContract], [reachable, undefined, NOW + 2_000, 'd'.repeat(40)])
    }
    if (!restarted) return
    // Nothing is seen before the restart, so loading is what finds the times.
    const { discovered, seller } = goOn(known())
    t.mock.timers.setTime(NOW + 2_000)
    discovered(latest())
    assert.deepEqual([...endpointOf(seller()), seller().metadata?.sellerContract], [reachable, undefined, NOW + 2_000, 'd'.repeat(40)])
  })
}

for (const streamed of [false, true]) {
  const kind = streamed ? 'streamed' : 'buffered'
  const [a, b] = ['198.51.100.10:14532', '198.51.100.20:14532']
  const [x, y] = ['c'.repeat(40), 'd'.repeat(40)]
  const seen = (publicAddress: string, sellerContract: string, timestamp: number, lastSeen: number) =>
    announcedSeller(timestamp, { sellerContract, resolvedAtMs: lastSeen }, { lastSeen, publicAddress, ...chatOffer })

  for (const connecting of [false, true]) {
    test(`a ${kind} request held since before the clock was set back does not take a newer one off the ${connecting ? 'dial to' : 'connection to'} the new endpoint`, async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: NOW + 300_500 })
      const { connect, open } = await simulatedDialer({ opensLater: connecting ? [b] : [] })
      const running = discoveringProxy()
      const asked: string[] = []
      let release = () => {}
      const held = new Promise<void>((resolve) => { release = resolve })
      let requests = 0
      answerRequests(running, async (peer) => {
        if (requests++ === 0) await held
        asked.push(await connect(peer))
      })
      running.discovered(seen(a, x, NOW - 60_000, NOW + 300_500))
      const first = askSeller(running, streamed)
      await settled()
      t.mock.timers.setTime(NOW)
      running.discovered(seen(b, x, NOW - 60_000, NOW))
      const second = askSeller(running, streamed)
      await settled()
      release()
      await settled()
      if (connecting) open()
      await Promise.all([first, second])
      assert.deepEqual(asked, [b, b])
      await askSeller(running, streamed)
      assert.deepEqual(asked, [b, b, b])
    })
  }

  test(`a contract change that joins the dial to the same endpoint counts for its connection, by a ${kind} request`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW - 3_000 })
    const { connect, open } = await simulatedDialer({ opensLater: [a] })
    const running = discoveringProxy()
    const asked: string[] = []
    answerRequests(running, async (peer) => { asked.push(await connect(peer)) })
    running.discovered(seen(a, x, NOW - 65_000, NOW - 3_000))
    const first = askSeller(running, streamed)
    await settled()
    running.discovered(seen(a, y, NOW - 60_000, NOW - 7_000))
    const second = askSeller(running, streamed)
    await settled()
    open()
    await Promise.all([first, second])
    running.discovered(seen(b, x, NOW - 55_000, NOW - 5_000))
    await askSeller(running, streamed)
    assert.deepEqual(asked, [a, a, b])
  })

  test(`a move that follows a contract change during one dial is asked at its new endpoint, by a ${kind} request`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW - 3_000 })
    const { connect, open } = await simulatedDialer({ opensLater: [a] })
    const running = discoveringProxy()
    const asked: string[] = []
    answerRequests(running, async (peer) => { asked.push(await connect(peer)) })
    const requests: Array<ReturnType<typeof askSeller>> = []
    for (const peer of [seen(a, x, NOW - 65_000, NOW - 3_000), seen(a, y, NOW - 60_000, NOW - 7_000), seen(b, x, NOW - 55_000, NOW - 5_000)]) {
      running.discovered(peer)
      requests.push(askSeller(running, streamed))
      await settled()
    }
    open()
    await Promise.all(requests)
    assert.deepEqual(asked, [b, b, b])
  })

  test(`a signed contract change is followed off a connection opened from state without an announcement time, by a ${kind} request`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW })
    const { connect } = await simulatedDialer()
    const { announcedAt: _, ...row } = persisted(seen(a, x, NOW - 65_000, NOW + 3_000)) as Record<string, unknown>
    const running = discoveringProxy(parsePersistedPeers({ discoveredPeers: [row] }))
    running.proxy._cacheLastUpdatedAtMs = NOW
    const asked: string[] = []
    answerRequests(running, async (peer) => { asked.push(await connect(peer)) })
    await askSeller(running, streamed)
    running.discovered(seen(b, y, NOW - 60_000, NOW + 1_000))
    await askSeller(running, streamed)
    assert.deepEqual(asked, [a, b])
  })
}

for (const [outcome, title] of [
  ['failed write', 'times that loading discards are saved at the stop when the write at the start failed'],
  ['port taken', 'a buyer that finds its port taken does not save the times it discarded on loading'],
] as const) {
  test(title, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW + 301_000 })
    const dir = await mkdtemp(join(tmpdir(), 'buyer-proxy-clock-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const known = announcedSeller(NOW - 60_000, {}, { lastSeen: NOW + 300_500, publicAddress: '198.51.100.10:14532' })
    reached(known, NOW + 301_000)
    const file = join(dir, 'buyer.state.json')
    const saved = JSON.stringify({ discoveredPeers: [persisted(known)] })
    await writeFile(file, saved)

    t.mock.timers.setTime(NOW)
    const running = createServer()
    t.after(() => new Promise((resolve) => running.close(resolve)))
    if (outcome === 'port taken') {
      await new Promise<void>((resolve) => running.listen(0, '127.0.0.1', resolve))
      await assert.rejects(makeStartableProxy(dir, (running.address() as AddressInfo).port).start(), { code: 'EADDRINUSE' })
      assert.equal(await readFile(file, 'utf8'), saved)
      return
    }
    const proxy = makeStartableProxy(dir, 0) as any
    const write = proxy._mergeStateFile.bind(proxy)
    proxy._mergeStateFile = async (patch: Record<string, unknown>) => patch.state === 'connected' ? false : write(patch)
    await proxy.start()
    await proxy.stop()
    const [row] = JSON.parse(await readFile(file, 'utf8')).discoveredPeers
    assert.deepEqual([row.lastSeen, row.lastReachedAt, row.retainedAt], [0, 0, NOW])
  })
}

test('times that loading discards stay discarded after another restart that comes before any discovery', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW + 301_000 })
  const dir = await mkdtemp(join(tmpdir(), 'buyer-proxy-clock-'))
  const found = (lastSeen: number, publicAddress: string, contract: string) =>
    announcedSeller(NOW - 60_000, { sellerContract: contract.repeat(40) }, { lastSeen, publicAddress })
  const start = () => {
    let discovered: (peers: PeerInfo[]) => void = () => {}
    const proxy = new BuyerProxy({ port: 0, dataDir: dir, node: { router: permissiveRouter(), on: (event: string, listener: typeof discovered) => { if (event === 'peers:discovered') discovered = listener } } as any }) as any
    return { proxy, discovered: (peer: PeerInfo) => discovered([peer]) }
  }
  try {
    const first = start()
    first.discovered(chainScored(found(NOW + 300_500, '198.51.100.10:14532', 'c')))
    reached(first.proxy._cachedPeers[0], NOW + 301_000)
    await writeFile(join(dir, 'buyer.state.json'), JSON.stringify(first.proxy._peersStatePatch()))
    clearTimeout(first.proxy._peerStatePersistTimer)

    t.mock.timers.setTime(NOW)
    const second = start()
    await second.proxy._hydratePeersFromStateFile()
    await second.proxy._writeStateFile('connected')

    t.mock.timers.setTime(NOW + 2_000)
    const third = start()
    await third.proxy._hydratePeersFromStateFile()
    third.discovered(found(NOW + 2_000, '198.51.100.20:14532', 'd'))
    const [seller] = third.proxy._cachedPeers
    assert.deepEqual([seller.publicAddress, seller.lastSeen, seller.metadata.sellerContract], ['198.51.100.20:14532', NOW + 2_000, 'd'.repeat(40)])
    clearTimeout(third.proxy._peerStatePersistTimer)
    await Promise.all([first, second, third].map(({ proxy }) => proxy._stateWriteChain))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a sighting from before the clock was set back is kept without its time', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW + 301_000 })
  const { discovered, seller } = discoveringProxy()
  const early = announcedSeller(NOW - 2_000, { resolvedAtMs: NOW + 301_000 }, { lastSeen: NOW + 301_000 })
  discovered(early)
  t.mock.timers.setTime(NOW)
  discovered(early)
  assert.equal(seller().lastSeen, 0)
})

/** What a node read at `readAt` reports for `peer`, from the real node code; `null` signals are a confirmed "no agent id". */
async function nodeRead(peer: PeerInfo, signals: Record<string, unknown> | null, readAt: number): Promise<PeerInfo> {
  const node = new AntseedNode({ role: 'buyer' }) as any
  node._sellerAddressResolver = { resolveSellerAddress: async () => 'seller' }
  node._trustSignalsClient = { readWithMisses: async () => ({ signals: new Map(signals ? [['seller', signals]] : []), unregistered: new Set(signals ? [] : ['seller']) }) }
  node._onChainStatsCache.set(peer.peerId, { signals, fetchedAt: readAt, sellerContract: peer.metadata?.sellerContract ?? null })
  const read = { ...peer }
  await node._enrichPeersWithOnChainStats([read])
  return read
}

const goodSignals = { agentId: 7, channelCount: 20, ghostCount: 0, totalVolumeUsdcMicros: 100_000_000, usageEpoch: 22, usageShareBps: 1_500, poolStakeAnts: 10, poolPowerShareBps: 1_500, washFlagged: false }

for (const [verdict, signals, expected] of [
  ['a wash verdict', { ...goodSignals, washFlagged: true }, 0],
  ['a wash verdict of a seller without an agent id', { agentId: 0, washFlagged: true }, 0],
  ['a confirmed missing agent id', null, null],
] as const) {
  test(`${verdict} counts when it was read later, whichever announcement it came with, and stays`, async () => {
    const now = Date.now()
    const { discovered, seller, trust } = discoveringProxy()
    discovered(await nodeRead(announcedSeller(1_000, {}), goodSignals, now - 60_000))
    discovered(announcedSeller(2_000, {}, { publicAddress: 'new.seller.example:6882' }))
    assert.ok(trust()! > 50)

    // A slightly older announcement, seen before, then comes with a newer chain read.
    discovered(await nodeRead(announcedSeller(1_000, {}, { publicAddress: 'old.seller.example:6882', lastSeen: now - 1 }), signals, now - 1_000))
    assert.equal(trust(), expected)
    assert.deepEqual([seller().publicAddress, seller().metadata?.timestamp], ['new.seller.example:6882', 2_000])

    // An earlier read that arrives late changes nothing: with the same announcement, a newer one, or after a restart.
    const [restored] = parsePersistedPeers(JSON.parse(JSON.stringify({ discoveredPeers: [persisted(seller())] })))
    const restarted = discoveringProxy([restored!])
    for (const proxy of [{ discovered, seller, trust }, restarted]) {
      for (const timestamp of [2_000, 3_000]) {
        proxy.discovered(await nodeRead(announcedSeller(timestamp, {}), goodSignals, now - 30_000))
        assert.equal(proxy.trust(), expected)
        assert.equal(proxy.seller().onChainAgentId, signals?.agentId || undefined)
      }
      proxy.discovered(await nodeRead(announcedSeller(3_000, {}), goodSignals, now))
      assert.ok(proxy.trust()! > 50)
    }
  })
}

test('a chain read saved with a time in the future does not block new reads', async () => {
  const { discovered, trust } = discoveringProxy([{ ...chainScored(announcedSeller(1_000, {}), { onChainWashFlagged: true }), onChainStatsFetchedAt: Date.now() + 86_400_000 }])
  discovered(await nodeRead(announcedSeller(1_000, {}), goodSignals, Date.now()))
  assert.ok(trust()! > 50)
})

test('a chain read made for a retired seller contract does not count for the address used now', async () => {
  const { discovered, seller } = discoveringProxy()
  discovered(announcedSeller(2_000, {}))
  discovered(await nodeRead(announcedSeller(1_000, { sellerContract: 'c'.repeat(40) }), goodSignals, Date.now()))
  assert.equal(seller().onChainAgentId, undefined)
  assert.equal(seller().onChainReputationScore, undefined)
})

test('the audit link of a DIFF badge from an earlier agent id leads to that agent, also after a restart', async () => {
  const explorerUrl = 'https://explorer.test'
  const { discovered, seller } = discoveringProxy()
  const shown = async (peer: PeerInfo) => {
    const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
    const res = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/_antseed/peers' }))
    const [mapped] = mapPeers({ peers: JSON.parse(res.body), health: null, verification: null, stats: [], now: Date.now(), explorerUrl })
    return [mapped!.agentId, mapped!.diffServices, mapped!.sameServices, mapped!.verificationUrls]
  }
  const report = (agentId: number, at: number, diff: string[], same: string[]) => discovered(chainScored(announcedSeller(1_000, {}), { onChainAgentId: agentId,
    onChainDiffServices: diff, onChainSameServices: same, onChainVerificationFetchedAt: at, onChainVerificationServices: ['gpt-4o', 'other-model'] }))
  const now = Date.now()
  report(7, now - 3_000, ['gpt-4o'], [])
  report(8, now - 2_000, [], ['gpt-4o', 'other-model'])
  const links = (diffAgent: number) => ({ 'gpt-4o': verificationServiceUrl(explorerUrl, diffAgent, 'gpt-4o'), 'other-model': verificationServiceUrl(explorerUrl, 8, 'other-model') })
  for (const peer of [seller(), reloaded(seller())[0]!]) assert.deepEqual(await shown(peer), [8, ['gpt-4o'], ['other-model'], links(7)])
  // Found on the agent id it uses now as well.
  report(8, now - 1_000, ['gpt-4o'], ['other-model'])
  assert.deepEqual(await shown(seller()), [8, ['gpt-4o'], ['other-model'], links(8)])

  // A verdict that came without an agent id keeps its badge, without a link to the agent id known since.
  const unknown = discoveringProxy()
  unknown.discovered(announcedSeller(1_000, {}, { onChainDiffServices: ['gpt-4o'], onChainVerificationFetchedAt: now - 3_000 }))
  unknown.discovered(chainScored(announcedSeller(1_000, {}), { onChainAgentId: 8 }))
  assert.deepEqual(await shown(unknown.seller()), [8, ['gpt-4o'], undefined, undefined])
})

test('a DIFF verdict read later counts with an older announcement, and an older read does not lift it', () => {
  const now = Date.now()
  const verdict = (diff: boolean, readAt: number): Partial<PeerInfo> => ({ onChainDiffServices: diff ? ['gpt-4o'] : [], onChainVerificationFetchedAt: readAt,
    onChainVerificationStatus: { sameCount: 0, diffCount: diff ? 5 : 0, pointsMultiplierBps: diff ? 0 : 10_000 } })
  const { discovered, seller, trust } = discoveringProxy()
  discovered(chainScored(announcedSeller(2_000, {}), verdict(false, now - 3_000)))
  assert.ok(trust()! > 0)
  discovered(chainScored(announcedSeller(1_000, {}), verdict(true, now - 1_000)))
  assert.equal(trust(), 0)
  discovered(chainScored(announcedSeller(3_000, {}), verdict(false, now - 2_000)))
  assert.equal(trust(), 0)
  assert.equal(hasLiveDiffVerdict(seller(), 'gpt-4o'), true)
  discovered(chainScored(announcedSeller(3_000, {}), verdict(false, now)))
  assert.ok(trust()! > 0)
})

test('a restart does not let an earlier announcement bring a retired seller contract back', async () => {
  const contract = 'c'.repeat(40)
  const before = discoveringProxy()
  before.discovered(announcedSeller(1_000, { sellerContract: contract }))
  before.discovered(announcedSeller(2_000, {}))

  const restored = parsePersistedPeers(JSON.parse(JSON.stringify({ discoveredPeers: [persisted(before.seller())] })))
  const after = discoveringProxy(restored)
  after.discovered(announcedSeller(1_000, { sellerContract: contract }))
  assert.equal(after.seller().metadata?.sellerContract, undefined)
  after.discovered(announcedSeller(3_000, { sellerContract: contract }))
  assert.equal(after.seller().metadata?.sellerContract, contract)
})

test('a live zero multiplier still applies when the stats are read again and the verification read fails', () => {
  const penalty = { onChainVerificationFetchedAt: Date.now(), onChainVerificationStatus: { sameCount: 0, diffCount: 5, pointsMultiplierBps: 0 } }
  for (const retired of [true, false]) {
    const { discovered, seller, trust } = discoveringProxy()
    discovered(chainScored(announcedSeller(1_000, retired ? { sellerContract: 'c'.repeat(40) } : {}), penalty))
    discovered(announcedSeller(2_000, {}))
    discovered(chainScored(announcedSeller(2_000, {}), { onChainAgentId: retired ? 8 : 7 }))
    assert.equal(seller().onChainVerificationStatus?.pointsMultiplierBps, 0)
    assert.equal(trust(), 0)
    assert.equal(parsePersistedPeers({ discoveredPeers: [persisted(seller())] })[0]?.onChainReputationScore, 0)
  }
})

test('a new agent id does not take over the verification bonus of the old one', () => {
  const bonus = { onChainSameServices: ['gpt-4o'], onChainVerificationFetchedAt: Date.now(), onChainVerificationStatus: { sameCount: 5, diffCount: 0, pointsMultiplierBps: 12_000 } }
  const { discovered, seller, trust } = discoveringProxy()
  discovered(chainScored(announcedSeller(1_000, {}), bonus))
  const next = chainScored(announcedSeller(2_000, {}), { onChainAgentId: 8 })
  discovered(next)
  assert.equal(seller().onChainVerificationStatus, undefined)
  assert.equal(seller().onChainSameServices, undefined)
  assert.equal(trust(), next.onChainReputationScore)
})

test('a saved score that came only from an identity proof does not outlive the proof', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const claiming = (timestamp: number, claims: object = { verifications: portfolioClaim }): PeerInfo => announcedSeller(timestamp, claims)
  const { discovered, seller, trust } = discoveringProxy()
  discovered(await nodeRead({ ...claiming(1_000), ...verifiedIdentity(NOW) }, null, NOW))
  assert.ok(trust()! > 1)
  const row = persisted(seller())
  const oldRow = { ...row, onChainStatsFetchedAt: null, trust: null }
  const withoutDomains = (saved: Record<string, any>) => ({ ...saved, verificationResults: { ...saved.verificationResults, domains: undefined } })
  const reload = (saved: object): PeerInfo[] => parsePersistedPeers(JSON.parse(JSON.stringify({ discoveredPeers: [saved] })))
  assert.ok(reload(row)[0]!.onChainReputationScore! > 1)

  const expired = NOW + 7 * 86_400_000 + 1
  for (const [name, saved, at] of [['expired', row, expired], ['expired, saved without its parts', oldRow, expired],
    ['saved without its list of domains', withoutDomains(row), NOW], ['saved without its list of domains and its parts', withoutDomains(oldRow), NOW]] as const) {
    t.mock.timers.setTime(at)
    const peers = reload({ ...saved, lastSeen: at })
    assert.equal(peers.length, 1, name)
    assert.equal(peers[0]!.onChainReputationScore, undefined, name)
    for (const claims of [{}, { verifications: { github: [{ username: 'portfolio', repository: 'moved' }] } }]) {
      const after = discoveringProxy(peers)
      after.discovered(claiming(2_000, claims))
      assert.equal(after.trust(), null, name)
    }
  }
})

test('a failed proof check takes the identity points away while the chain does not answer', () => {
  const now = Date.now()
  const claiming = announcedSeller(1_000, { verifications: portfolioClaim })
  const { discovered, seller, trust } = discoveringProxy()
  discovered(chainScored({ ...claiming, ...verifiedIdentity(now - 1_000) }))
  const chainOnly = chainScored(claiming).onChainReputationScore!
  assert.ok(trust()! > chainOnly + 1)

  const failed = { verified: false, checkedAtMs: now, domains: [], github: [{ username: 'portfolio', repository: 'proof', peerId: 'a'.repeat(40), verified: false, checkedAtMs: now, error: 'HTTP 404' }] }
  discovered({ ...claiming, verificationResults: failed })
  assert.equal(trust(), chainOnly)
  // The earlier check does not bring them back.
  discovered({ ...claiming, ...verifiedIdentity(now - 1_000) })
  assert.equal(seller().verificationResults?.verified, false)
  assert.equal(trust(), chainOnly)
})

test('chain stats read before the proof check has run again keep the points of the saved proof', () => {
  const claiming = announcedSeller(1_000, { verifications: portfolioClaim })
  const { discovered, seller, trust } = discoveringProxy()
  discovered(chainScored({ ...claiming, ...verifiedIdentity(Date.now()) }))
  const withIdentity = trust()
  const restarted = discoveringProxy(parsePersistedPeers(JSON.parse(JSON.stringify({ discoveredPeers: [persisted(seller())] }))))
  restarted.discovered(chainScored(claiming))
  assert.ok(restarted.seller().trust!.identity!.score > 0)
  assert.equal(Math.round(restarted.trust()! * 1_000), Math.round(withIdentity! * 1_000))
})

test('a score earned through a seller contract is not used for another address while the chain does not answer', () => {
  const contract = 'c'.repeat(40)
  for (const next of [undefined, 'd'.repeat(40)]) {
    const { discovered, seller, trust } = discoveringProxy()
    const verdicts = { onChainDiffServices: ['gpt-4o'], onChainVerificationFetchedAt: Date.now(), onChainVerificationStatus: { sameCount: 0, diffCount: 5, pointsMultiplierBps: 5_000 } }
    discovered(chainScored(announcedSeller(1_000, { sellerContract: contract, verifications: portfolioClaim }, verifiedIdentity(Date.now())), verdicts))
    // The same contract, spelled differently: a failed read keeps the last score.
    const earned = trust()
    discovered(announcedSeller(2_000, { sellerContract: `0x${contract.toUpperCase()}`, verifications: portfolioClaim }))
    assert.ok(earned !== null && earned > 0)
    assert.equal(trust(), earned)

    discovered(announcedSeller(3_000, { ...(next ? { sellerContract: next } : {}), verifications: portfolioClaim }))
    assert.equal(trust(), null)
    for (const field of ['onChainAgentId', 'onChainPoolPowerShareBps', 'onChainUsageShareBps', 'onChainPoolStakeAnts', 'onChainWashFlagged', 'onChainStatsFetchedAt', 'trust'] as const) {
      assert.equal(seller()[field], undefined, field)
    }
    // A live DIFF penalty is not shaken off by changing the address.
    assert.deepEqual(seller().onChainVerificationStatus, verdicts.onChainVerificationStatus)
    assert.equal(hasLiveDiffVerdict(seller(), 'gpt-4o'), true)

    discovered(chainScored(announcedSeller(3_000, next ? { sellerContract: next } : {}), { onChainAgentId: 8, onChainPoolPowerShareBps: 100 }))
    assert.equal(seller().onChainAgentId, 8)
    assert.ok(trust()! > 0)
  }
})

test('a verification read for a different agent id still applies when the previous agent was read later', () => {
  const now = Date.now()
  const contract = 'c'.repeat(40)
  const diffVerdict = {
    onChainDiffServices: ['gpt-4o'],
    onChainVerificationFetchedAt: now - 2_000,
    onChainVerificationStatus: { sameCount: 0, diffCount: 5, pointsMultiplierBps: 0 },
  }
  const cleanVerdict = {
    onChainDiffServices: [],
    onChainVerificationFetchedAt: now - 1_000,
    onChainVerificationStatus: { sameCount: 0, diffCount: 0, pointsMultiplierBps: 10_000 },
  }
  const { discovered, seller, trust } = discoveringProxy()
  discovered(chainScored(announcedSeller(1_000, {}), { onChainAgentId: 8, ...diffVerdict }))
  assert.equal(trust(), 0)

  discovered(chainScored(announcedSeller(2_000, { sellerContract: contract }), { onChainAgentId: 7, ...cleanVerdict }))
  discovered(chainScored(announcedSeller(3_000, {}), { onChainAgentId: 8, ...diffVerdict }))
  assert.equal(seller().onChainAgentId, 8)
  assert.equal(seller().onChainVerificationStatus?.pointsMultiplierBps, 0)
  assert.equal(hasLiveDiffVerdict(seller(), 'gpt-4o'), true)
  assert.equal(trust(), 0)
})

/** The fields of one verification read of an agent. */
function verdicts(pointsMultiplierBps: number, readAt: number, diff: string[] = []): Partial<PeerInfo> {
  return { onChainDiffServices: diff, onChainSameServices: pointsMultiplierBps > 10_000 ? ['gpt-4o'] : [], onChainVerificationFetchedAt: readAt,
    onChainVerificationStatus: { sameCount: pointsMultiplierBps > 10_000 ? 5 : 0, diffCount: diff.length, pointsMultiplierBps } }
}

test('a live DIFF penalty stays through every read of another agent id until it expires, also after a restart', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const contract = { sellerContract: 'c'.repeat(40) }
  const { discovered, seller, trust } = discoveringProxy()
  discovered(chainScored(announcedSeller(1_000, {}), { onChainAgentId: 8, ...verdicts(0, NOW, ['gpt-4o']) }))
  const reload = (peer: PeerInfo): PeerInfo[] => parsePersistedPeers(JSON.parse(JSON.stringify({ discoveredPeers: [persisted(peer)] })))
  const other = (): PeerInfo => chainScored(announcedSeller(2_000, contract), { onChainAgentId: 7, ...verdicts(10_000, Date.now()) })
  for (const age of [1_000, 60_000, VERIFICATION_STATUS_STALE_MAX_MS - 1]) {
    t.mock.timers.setTime(NOW + age)
    const restarted = discoveringProxy(reload(seller()))
    for (const proxy of [{ discovered, seller, trust }, restarted]) {
      proxy.discovered(other())
      assert.equal(proxy.seller().onChainAgentId, 7)
      assert.equal(proxy.trust(), 0, `after ${age} ms`)
      assert.equal(hasLiveDiffVerdict(proxy.seller(), 'gpt-4o'), true)
    }
  }
  t.mock.timers.setTime(NOW + VERIFICATION_STATUS_STALE_MAX_MS)
  discovered(other())
  assert.ok(trust()! > 0)
  assert.equal(hasLiveDiffVerdict(seller(), 'gpt-4o'), false)
  assert.equal(seller().onChainVerificationFetchedAt, Date.now())
})

test('the stricter of a kept penalty and the penalty of the new agent id applies', () => {
  const now = Date.now()
  for (const [kept, own] of [[5_000, 2_000], [2_000, 5_000]] as const) {
    const { discovered, seller } = discoveringProxy()
    discovered(chainScored(announcedSeller(1_000, {}), { onChainAgentId: 8, ...verdicts(kept, now - 2_000, ['gpt-4o']) }))
    discovered(chainScored(announcedSeller(2_000, {}), { onChainAgentId: 7, ...verdicts(own, now - 1_000, ['other-model']) }))
    assert.equal(seller().onChainVerificationStatus?.pointsMultiplierBps, 2_000)
    assert.deepEqual([...seller().onChainDiffServices!].sort(), ['gpt-4o', 'other-model'])
  }
})

test('a seller that moves to an agent id read earlier gets the verification bonus of that agent', () => {
  const now = Date.now()
  const { discovered, seller, trust } = discoveringProxy()
  discovered(chainScored(announcedSeller(1_000, {}), { onChainAgentId: 7, ...verdicts(10_000, now - 1_000) }))
  const shared = chainScored(announcedSeller(2_000, { sellerContract: 'c'.repeat(40) }), { onChainAgentId: 8, ...verdicts(12_000, now - 2_000) })
  discovered(shared)
  assert.equal(seller().onChainVerificationStatus?.pointsMultiplierBps, 12_000)
  assert.equal(trust(), shared.onChainReputationScore)
})

test('the read time of dropped verdicts goes with them when the agent id changes', () => {
  const { discovered, seller } = discoveringProxy()
  discovered(chainScored(announcedSeller(1_000, {}), { onChainAgentId: 7, ...verdicts(12_000, Date.now()) }))
  discovered(chainScored(announcedSeller(2_000, {}), { onChainAgentId: 8 }))
  for (const field of ['onChainDiffServices', 'onChainSameServices', 'onChainVerificationStatus', 'onChainVerificationFetchedAt'] as const) {
    assert.equal(seller()[field], undefined, field)
  }
})

test('a DIFF verdict read on the current agent keeps its own expiry and survives a return to an earlier agent', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const contractA = { sellerContract: 'a'.repeat(40) }
  const contractB = { sellerContract: 'b'.repeat(40) }
  const reload = (peer: PeerInfo): PeerInfo[] => parsePersistedPeers(JSON.parse(JSON.stringify({ discoveredPeers: [persisted(peer)] })))

  // Staying on the new agent past the previous agent's expiry keeps the new agent's own DIFF verdict.
  const first = discoveringProxy()
  first.discovered(chainScored(announcedSeller(1_000, contractB), { onChainAgentId: 7, ...verdicts(9_600, NOW, ['model-a']) }))
  const freshReadAt = NOW + VERIFICATION_STATUS_STALE_MAX_MS - 5_000
  t.mock.timers.setTime(freshReadAt)
  first.discovered(chainScored(announcedSeller(2_000, contractA), { onChainAgentId: 8, ...verdicts(0, freshReadAt, ['gpt-4o']) }))
  t.mock.timers.setTime(NOW + VERIFICATION_STATUS_STALE_MAX_MS)
  assert.equal(hasLiveDiffVerdict(first.seller(), 'gpt-4o'), true)
  const [reloaded] = reload(first.seller())
  assert.equal(reloaded?.onChainReputationScore, 0)
  assert.equal(hasLiveDiffVerdict(reloaded, 'gpt-4o'), true)
  first.discovered(announcedSeller(3_000, contractA))
  assert.equal(first.trust(), 0)
  assert.equal(hasLiveDiffVerdict(first.seller(), 'gpt-4o'), true)

  // Returning to an earlier agent whose own verdicts cleared keeps a live DIFF verdict read on the other agent.
  t.mock.timers.setTime(NOW)
  const second = discoveringProxy()
  second.discovered(chainScored(announcedSeller(1_000, contractA), { onChainAgentId: 8, ...verdicts(0, NOW, ['gpt-4o']) }))
  t.mock.timers.setTime(NOW + 60_000)
  second.discovered(chainScored(announcedSeller(2_000, contractB), { onChainAgentId: 7, ...verdicts(0, NOW + 60_000, ['gpt-4o']) }))
  t.mock.timers.setTime(NOW + 120_000)
  second.discovered(chainScored(announcedSeller(3_000, contractA), { onChainAgentId: 8, ...verdicts(10_000, NOW + 120_000) }))
  assert.equal(second.trust(), 0)
  assert.equal(hasLiveDiffVerdict(second.seller(), 'gpt-4o'), true)
})

test('returning to a previous agent without a fresh verification read does not keep another agent bonus or SAME verdicts', () => {
  const now = Date.now()
  const contractA = { sellerContract: 'a'.repeat(40) }
  const contractB = { sellerContract: 'b'.repeat(40) }
  const { discovered, seller, trust } = discoveringProxy()
  const initial = chainScored(announcedSeller(1_000, contractA), {
    onChainAgentId: 8,
    onChainDiffServices: ['model-a'],
    onChainSameServices: [],
    onChainVerificationStatus: { sameCount: 2, diffCount: 1, pointsMultiplierBps: 10_000 },
    onChainVerificationFetchedAt: now - 2_000,
  })
  discovered(initial)
  const baseline = trust()!

  discovered(chainScored(announcedSeller(2_000, contractB), {
    onChainAgentId: 7,
    onChainDiffServices: [],
    onChainSameServices: ['gpt-4o'],
    onChainVerificationStatus: { sameCount: 25, diffCount: 0, pointsMultiplierBps: 15_000 },
    onChainVerificationFetchedAt: now - 1_000,
  }))
  discovered(chainScored(announcedSeller(3_000, contractA), { onChainAgentId: 8 }))

  assert.equal(seller().onChainAgentId, 8)
  assert.notEqual(seller().onChainVerificationStatus?.pointsMultiplierBps, 15_000)
  assert.equal(hasLiveSameVerdict(seller(), 'gpt-4o', now), false)
  assert.equal(trust(), baseline)
})

test('the penalties of two earlier agent ids each run until their own read expires, also after a restart', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const minute = 60_000
  const { discovered, seller } = discoveringProxy()
  discovered(chainScored(announcedSeller(1_000, {}), { onChainAgentId: 7, ...verdicts(5_000, NOW, ['model-a']) }))
  t.mock.timers.setTime(NOW + 10 * minute)
  discovered(chainScored(announcedSeller(2_000, {}), { onChainAgentId: 8, ...verdicts(0, Date.now(), ['gpt-4o']) }))
  t.mock.timers.setTime(NOW + 11 * minute)
  discovered(chainScored(announcedSeller(3_000, {}), { onChainAgentId: 9, ...verdicts(12_000, Date.now()) }))

  const row = persisted(seller())
  for (const [at, multiplier, diff] of [
    [NOW + 14 * minute, 0, ['gpt-4o', 'model-a']],
    [NOW + 16 * minute, 0, ['gpt-4o']],
    [NOW + 25 * minute, 12_000, []],
  ] as const) {
    t.mock.timers.setTime(at)
    // A report without a chain read brings the parts up to date, and so does a restart.
    discovered(announcedSeller(3_000, {}))
    const [restored] = parsePersistedPeers(JSON.parse(JSON.stringify({ discoveredPeers: [{ ...row, lastSeen: at }] })))
    for (const peer of [seller(), restored!]) {
      assert.equal(peer.onChainVerificationStatus?.pointsMultiplierBps, multiplier)
      assert.deepEqual([...peer.onChainDiffServices ?? []].sort(), diff)
      assert.equal(hasLiveDiffVerdict(peer, 'gpt-4o'), diff.length > 0)
      assert.equal(hasLiveSameVerdict(peer, 'gpt-4o'), diff.length === 0)
      assert.equal(peer.onChainReputationScore === 0, multiplier === 0)
    }
  }
})

for (const [penalties, readings] of [
  ['of one of two agent ids', [[7, 0, verdicts(0, NOW, ['model-a'])], [8, 14, verdicts(10_000, NOW + 14 * 60_000, ['model-b'])]]],
  ['of its only agent id', [[7, 0, verdicts(0, NOW)]]],
] as const) test(`requests go to a cached seller again once the penalty ${penalties} expired, without a new report or a restart`, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const pricing = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }
  const services = ['model-a', 'model-b']
  const listing: Partial<PeerInfo> = {
    providerPricing: { openai: { defaults: pricing, services: Object.fromEntries(services.map((service) => [service, pricing])) } },
    providerServiceApiProtocols: { openai: { services: Object.fromEntries(services.map((service) => [service, ['openai-chat-completions' as const]])) } },
  }
  const fullScore = chainScored(announcedSeller(1_000, {}, listing)).onChainReputationScore!
  const proxy = makeBuyerProxyWithPeers([], [], permissiveRouter(), undefined, { ...priceAndTrustPreferences, minTrustScore: fullScore / 2 }) as any
  delete proxy._getPeers
  proxy._mergeStateFile = async () => true
  proxy._node.discoverPeers = async () => assert.fail('the cache is fresh')
  let sent = 0
  proxy._node.sendRequest = async (_peer: PeerInfo, request: { requestId: string }) => { sent += 1; return jsonResponse(request.requestId, 200, {}) }
  const served = async (model: string): Promise<boolean> => {
    sent = 0
    await invokeProxy(proxy, makeProxyRequest({ body: { model, messages: [] } }))
    return sent === 1
  }
  for (const [agentId, minute, read] of readings) {
    t.mock.timers.setTime(NOW + minute * 60_000)
    proxy._replacePeers([chainScored(announcedSeller(1_000 + minute, {}, listing), { onChainAgentId: agentId, ...read })])
  }
  proxy._cacheLastUpdatedAtMs = NOW + 14 * 60_000
  t.mock.timers.setTime(NOW + VERIFICATION_STATUS_STALE_MAX_MS - 1)
  assert.deepEqual([await served('model-a'), await served('model-b')], [false, false])
  t.mock.timers.setTime(NOW + VERIFICATION_STATUS_STALE_MAX_MS)
  assert.deepEqual([await served('model-a'), await served('model-b')], [true, readings.length === 1])
  // Readers of the saved state see the same.
  const [row] = proxy._peersStatePatch().discoveredPeers
  assert.equal(row.onChainReputationScore, fullScore)
  assert.deepEqual(row.onChainDiffServices ?? [], readings.length === 1 ? [] : ['model-b'])
})

test('an expired SAME verdict does not count again because a penalty of an earlier agent id is newer', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const { discovered, seller } = discoveringProxy()
  t.mock.timers.setTime(NOW + 600_000)
  discovered(chainScored(announcedSeller(1_000, {}), { onChainAgentId: 7, ...verdicts(5_000, NOW + 600_000 - 1, ['model-a']) }))
  discovered(chainScored(announcedSeller(2_000, {}), { onChainAgentId: 8, ...verdicts(12_000, NOW) }))
  assert.equal(hasLiveSameVerdict(seller(), 'gpt-4o'), true)
  t.mock.timers.setTime(NOW + VERIFICATION_STATUS_STALE_MAX_MS)
  discovered(announcedSeller(2_000, {}))
  assert.equal(hasLiveDiffVerdict(seller(), 'model-a'), true)
  assert.equal(hasLiveSameVerdict(seller(), 'gpt-4o'), false)
})

test('a live DIFF verdict on a service stays active after an intermediate announcement omits that service and the agent id changes', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const contractA = { sellerContract: 'a'.repeat(40) }
  const contractB = { sellerContract: 'b'.repeat(40) }
  const listing = (services: string[]) => ({
    providers: [{ provider: 'openai', services, defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, maxConcurrency: 10, currentLoad: 0 }],
  })

  // Case 1: penalty multiplier (9600 bps) with a DIFF service omitted on the next announcement before switching agent id.
  const first = discoveringProxy()
  first.discovered(chainScored(announcedSeller(1_000, { ...contractA, ...listing(['gpt-4o', 'model-b']) }), {
    onChainAgentId: 7,
    onChainDiffServices: ['gpt-4o'],
    onChainSameServices: ['model-b'],
    onChainVerificationStatus: { sameCount: 0, diffCount: 1, pointsMultiplierBps: 9_600 },
    onChainVerificationFetchedAt: NOW,
  }))
  t.mock.timers.setTime(NOW + 1_000)
  first.discovered(chainScored(announcedSeller(2_000, { ...contractA, ...listing(['model-b']) }), {
    onChainAgentId: 7,
    onChainDiffServices: [],
    onChainSameServices: ['model-b'],
    onChainVerificationStatus: { sameCount: 0, diffCount: 1, pointsMultiplierBps: 9_600 },
    onChainVerificationFetchedAt: NOW,
  }))
  t.mock.timers.setTime(NOW + 2_000)
  first.discovered(chainScored(announcedSeller(3_000, { ...contractB, ...listing(['gpt-4o']) }), {
    onChainAgentId: 8,
    onChainDiffServices: [],
    onChainSameServices: [],
    onChainVerificationStatus: { sameCount: 0, diffCount: 0, pointsMultiplierBps: 10_000 },
    onChainVerificationFetchedAt: NOW + 2_000,
  }))
  assert.equal(hasLiveDiffVerdict(first.seller(), 'gpt-4o'), true)

  // Case 2: neutral multiplier (10000 bps) with a DIFF service omitted before switching to a bonused agent id.
  t.mock.timers.setTime(NOW)
  const second = discoveringProxy()
  second.discovered(chainScored(announcedSeller(1_000, { ...contractA, ...listing(['gpt-4o', 'model-b']) }), {
    onChainAgentId: 7,
    onChainDiffServices: ['gpt-4o'],
    onChainSameServices: ['model-b'],
    onChainVerificationStatus: { sameCount: 2, diffCount: 1, pointsMultiplierBps: 10_000 },
    onChainVerificationFetchedAt: NOW,
  }))
  t.mock.timers.setTime(NOW + 1_000)
  second.discovered(chainScored(announcedSeller(2_000, { ...contractA, ...listing(['model-b']) }), {
    onChainAgentId: 7,
    onChainDiffServices: [],
    onChainSameServices: ['model-b'],
    onChainVerificationStatus: { sameCount: 2, diffCount: 1, pointsMultiplierBps: 10_000 },
    onChainVerificationFetchedAt: NOW,
  }))
  t.mock.timers.setTime(NOW + 2_000)
  second.discovered(chainScored(announcedSeller(3_000, { ...contractB, ...listing(['gpt-4o']) }), {
    onChainAgentId: 8,
    onChainDiffServices: [],
    onChainSameServices: ['gpt-4o'],
    onChainVerificationStatus: { sameCount: 25, diffCount: 0, pointsMultiplierBps: 15_000 },
    onChainVerificationFetchedAt: NOW + 2_000,
  }))
  assert.equal(hasLiveDiffVerdict(second.seller(), 'gpt-4o'), true)
  assert.equal(hasLiveSameVerdict(second.seller(), 'gpt-4o'), false)
  assert.notEqual(second.seller().onChainVerificationStatus?.pointsMultiplierBps, 15_000)
})

test('an outdated announcement with a fresh clean verification read does not revive an expired DIFF verdict', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const listing = { providers: [{ provider: 'openai', services: ['gpt-4o'], defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, maxConcurrency: 10, currentLoad: 0 }] }
  const { discovered, seller } = discoveringProxy()
  discovered(chainScored(announcedSeller(2_000, listing), {
    onChainAgentId: 7,
    onChainDiffServices: ['gpt-4o'],
    onChainSameServices: [],
    onChainVerificationStatus: { sameCount: 0, diffCount: 1, pointsMultiplierBps: 9_600 },
    onChainVerificationFetchedAt: NOW,
  }))
  const later = NOW + VERIFICATION_STATUS_STALE_MAX_MS + 5 * 60_000
  t.mock.timers.setTime(later)
  discovered(chainScored(announcedSeller(1_000, listing), {
    onChainAgentId: 7,
    onChainDiffServices: [],
    onChainSameServices: ['gpt-4o'],
    onChainVerificationStatus: { sameCount: 1, diffCount: 0, pointsMultiplierBps: 10_200 },
    onChainVerificationFetchedAt: later,
  }))
  assert.equal(hasLiveDiffVerdict(seller(), 'gpt-4o'), false)
})

/** What a seller announces when it offers `services`. */
const offers = (...services: string[]): Partial<NonNullable<PeerInfo['metadata']>> => ({
  providers: [{ provider: 'openai', services, defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, maxConcurrency: 10, currentLoad: 0 }],
})

test('a DIFF verdict on a service the seller stopped offering keeps the time of its own read, also after a restart', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const { discovered, seller } = discoveringProxy()
  discovered(chainScored(announcedSeller(1_000, offers('gpt-4o', 'model-b')), verdicts(10_000, NOW, ['gpt-4o'])))
  // Later reads cover only the other service, and find it fine; also one with an older announcement.
  for (const [minute, timestamp] of [[5, 2_000], [10, 1_500], [14, 3_000]] as const) {
    t.mock.timers.setTime(NOW + minute * 60_000)
    discovered(chainScored(announcedSeller(timestamp, offers('model-b')), { ...verdicts(10_200, Date.now()), onChainSameServices: ['model-b'] }))
    assert.equal(hasLiveDiffVerdict(seller(), 'gpt-4o'), true)
  }
  const row = persisted(seller())
  for (const [age, live] of [[VERIFICATION_STATUS_STALE_MAX_MS - 1, true], [VERIFICATION_STATUS_STALE_MAX_MS, false]] as const) {
    t.mock.timers.setTime(NOW + age)
    discovered(chainScored(announcedSeller(4_000, offers('model-b')), { ...verdicts(10_200, NOW + 14 * 60_000), onChainSameServices: ['model-b'] }))
    const [restored] = parsePersistedPeers(JSON.parse(JSON.stringify({ discoveredPeers: [{ ...row, lastSeen: Date.now() }] })))
    for (const peer of [seller(), restored!]) {
      assert.equal(hasLiveDiffVerdict(peer, 'gpt-4o'), live)
      assert.equal(peer.onChainVerificationStatus?.pointsMultiplierBps, 10_200)
    }
  }
})

test('a read that covers a service again clears its DIFF verdict', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const { discovered, seller } = discoveringProxy()
  discovered(chainScored(announcedSeller(1_000, offers('gpt-4o', 'model-b')), verdicts(10_000, NOW, ['gpt-4o'])))
  t.mock.timers.setTime(NOW + 60_000)
  discovered(chainScored(announcedSeller(2_000, offers('model-b')), verdicts(10_000, Date.now())))
  t.mock.timers.setTime(NOW + 120_000)
  discovered(chainScored(announcedSeller(3_000, offers(' GPT-4o ', 'model-b')), verdicts(12_000, Date.now())))
  assert.equal(hasLiveDiffVerdict(seller(), 'gpt-4o'), false)
  assert.equal(hasLiveSameVerdict(seller(), 'gpt-4o'), true)
  assert.equal(seller().onChainVerificationStatus?.pointsMultiplierBps, 12_000)
})

test('an earlier agent id with a DIFF verdict on a service it did not list suspends the bonus of the next one through every report', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const { discovered, seller } = discoveringProxy()
  discovered(chainScored(announcedSeller(1_000, offers('model-b')), { onChainAgentId: 7, ...verdicts(11_000, NOW),
    onChainVerificationStatus: { sameCount: 6, diffCount: 1, pointsMultiplierBps: 11_000 } }))
  assert.equal(seller().onChainVerificationStatus?.pointsMultiplierBps, 11_000)
  for (const [age, multiplier] of [[1_000, 10_000], [2_000, 10_000], [VERIFICATION_STATUS_STALE_MAX_MS - 1, 10_000], [VERIFICATION_STATUS_STALE_MAX_MS, 15_000]] as const) {
    t.mock.timers.setTime(NOW + age)
    discovered(chainScored(announcedSeller(2_000 + age, offers('gpt-4o')), { onChainAgentId: 8, ...verdicts(15_000, Date.now()) }))
    assert.equal(seller().onChainVerificationStatus?.pointsMultiplierBps, multiplier)
  }
})

for (const [change, before, after] of [
  ['stays on its agent id', [7, 8], 8],
  ['changes its agent id', [7], 8],
  ['gives up its agent id', [7], undefined],
] as const) {
  test(`a DIFF verdict survives a small step back of the clock when the seller ${change}`, (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW })
    const { discovered, seller, trust } = discoveringProxy()
    for (const [index, agentId] of before.entries()) {
      const strictest = index === before.length - 1
      discovered(chainScored(announcedSeller(1_000 + index, offers('gpt-4o', 'model-b')), { onChainAgentId: agentId, onChainStatsFetchedAt: NOW - 60_000, ...verdicts(strictest ? 0 : 9_600, strictest ? NOW : NOW - 60_000, [strictest ? 'gpt-4o' : 'model-b']) }))
    }
    t.mock.timers.setTime(NOW - 50)
    const next = announcedSeller(2_000, offers('gpt-4o', 'model-b'))
    if (after === undefined) discovered({ ...next, onChainStatsFetchedAt: Date.now(), onChainAgentId: undefined, onChainDiffServices: ['gpt-4o'], onChainVerificationFetchedAt: NOW })
    else if (before.length > 1) discovered(next)
    else discovered(chainScored(next, { onChainAgentId: after, ...verdicts(12_000, Date.now()) }))
    assert.equal(seller().onChainAgentId, after)
    assert.equal(hasLiveDiffVerdict(seller(), 'gpt-4o'), true)
    assert.equal(hasLiveSameVerdict(seller(), 'gpt-4o'), false)
    if (after !== undefined) assert.equal(trust(), 0)
    // A read from far ahead is a clock error, not a penalty to keep.
    t.mock.timers.setTime(NOW - 10 * 60_000)
    discovered(chainScored(announcedSeller(3_000, offers('gpt-4o', 'model-b')), { onChainAgentId: 9, ...verdicts(12_000, Date.now()) }))
    assert.equal(hasLiveDiffVerdict(seller(), 'gpt-4o'), false)
  })
}

/**
 * A node whose verification contract finds `gpt-4o` DIFF on agent 7 and SAME on agent 8. `enrich` returns the peers as
 * the node reports them; while `rpc.fails` it cannot read verdicts, and while
 * `rpc.ratesFail` only the rates behind the points multiplier are missing.
 */
function verifyingNode() {
  /** `gates`: what the next verdict reads wait for before they end. */
  const rpc = { fails: false, ratesFail: false, started: 0, gates: [] as Array<Promise<void> | undefined> }
  const node = new AntseedNode({ role: 'buyer' }) as any
  node._sellerAddressResolver = { resolveSellerAddress: async (_peerId: string, metadata?: PeerInfo['metadata']) => metadata!.sellerContract }
  node._trustSignalsClient = {
    readWithMisses: async (addresses: string[]) => ({
      signals: new Map(addresses.map((address) => [address, { ...goodSignals, agentId: address === agentContract(7).sellerContract ? 7 : 8 }])),
      unregistered: new Set<string>(),
    }),
  }
  node._verificationSignalsClient = {
    readServiceVerdicts: async (queries: Array<{ agentId: number; services: string[] }>) => {
      if (rpc.fails) throw new Error('RPC unavailable')
      rpc.started += 1
      await rpc.gates.shift()
      return new Map(queries.map(({ agentId, services }) => {
        const found = services.filter((service) => service === 'gpt-4o')
        const multiplier = (bps: number) => rpc.ratesFail ? null : bps
        return [agentId, agentId === 7
          ? { diff: found, same: [], agent: { sameCount: 0, diffCount: 1, pointsMultiplierBps: multiplier(9_600) } }
          : { diff: [], same: found, agent: { sameCount: 25, diffCount: 0, pointsMultiplierBps: multiplier(15_000) } }]
      }))
    },
  }
  const enrich = async (...peers: PeerInfo[]): Promise<PeerInfo[]> => {
    await node._enrichPeersWithOnChainStats(peers)
    return peers
  }
  return { rpc, enrich }
}
const agentContract = (agentId: number) => ({ sellerContract: String(agentId).repeat(40) })

test('a DIFF verdict of a read that ends after a later one of other services still counts until its own read expires, also after a restart', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const { rpc, enrich } = verifyingNode()
  const listing = (timestamp: number, ...services: string[]) => announcedSeller(timestamp, { ...agentContract(7), ...offers(...services) })
  const { discovered, seller } = discoveringProxy()
  const checkBoth = (diff: boolean) => {
    const [restored] = parsePersistedPeers(JSON.parse(JSON.stringify({ discoveredPeers: [{ ...persisted(seller()), lastSeen: Date.now() }] })))
    for (const peer of [seller(), restored!]) assert.equal(hasLiveDiffVerdict(peer, 'gpt-4o'), diff)
  }
  let release = (): void => {}
  rpc.gates = [new Promise<void>((resolve) => { release = resolve })]
  const older = enrich(listing(1_000, 'gpt-4o', 'model-b'))
  while (rpc.started === 0) await new Promise((resolve) => setImmediate(resolve))
  t.mock.timers.setTime(NOW + 1_000)
  discovered((await enrich(listing(2_000, 'model-b', 'model-c')))[0]!)
  checkBoth(false)
  release()
  discovered((await older)[0]!)
  checkBoth(true)

  // Another seller of the agent, new to this buyer, does not lose it either while the RPC fails.
  t.mock.timers.setTime(NOW + 2_000)
  rpc.fails = true
  const [again, unknown] = await enrich(listing(3_000, 'gpt-4o', 'model-b'), { ...listing(1_000, 'gpt-4o'), peerId: 'b'.repeat(40) as PeerInfo['peerId'] })
  assert.equal(hasLiveDiffVerdict(unknown!, 'gpt-4o'), true)
  discovered(again!)
  checkBoth(true)
  t.mock.timers.setTime(NOW + VERIFICATION_STATUS_STALE_MAX_MS)
  discovered(listing(3_000, 'gpt-4o', 'model-b'))
  checkBoth(false)
})

test('an earlier read of a service does not undo a later one, however many reads of other services came in between', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW + 10_000 })
  const read = (at: number, services: string[], diff: string[]) => chainScored(announcedSeller(1_000, offers('model-a', 'model-b')), { ...verdicts(10_000, NOW + at, diff), onChainVerificationServices: services })
  const reports = [read(1_000, ['model-a'], ['model-a']), read(2_000, ['model-a', 'model-b'], []), read(3_000, ['model-b'], ['model-b'])]
  for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
    const { discovered, seller } = discoveringProxy()
    for (const index of order) discovered(reports[index]!)
    assert.deepEqual(seller().onChainDiffServices, ['model-b'], `order ${order.join()}`)
  }
})

for (const kind of ['trust', 'verdict'] as const) {
  test(`a penalty found by a ${kind} read stays when a read that started before it ends last, also after a restart`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW })
    const node = new AntseedNode({ role: 'buyer' }) as any
    let release = (): void => {}
    const gates = [new Promise<void>((resolve) => { release = resolve })]
    let started = 0
    const isLater = async (): Promise<boolean> => { const index = started++; await gates[index]; return index > 0 }
    node._trustSignalsClient = { readWithMisses: async (addresses: string[]) => {
      const washFlagged = kind === 'trust' && await isLater()
      return { signals: new Map(addresses.map((address) => [address, { ...goodSignals, agentId: 7, washFlagged }])), unregistered: new Set<string>() }
    } }
    if (kind === 'verdict') node._verificationSignalsClient = { readServiceVerdicts: async () => new Map([[7, await isLater() ? { diff: ['gpt-4o'], same: [] } : { diff: [], same: ['gpt-4o'] }]]) }
    const enriched = async () => { const peer = announcedSeller(1_000, offers('gpt-4o')); await node._enrichPeersWithOnChainStats([peer]); return peer }

    const early = enriched()
    while (started === 0) await new Promise((resolve) => setImmediate(resolve))
    t.mock.timers.setTime(NOW + 1_000)
    const penalized = await enriched()
    const { discovered, seller } = discoveringProxy()
    discovered(penalized)
    release()
    // The early read as a slow identity check of the same seller could still report it, after the node's own reports.
    const stale = chainScored(announcedSeller(1_000, offers('gpt-4o')), { ...verdicts(12_000, NOW), onChainStatsFetchedAt: NOW })
    for (const report of [await early, await enriched(), stale]) {
      discovered(report)
      for (const peer of [seller(), reloaded(seller())[0]!]) {
        if (kind === 'trust') assert.equal(peer.onChainReputationScore, 0)
        else assert.deepEqual([hasLiveDiffVerdict(peer, 'gpt-4o'), hasLiveSameVerdict(peer, 'gpt-4o')], [true, false])
      }
    }
  })
}

test('a wash verdict confirmed by a read that otherwise failed scores the seller 0 at once, until a later complete read clears it', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  /** A node whose trust read answers with `rpc.answer`. */
  const chainNode = () => {
    const rpc = { answer: 'clean' as 'clean' | 'wash only' | 'nothing', reads: 0 }
    const node = new AntseedNode({ role: 'buyer' }) as any
    node._trustSignalsClient = { readWithMisses: async ([address]: string[]) => {
      rpc.reads += 1
      return { signals: new Map(rpc.answer === 'clean' ? [[address, { ...goodSignals, agentId: 7, washFlagged: false, washShareBps: 0 }]] : []), unregistered: new Set<string>(),
        ...(rpc.answer === 'wash only' ? { washOnly: new Map([[address, { washShareBps: 4_000 }]]) } : {}) }
    } }
    return { rpc, enriched: async () => { const peer = announcedSeller(1_000, {}); await node._enrichPeersWithOnChainStats([peer]); return peer } }
  }
  // A node that read the seller before, one that restarted, and a buyer that never saw the seller.
  for (const [nodeKnows, buyerKnows] of [[true, true], [false, true], [false, false]]) {
    t.mock.timers.setTime(NOW)
    const before = chainNode()
    const clean = await before.enriched()
    const { rpc, enriched } = nodeKnows ? before : chainNode()
    const live = discoveringProxy()
    if (buyerKnows) {
      live.discovered(clean)
      assert.ok(live.trust()! > 0)
    }
    t.mock.timers.setTime(NOW + 3 * 60_000)
    rpc.answer = 'wash only'
    live.discovered(await enriched())
    const restarted = discoveringProxy(reloaded(live.seller()))
    const reads = rpc.reads
    for (const { discovered, seller, trust } of [live, restarted]) {
      assert.deepEqual([trust(), seller().onChainWashFlagged, seller().onChainWashShareBps], [0, true, 4_000])
      assert.equal(seller().onChainStatsFetchedAt, buyerKnows ? NOW : undefined)
      // Neither the complete read from before, as a slow identity check can report it, nor a failed one clears it.
      rpc.answer = 'nothing'
      for (const late of [clean, announcedSeller(1_000, {}), await enriched()]) {
        discovered(late)
        assert.equal(trust(), 0)
      }
    }
    // Each pass still reads what is missing.
    assert.equal(rpc.reads, reads + 2)
    t.mock.timers.setTime(NOW + 4 * 60_000)
    rpc.answer = 'clean'
    const cleared = await enriched()
    for (const { discovered, seller, trust } of [live, restarted]) {
      discovered(cleared)
      assert.ok(trust()! > 0)
      assert.equal(seller().onChainWashFetchedAt, undefined)
    }
  }
})

test('a confirmed wash verdict scores a seller 0 when the second round trip of a read with other sellers fails, also after a restart', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  for (const missing of ['agent id', 'wash share', 'nothing: it has no agent id'] as const) {
    t.mock.timers.setTime(NOW)
    const node = new AntseedNode({ role: 'buyer' }) as any
    const client = new TrustSignalsClient({} as any, { sellerRegistry: '0x1', channels: '0x2', sellerPools: '0x3', usageAccounting: '0x4', washTradingRegistry: '0x5' }) as any
    const rpc = { fails: false }
    const flagged = (seller: unknown): boolean => rpc.fails && String(seller).toLowerCase().endsWith('a'.repeat(40))
    client._read = async (requests: Array<{ method: string; args: unknown[] }>) => {
      if (rpc.fails && requests.some(({ method }) => method === 'getAgentStats')) throw new Error('HTTP 429')
      return requests.map(({ method, args: [seller] }) => {
        if (method === 'getAgentId') return flagged(seller) ? (missing === 'agent id' ? null : [missing === 'wash share' ? 7n : 0n]) : [8n]
        if (method === 'isProvenWashTrader') return [flagged(seller)]
        if (method === 'provenWashShareBps') return flagged(seller) && missing === 'wash share' ? null : [flagged(seller) ? 4_000n : 0n]
        if (method === 'getAgentStats') return [20n, 0n, 100_000_000n, 1n]
        return [method === 'currentEpoch' ? 22n : method.startsWith('total') ? 10_000n : 300n]
      })
    }
    node._trustSignalsClient = client
    const live = makeBuyerProxyWithPeers([], [], permissiveRouter()) as any
    live._mergeStateFile = async () => true
    const report = async (): Promise<PeerInfo[]> => {
      const peers = [announcedSeller(1_000, {}), { ...announcedSeller(1_000, {}), peerId: 'b'.repeat(40) as PeerInfo['peerId'] }].map((peer) => ({ ...peer, lastSeen: Date.now() }))
      await node._enrichPeersWithOnChainStats(peers)
      live._replacePeers(peers)
      return peers
    }
    await report()
    const [, { onChainReputationScore: clean }] = live._cachedPeers
    assert.ok(clean > 0)
    t.mock.timers.setTime(NOW + 121_000)
    rpc.fails = true
    const reported = await report()
    const { proxy } = await restartedFrom(...live._cachedPeers)
    for (const [first, second] of [reported, live._cachedPeers, proxy._cachedPeers]) {
      assert.deepEqual([first.onChainWashFlagged, first.onChainReputationScore, second.onChainWashFlagged, second.onChainReputationScore], [true, 0, false, clean], missing)
    }
  }
})

/** A buyer proxy started from the state file of another one that knew `peers`. */
const restartedFrom = (...peers: PeerInfo[]) => startedWith(peers.map(persisted))

/** A buyer proxy started from a state file with the sellers in `rows`. */
async function startedWith(rows: Array<Record<string, any>>) {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-restart-'))
  try {
    await writeFile(join(dir, 'buyer.state.json'), JSON.stringify({ discoveredPeers: rows }))
    const proxy = new BuyerProxy({ port: 0, dataDir: dir, node: { router: permissiveRouter(), on: () => {} } as any }) as any
    proxy._mergeStateFile = async () => true
    await proxy._hydratePeersFromStateFile()
    return { proxy, discovered: (peer: PeerInfo): void => { proxy._replacePeers([peer]) }, seller: (): PeerInfo => proxy._cachedPeers[0] }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('what a buyer reads after a restart counts over what it saved before', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const claims = { verifications: portfolioClaim, ...offers('gpt-4o') }
  const saved = chainScored(announcedSeller(1_000, claims, verifiedIdentity(NOW)), verdicts(12_000, NOW))
  t.mock.timers.setTime(NOW + 1_000)
  const { discovered, seller } = await restartedFrom({ ...saved, lastSeen: Date.now() })
  assert.ok(seller().onChainReputationScore! > 0)

  const node = new AntseedNode({ role: 'buyer' }) as any
  let fails = false
  node._trustSignalsClient = { readWithMisses: async ([address]: string[]) => {
    if (fails) throw new Error('RPC unavailable')
    return { signals: new Map(), unregistered: new Set<string>(), washOnly: new Map([[address, {}]]) }
  } }
  const enriched = async () => { const peer = announcedSeller(1_000, claims); await node._enrichPeersWithOnChainStats([peer]); return peer }
  // The first read confirms the verdict; every later one fails.
  for (const later of [0, 100, 60 * 60_000]) {
    t.mock.timers.setTime(NOW + 1_000 + later)
    discovered(await enriched())
    fails = true
    assert.deepEqual([seller().onChainWashFlagged, seller().onChainReputationScore], [true, 0], `${later} ms later`)
  }
  t.mock.timers.setTime(NOW + 1_000)

  // The other way round, a clean complete read ends a wash verdict saved before, whichever kind of read confirmed it.
  for (const times of [{ onChainStatsFetchedAt: NOW }, { onChainStatsFetchedAt: NOW - 60_000, onChainWashFetchedAt: NOW }]) {
    const cleared = await restartedFrom({ ...chainScored(announcedSeller(1_000, claims), { onChainWashFlagged: true, ...times }), lastSeen: Date.now() })
    assert.equal(cleared.seller().onChainReputationScore, 0)
    cleared.discovered(chainScored(announcedSeller(1_000, claims), { onChainStatsFetchedAt: Date.now() }))
    assert.equal(cleared.seller().onChainWashFlagged, false)
    assert.ok(cleared.seller().onChainReputationScore! > 0)
  }

  // The same for a DIFF verdict and a failed proof check.
  const other = await restartedFrom({ ...saved, lastSeen: Date.now() })
  other.discovered(announcedSeller(1_000, claims, { onChainAgentId: 7, ...verdicts(9_000, NOW + 1_000, ['gpt-4o']), ...failedIdentity(NOW + 1_000) }))
  assert.equal(hasLiveDiffVerdict(other.seller(), 'gpt-4o'), true)
  assert.equal(other.seller().verificationResults?.verified, false)
  assert.equal(other.seller().trust?.identity, null)

  // Within one run an older read that arrives late still changes nothing.
  discovered(chainScored(announcedSeller(1_000, claims), { onChainStatsFetchedAt: NOW + 500 }))
  assert.equal(seller().onChainReputationScore, 0)
})

for (const restarted of [true, false]) {
  test(`a chain read dated too far ahead does not hold back a clean read after a wash verdict once the clock comes near it (${restarted ? 'saved before a restart' : 'in one run'})`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW + 600_000 })
    const saved = chainScored(announcedSeller(1_000, {}))
    const clean = saved.onChainReputationScore!
    const running = discoveringProxy()
    running.discovered(saved)
    t.mock.timers.setTime(NOW)
    const { discovered, seller } = restarted ? await restartedFrom({ ...running.seller(), lastSeen: NOW }) : running
    // What was known still counts until the chain answers.
    assert.equal(seller().onChainReputationScore, clean)
    discovered(announcedSeller(1_000, {}, { onChainWashFlagged: true, onChainWashFetchedAt: NOW, onChainReputationScore: 0 }))
    assert.equal(seller().onChainReputationScore, 0)
    t.mock.timers.setTime(NOW + 301_000)
    discovered(chainScored(announcedSeller(1_000, {})))
    assert.deepEqual([seller().onChainReputationScore, seller().onChainStatsFetchedAt], [clean, NOW + 301_000])

    const again = await restartedFrom({ ...seller(), lastSeen: Date.now() })
    t.mock.timers.setTime(NOW + 605_000)
    // The chain does not answer.
    again.discovered(announcedSeller(1_000, {}))
    assert.equal(again.seller().onChainReputationScore, clean)
  })
}

test('a wash verdict, an identity proof and an announcement saved with a time too far ahead do not hold back later ones once the clock comes near it', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const claims = { verifications: portfolioClaim }
  const later = NOW + 600_000
  const saved = chainScored(announcedSeller(later, { ...claims, sellerContract: 'c'.repeat(40) }, verifiedIdentity(later)), { onChainWashFlagged: true, onChainWashFetchedAt: later })
  const { discovered, seller } = await restartedFrom({ ...saved, lastSeen: NOW })
  assert.equal(seller().onChainReputationScore, 0)
  t.mock.timers.setTime(NOW + 301_000)
  discovered(chainScored(announcedSeller(NOW + 300_000, { ...claims, sellerContract: 'd'.repeat(40) }, failedIdentity(NOW + 301_000))))
  assert.equal(seller().metadata?.sellerContract, 'd'.repeat(40))
  assert.equal(seller().onChainWashFlagged, false)
  t.mock.timers.setTime(later)
  assert.equal(seller().verificationResults?.verified, false)

  // The same address: only the time of the verdict could hold the read back.
  t.mock.timers.setTime(NOW)
  const same = await restartedFrom({ ...chainScored(announcedSeller(1_000, {}), { onChainWashFlagged: true, onChainStatsFetchedAt: NOW - 60_000, onChainWashFetchedAt: later }), lastSeen: NOW })
  t.mock.timers.setTime(NOW + 301_000)
  same.discovered(chainScored(announcedSeller(1_000, {})))
  assert.equal(same.seller().onChainWashFlagged, false)
})

test('a saved seller with deeply nested evidence or without readable prices does not cost the other saved sellers', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const row = persisted({ ...chainScored(announcedSeller(1_000, { verifications: portfolioClaim }, verifiedIdentity(NOW - 1_000)), verdicts(9_000, NOW, ['gpt-4o'])), lastSeen: NOW })
  const other = { ...persisted({ ...chainScored(announcedSeller(1_000, {})), lastSeen: NOW }), peerId: 'b'.repeat(40) }
  let nested: unknown = 1
  for (let depth = 0; depth < 4_000; depth += 1) nested = [nested]
  const { identityHistory } = row.verificationResults
  const deep = { ...row, verificationResults: { ...row.verificationResults, identityHistory: { ...identityHistory, identities: [{ ...identityHistory.identities[0], projects: nested }] } } }
  // Also as an older version saved it, without the verdicts by agent id.
  const unpriced = [null, 'free', { services: null }, { services: { 'gpt-4o': null } }].flatMap((entry) =>
    [row, { ...row, onChainAgentVerdicts: null }].map((saved) => ({ ...saved, providerPricing: { model: entry } })))
  for (const broken of [deep, ...unpriced]) {
    const { proxy, discovered, seller } = await startedWith([broken, other])
    assert.equal(proxy._cachedPeers.length, 2)
    assert.equal(hasLiveDiffVerdict(seller(), 'gpt-4o'), true)
    assert.equal(seller().trust!.freeModels, null)
    discovered(announcedSeller(2_000, { verifications: portfolioClaim }))
    assert.equal(proxy._peersStatePatch().discoveredPeers.length, 2)
  }
})

test('a saved seller with identity evidence of the wrong type does not cost the other saved sellers', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const claims = { verifications: portfolioClaim }
  const { verificationResults } = verifiedIdentity(NOW - 1_000)
  const [history] = verificationResults!.identityHistory!.identities
  const other = { ...chainScored(announcedSeller(1_000, {})), peerId: 'b'.repeat(40) as PeerInfo['peerId'], lastSeen: NOW }
  const odd = { toString: 1 }
  for (const identity of [{ ...history, identityId: odd }, { ...history, createdAtMs: odd }, { ...history, projects: [{ ...history!.projects![0], createdAtMs: odd }] }]) {
    const saved = { ...chainScored(announcedSeller(1_000, claims)), lastSeen: NOW,
      verificationResults: { ...verificationResults!, identityHistory: { version: 1, identities: [identity] } } as unknown as PeerInfo['verificationResults'] }
    const { proxy, seller, discovered } = await restartedFrom(saved, other)
    assert.equal(proxy._cachedPeers.length, 2)
    assert.ok(!(seller().trust?.identity?.score))
    // The proof check itself is fine.
    assert.equal(seller().verificationResults?.github[0]?.verified, true)
    discovered(chainScored(announcedSeller(1_000, claims, verifiedIdentity(NOW))))
    assert.ok(seller().trust!.identity!.score > 0)
  }
})

test('a saved proof check that names no peer or another one does not displace the good one', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const good = domainChecked(NOW - 2_000, { 'dns-txt': true }).verificationResults!
  const github = verifiedIdentity(NOW - 2_000).verificationResults!.github
  const both = { verifications: { ...domainClaim().verifications, ...portfolioClaim } }
  for (const peerId of [undefined, null, 7, 'b'.repeat(40)]) {
    const row = persisted(chainScored(announcedSeller(1_000, both, { verificationResults: { ...good, github } })))
    row.verificationResults.domains.push({ ...good.domains[0], peerId, checkedAtMs: NOW - 1_000 })
    row.verificationResults.github.push({ ...github[0], peerId, verified: false, checkedAtMs: NOW - 1_000 })
    const { discovered, seller } = discoveringProxy(parsePersistedPeers(JSON.parse(JSON.stringify({ discoveredPeers: [{ ...row, lastSeen: NOW }] }))))
    const points = seller().trust!.identity!.score
    assert.ok(points > 0)
    // The seller withdraws one identity, which merges the checks of the other.
    discovered(announcedSeller(2_000, domainClaim()))
    for (const peer of [seller(), reloaded(seller())[0]!]) {
      assert.equal(peer.trust?.identity?.score, points, String(peerId))
      assert.equal(peer.verificationResults!.domains[0]!.peerId, 'a'.repeat(40))
    }
    discovered(announcedSeller(3_000, { verifications: portfolioClaim }))
    assert.equal(seller().verificationResults, undefined)
  }
})

test('a wash verdict of a seller contract does not count once the seller retires that contract', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const { discovered, seller, trust } = discoveringProxy()
  const contract = { sellerContract: 'c'.repeat(40) }
  const flagged = { ...announcedSeller(1_000, contract), onChainWashFlagged: true, onChainWashFetchedAt: NOW, onChainReputationScore: 0 }
  discovered(flagged)
  assert.equal(trust(), 0)
  discovered(chainScored(announcedSeller(2_000, {})))
  assert.ok(trust()! > 0)
  discovered(flagged)
  assert.ok(trust()! > 0)
  assert.equal(seller().onChainWashFlagged, false)
})

test('a seller reported for the first time gets no bonus from before the DIFF verdict it comes with', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const listing = announcedSeller(1_000, offers('gpt-4o', 'model-b'))
  const plain = chainScored(listing).onChainReputationScore!
  const status = { sameCount: 24, diffCount: 1, pointsMultiplierBps: 15_000 }
  const report = chainScored(listing, { onChainDiffServices: ['gpt-4o'], onChainSameServices: [], onChainVerificationStatus: status, onChainVerificationFetchedAt: NOW,
    onChainAgentVerdicts: [{ agentId: 7, fetchedAt: NOW, multiplierFetchedAt: NOW - 60_000, status, services: [{ service: 'gpt-4o', fetchedAt: NOW, verdict: 'diff' }, { service: 'model-b', fetchedAt: NOW }] }] })
  assert.ok(report.onChainReputationScore! > plain)
  const { discovered, seller } = discoveringProxy()
  for (const _ of ['first', 'again']) {
    discovered(report)
    assert.equal(seller().onChainVerificationStatus?.pointsMultiplierBps, 10_000)
    assert.equal(seller().onChainReputationScore, plain)
    assert.equal(hasLiveDiffVerdict(seller(), 'gpt-4o'), true)
  }
})

test('proof checks saved with entries that cannot be read keep the others, and do not stop an update of the sellers', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const good = domainChecked(NOW - 2_000, { 'dns-txt': true }).verificationResults!
  const claims = domainClaim()
  const row = persisted(chainScored(announcedSeller(1_000, claims, { verificationResults: good })))
  const other = { ...chainScored(announcedSeller(2_000, {})), peerId: 'b'.repeat(40) as PeerInfo['peerId'] }
  const [domain] = good.domains
  const history = good.identityHistory!
  const broken: Array<[Record<string, unknown>, boolean]> = [
    [{ ...good, domains: [null, { domain: 123 }, domain], github: [null], identityHistory: { version: 1, identities: [null, ...history.identities] } }, true],
    [{ ...good, domains: [{ ...domain, attempts: [null, { method: 'other' }, ...domain!.attempts] }], github: [{ username: 1 }, 'portfolio'] }, true],
    [{ ...good, domains: [{ ...domain, attempts: 'none' }], github: undefined }, true],
    [{ ...good, identityHistory: { version: 1, identities: [null] } }, false],
    [{ ...good, identityHistory: { version: 1, identities: 'none' } }, false],
    [{ verified: true, checkedAtMs: NOW - 2_000, domains: 'none', github: {} }, false],
    [{ domains: [null], github: [null] }, false],
  ]
  for (const [verificationResults, proven] of broken) {
    const saved = { ...row, verificationResults, verifications: { ...claims.verifications, github: [null], domains: [null, ...claims.verifications.domains] } }
    const [restored] = parsePersistedPeers(JSON.parse(JSON.stringify({ discoveredPeers: [{ ...saved, lastSeen: NOW }] })))
    // Also a seller that got into the list with such an entry.
    for (const known of [restored!, { ...restored!, verificationResults: verificationResults as unknown as PeerInfo['verificationResults'] }]) {
      // Without one of its lists, a result scores only once it is merged.
      const { domains, github } = verificationResults as { domains?: unknown; github?: unknown }
      if (known === restored) assert.equal((known.trust?.identity?.score ?? 0) > 0, proven && Array.isArray(domains) && Array.isArray(github))
      const proxy = makeBuyerProxyWithPeers([], [], permissiveRouter()) as any
      proxy._mergeStateFile = async () => true
      proxy._cachedPeers = [known]
      // The seller widens its claims, which looks at the known checks only.
      proxy._replacePeers([announcedSeller(2_000, { verifications: { ...claims.verifications, github: [{ username: 'portfolio', repository: 'proof' }] } }), other])
      assert.equal(proxy._cachedPeers.length, 2)
      assert.equal((proxy._cachedPeers[0].trust?.identity?.score ?? 0) > 0, proven)
      proxy._replacePeers([announcedSeller(3_000, claims, domainChecked(NOW - 1_000, { 'dns-txt': true })), other])
      const [seller, next] = proxy._cachedPeers
      assert.deepEqual([seller.verificationResults.verified, seller.verificationResults.checkedAtMs, seller.verificationResults.domains.length], [true, NOW - 1_000, 1])
      assert.ok(seller.trust.identity.score > 0)
      assert.equal(next.peerId, other.peerId)
    }
  }
})

test('a verification bonus read before the clock was set back does not count, also after a restart', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const { discovered, seller } = discoveringProxy()
  const plain = chainScored(announcedSeller(1_000, {})).onChainReputationScore
  discovered(chainScored(announcedSeller(1_000, {}), verdicts(15_000, NOW)))
  const row = persisted(seller())
  assert.ok(row.onChainReputationScore > plain!)
  for (const [ahead, counts] of [[4 * 60_000, true], [44 * 60_000, false]] as const) {
    t.mock.timers.setTime(NOW - ahead)
    // The cached seller, and one loaded from the state saved before, also by a buyer that kept no times per service.
    for (const saved of [row, { ...row, onChainAgentVerdicts: null }]) {
      const [restored] = parsePersistedPeers(JSON.parse(JSON.stringify({ discoveredPeers: [saved] })))
      for (const peer of [persisted(seller()), restored!]) {
        assert.equal(peer.onChainReputationScore === plain, !counts)
        assert.equal(hasLiveSameVerdict(peer, 'gpt-4o'), counts)
      }
    }
  }
})

for (const scenario of ['the seller itself', 'the seller itself, after a restart', 'another seller of the same agent id'] as const) {
  test(`a failed verdict read keeps a live DIFF verdict when the last read was of other services, of ${scenario}`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW })
    const { rpc, enrich } = verifyingNode()
    const listing = (timestamp: number, agentId: number, service: string) => announcedSeller(timestamp, { ...agentContract(agentId), ...offers(service) })
    let buyer = discoveringProxy()
    const report = async (peer: PeerInfo) => buyer.discovered((await enrich(peer))[0]!)
    const isDiff = () => assert.deepEqual([hasLiveDiffVerdict(buyer.seller(), 'gpt-4o'), hasLiveSameVerdict(buyer.seller(), 'gpt-4o')], [true, false])

    await report(listing(1_000, 7, 'gpt-4o'))
    isDiff()
    let after = enrich
    if (scenario === 'the seller itself, after a restart') {
      buyer = discoveringProxy(parsePersistedPeers(JSON.parse(JSON.stringify({ discoveredPeers: [persisted(buyer.seller())] }))))
      const restarted = verifyingNode()
      after = async (...peers) => {
        restarted.rpc.fails = rpc.fails
        return restarted.enrich(...peers)
      }
      isDiff()
    }
    const next = async (peer: PeerInfo) => buyer.discovered((await after(peer))[0]!)

    // Past the time a cached read answers without a new one.
    t.mock.timers.setTime(NOW + 180_000)
    if (scenario === 'another seller of the same agent id') await enrich({ ...listing(1_500, 7, 'model-b'), peerId: 'b'.repeat(40) as PeerInfo['peerId'] })
    else await next(listing(2_000, 7, 'model-b'))
    isDiff()

    t.mock.timers.setTime(NOW + 181_000)
    rpc.fails = true
    await next(listing(3_000, 7, 'gpt-4o'))
    isDiff()

    t.mock.timers.setTime(NOW + 182_000)
    rpc.fails = false
    await next(listing(4_000, 8, 'gpt-4o'))
    isDiff()
    assert.equal(buyer.seller().onChainVerificationStatus?.pointsMultiplierBps, 9_600)
  })
}

const failedIdentity = (at: number): Partial<PeerInfo> => {
  const { verificationResults } = verifiedIdentity(at)
  return { verificationResults: { ...verificationResults!, verified: false, github: verificationResults!.github!.map((check) => ({ ...check, verified: false })) } }
}

for (const [found, latest, holds] of [
  ['DIFF verdict', () => verdicts(0, NOW, ['gpt-4o']), (peer) => hasLiveDiffVerdict(peer, 'gpt-4o') && peer.onChainReputationScore === 0],
  ['wash trading flag', () => ({ onChainWashFlagged: true }), (peer) => peer.onChainWashFlagged === true && peer.onChainReputationScore === 0],
  ['failed proof check', () => failedIdentity(NOW), (peer) => peer.trust?.identity === null],
] as Array<[string, () => Partial<PeerInfo>, (peer: PeerInfo) => boolean]>) {
  test(`an older report does not undo a ${found} after a small step back of the clock`, (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW })
    const listing = { ...offers('gpt-4o'), verifications: portfolioClaim }
    const clean = (at: number) => chainScored(announcedSeller(2_000, listing), { onChainStatsFetchedAt: at, ...verdicts(12_000, at), ...verifiedIdentity(at) })
    const { discovered, seller } = discoveringProxy()
    discovered(chainScored(announcedSeller(2_000, listing), latest()))
    assert.equal(holds(seller()), true)
    t.mock.timers.setTime(NOW - 50)
    discovered(clean(NOW - 60_000))
    assert.equal(holds(seller()), true)
    // A known time further ahead is a clock error, and does not hold back what is found now.
    t.mock.timers.setTime(NOW - 10 * 60_000)
    discovered(clean(Date.now()))
    assert.equal(holds(seller()), false)
  })
}

test('a failed verdict read of an unknown seller still applies what the last read found on its agent id, and requests go to the honest seller', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const { rpc, enrich } = verifyingNode()
  const proxy = makeBuyerProxyWithPeers([], [], permissiveRouter(), undefined, priceAndTrustPreferences) as any
  proxy._mergeStateFile = async () => true
  proxy._getPeers = async () => proxy._cachedPeers
  const sent: string[] = []
  proxy._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    sent.push(peer.peerId[0]!)
    return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{}') }
  }
  const listed = (seed: string, agentId: number, price: number, ...services: string[]): PeerInfo => {
    const pricing = { inputUsdPerMillion: price, outputUsdPerMillion: price }
    return { ...announcedSeller(1_000, { ...agentContract(agentId), ...offers(...services) }), peerId: seed.repeat(40) as PeerInfo['peerId'],
      providerPricing: { openai: { defaults: pricing, services: Object.fromEntries(services.map((service) => [service, pricing])) } },
      providerServiceApiProtocols: { openai: { services: Object.fromEntries(services.map((service) => [service, ['openai-chat-completions' as const]])) } } }
  }
  const known = (seed: string): PeerInfo => proxy._cachedPeers.find((peer: PeerInfo) => peer.peerId[0] === seed)
  const request = async (): Promise<string[]> => {
    sent.length = 0
    assert.equal((await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-4o', messages: [] } }))).statusCode, 200)
    return [...sent]
  }

  proxy._replacePeers(await enrich(listed('a', 7, 2, 'gpt-4o'), listed('b', 8, 3, 'gpt-4o')))
  assert.deepEqual(await request(), ['b'])

  t.mock.timers.setTime(NOW + 180_000)
  rpc.fails = true
  // The third and fourth seller are cheaper and new to this buyer.
  proxy._replacePeers(await enrich(listed('a', 7, 2, 'gpt-4o'), listed('b', 8, 3, 'gpt-4o'), listed('c', 7, 1, 'gpt-4o', 'extra-model'), listed('d', 7, 1, 'extra-model')))
  assert.deepEqual(await request(), ['b'])
  for (const seed of ['a', 'c']) assert.equal(hasLiveDiffVerdict(known(seed), 'gpt-4o'), true)
  assert.equal(hasLiveDiffVerdict(known('c'), 'extra-model') || hasLiveSameVerdict(known('c'), 'extra-model'), false)
  for (const seed of ['a', 'c', 'd']) assert.equal(known(seed).onChainVerificationStatus?.pointsMultiplierBps, 9_600)

  // The next good read covers everything, and nothing of the partial one is left.
  t.mock.timers.setTime(NOW + 360_000)
  rpc.fails = false
  proxy._replacePeers(await enrich(listed('c', 7, 1, 'gpt-4o', 'extra-model')))
  assert.equal(hasLiveDiffVerdict(known('c'), 'gpt-4o'), true)
  assert.equal('onChainVerificationServices' in known('c'), false)
})

test('a verdict read that covered only some services of a seller clears no DIFF verdict on the others, and its coverage is not kept', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const { discovered, seller } = discoveringProxy()
  const listing = offers('gpt-4o', 'model-b')
  discovered(chainScored(announcedSeller(1_000, listing), verdicts(10_000, NOW, ['gpt-4o', 'model-b'])))
  t.mock.timers.setTime(NOW + 60_000)
  discovered(chainScored(announcedSeller(2_000, listing), { ...verdicts(10_000, Date.now()), onChainVerificationServices: ['model-b'] }))
  assert.deepEqual([hasLiveDiffVerdict(seller(), 'gpt-4o'), hasLiveDiffVerdict(seller(), 'model-b')], [true, false])
  assert.equal('onChainVerificationServices' in seller(), false)
  // The next read covers both.
  t.mock.timers.setTime(NOW + 120_000)
  discovered(chainScored(announcedSeller(3_000, listing), verdicts(10_000, Date.now())))
  assert.equal(hasLiveDiffVerdict(seller(), 'gpt-4o'), false)
})

test('after a small step back of the clock a new finding counts once the clock has passed the last one', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const { discovered, seller, trust } = discoveringProxy()
  discovered(chainScored(announcedSeller(1_000, offers('gpt-4o')), verdicts(12_000, NOW)))
  for (const [time, counts] of [[NOW - 60_000, false], [NOW, true]] as const) {
    t.mock.timers.setTime(time)
    discovered(chainScored(announcedSeller(2_000, offers('gpt-4o')), { onChainWashFlagged: true, ...verdicts(0, time, ['gpt-4o']) }))
    assert.equal(seller().onChainWashFlagged, counts)
    assert.equal(hasLiveDiffVerdict(seller(), 'gpt-4o'), counts)
    assert.equal(trust() === 0, counts)
  }
})

test('a live DIFF verdict outlives a read of its agent id that expires first', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const row = { ...persisted(chainScored(announcedSeller(1_000, offers('gpt-4o')))), lastSeen: NOW,
    // The clock stepped back between the two reads.
    onChainAgentVerdicts: [{ agentId: 7, fetchedAt: NOW - VERIFICATION_STATUS_STALE_MAX_MS,
      services: [{ service: 'gpt-4o', fetchedAt: NOW - 60_000, verdict: 'diff' }, { service: 'model-b', fetchedAt: NOW - VERIFICATION_STATUS_STALE_MAX_MS, verdict: 'same' }],
      status: { sameCount: 5, diffCount: 0, pointsMultiplierBps: 12_000 } }] }
  const { discovered, seller } = discoveringProxy(parsePersistedPeers(JSON.parse(JSON.stringify({ discoveredPeers: [row] }))))
  const check = (multiplier: number | undefined) => {
    assert.equal(hasLiveDiffVerdict(seller(), 'gpt-4o'), true)
    assert.equal(hasLiveSameVerdict(seller(), 'gpt-4o') || hasLiveSameVerdict(seller(), 'model-b'), false)
    assert.equal(seller().onChainVerificationStatus?.pointsMultiplierBps, multiplier)
  }
  check(undefined)
  discovered(chainScored(announcedSeller(2_000, offers('gpt-4o')), { onChainAgentId: 8, ...verdicts(15_000, NOW) }))
  check(undefined)
})

test('an expired agent multiplier does not count again with a read that has none', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const { discovered, seller } = discoveringProxy()
  discovered(chainScored(announcedSeller(1_000, offers('gpt-4o')), verdicts(0, NOW)))
  for (const [age, multiplier] of [[60_000, 0], [60_000 + VERIFICATION_STATUS_STALE_MAX_MS, undefined]] as const) {
    t.mock.timers.setTime(NOW + age)
    discovered(chainScored(announcedSeller(1_000 + age, offers('gpt-4o')), { onChainDiffServices: [], onChainSameServices: [], onChainVerificationFetchedAt: Date.now() }))
    assert.equal(seller().onChainVerificationStatus?.pointsMultiplierBps, multiplier)
  }
})

/** `peer` as a buyer proxy knows it after a restart. */
function reloaded(peer: PeerInfo): PeerInfo[] {
  return parsePersistedPeers(JSON.parse(JSON.stringify({ discoveredPeers: [{ ...persisted(peer), lastSeen: Date.now() }] })))
}

for (const saved of ['its verdicts by agent id', 'one verdict read, as an older version saves it'] as const) {
  test(`a verification multiplier restored from ${saved} counts until it expires while the policy rates cannot be read`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW })
    const { rpc, enrich } = verifyingNode()
    // The seller offers no service with a DIFF verdict: only the multiplier cuts its score.
    const listing = () => announcedSeller(1_000, { ...agentContract(7), ...offers('model-b') })
    const before = discoveringProxy()
    before.discovered((await enrich(listing()))[0]!)
    const penalized = before.trust()!
    const row = { ...persisted(before.seller()), ...(saved.startsWith('one') ? { onChainAgentVerdicts: undefined } : {}) }

    const restarted = verifyingNode()
    restarted.rpc.ratesFail = true
    let proxy = discoveringProxy(parsePersistedPeers(JSON.parse(JSON.stringify({ discoveredPeers: [{ ...row, lastSeen: Date.now() }] }))))
    // Reads that find the verdicts but not the rates neither lift nor extend it, also over a second restart.
    for (const age of [60_000, 10 * 60_000, VERIFICATION_STATUS_STALE_MAX_MS - 1]) {
      t.mock.timers.setTime(NOW + age)
      proxy.discovered((await restarted.enrich(listing()))[0]!)
      assert.equal(proxy.seller().onChainVerificationStatus?.pointsMultiplierBps, 9_600, `after ${age} ms`)
      assert.ok(Math.abs(proxy.seller().trust!.verification!.multiplierBps - 9_600) < 1)
      proxy = discoveringProxy(reloaded(proxy.seller()))
      assert.equal(proxy.seller().onChainVerificationStatus?.pointsMultiplierBps, 9_600)
    }
    t.mock.timers.setTime(NOW + VERIFICATION_STATUS_STALE_MAX_MS)
    const [later] = reloaded(proxy.seller())
    proxy.discovered((await restarted.enrich(listing()))[0]!)
    for (const peer of [later!, proxy.seller()]) {
      assert.equal(peer.onChainVerificationStatus?.pointsMultiplierBps, null)
      assert.ok(peer.onChainReputationScore! > penalized)
    }
    // The rates answer again.
    restarted.rpc.ratesFail = false
    t.mock.timers.setTime(NOW + 2 * VERIFICATION_STATUS_STALE_MAX_MS)
    proxy.discovered((await restarted.enrich(listing()))[0]!)
    assert.equal(proxy.trust(), penalized)
    assert.equal(rpc.started, 1)
  })
}

test('requests see a multiplier end with its own read while a later one without the policy rates is live', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const { discovered, seller } = discoveringProxy()
  const proxy = makeBuyerProxyWithPeers([], [], permissiveRouter()) as any
  discovered(chainScored(announcedSeller(1_000, offers('gpt-4o')), { ...verdicts(0, NOW) }))
  t.mock.timers.setTime(NOW + 60_000)
  const unread = { sameCount: 0, diffCount: 0, pointsMultiplierBps: null }
  discovered(chainScored(announcedSeller(1_000, offers('gpt-4o')), { ...verdicts(10_000, NOW + 60_000), onChainVerificationStatus: unread }))
  proxy._cachedPeers = [seller()]
  assert.equal(proxy._currentPeers()[0].onChainReputationScore, 0)
  t.mock.timers.setTime(NOW + VERIFICATION_STATUS_STALE_MAX_MS)
  assert.ok(proxy._currentPeers()[0].onChainReputationScore > 0)
  assert.deepEqual(proxy._currentPeers()[0].onChainVerificationStatus, unread)
})

test('a bonus from before the policy rates failed ends when a later read finds a DIFF verdict on the agent', () => {
  const now = Date.now()
  const { discovered, seller } = discoveringProxy()
  const read = (at: number, fields: Partial<PeerInfo>) => chainScored(announcedSeller(1_000, offers('gpt-4o', 'model-b')), { ...fields, onChainVerificationFetchedAt: at })
  const unread = (diffCount: number) => ({ onChainVerificationStatus: { sameCount: 5, diffCount, pointsMultiplierBps: null } })
  discovered(read(now - 3_000, verdicts(12_000, 0)))
  discovered(read(now - 2_000, { ...verdicts(12_000, 0), ...unread(0) }))
  assert.equal(seller().onChainVerificationStatus?.pointsMultiplierBps, 12_000)
  discovered(read(now - 1_000, { ...verdicts(12_000, 0, ['model-b']), ...unread(1) }))
  assert.equal(seller().onChainVerificationStatus?.pointsMultiplierBps, 10_000)
})

for (const change of ['its agent id only', 'its seller contract and agent id'] as const) {
  test(`a DIFF verdict counts whether its read ends before or after the seller changes ${change}, also after a restart`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW })
    const old = (fields: Partial<PeerInfo> = {}) => chainScored(announcedSeller(1_000, { ...agentContract(7), ...offers('gpt-4o') }), { onChainAgentId: 7, onChainStatsFetchedAt: NOW, ...verdicts(0, NOW, ['gpt-4o']), ...fields })
    const moved = (at: number) => chainScored(announcedSeller(2_000, { ...agentContract(change.includes('contract') ? 8 : 7), ...offers('gpt-4o') }),
      { onChainAgentId: 8, onChainStatsFetchedAt: at, ...verdicts(15_000, at) })
    t.mock.timers.setTime(NOW + 2_000)
    for (const reports of [[old(), moved(NOW + 1_000)], [moved(NOW + 1_000), old()]]) {
      t.mock.timers.setTime(NOW + 2_000)
      const { discovered, seller } = discoveringProxy()
      for (const report of reports) discovered(report)
      for (const peer of [seller(), reloaded(seller())[0]!]) {
        assert.equal(peer.onChainAgentId, 8)
        assert.equal(peer.onChainReputationScore, 0)
        assert.equal(hasLiveDiffVerdict(peer, 'gpt-4o'), true)
      }
      // Only until that read expires.
      t.mock.timers.setTime(NOW + VERIFICATION_STATUS_STALE_MAX_MS)
      const [later] = reloaded(seller())
      assert.equal(hasLiveDiffVerdict(later, 'gpt-4o'), false)
      assert.equal(later!.onChainVerificationStatus?.pointsMultiplierBps, 15_000)
    }

    // A late penalty multiplier also counts when a later read of the old agent id could not read the policy rates.
    t.mock.timers.setTime(NOW + 2_000)
    const unread = discoveringProxy()
    unread.discovered(old({ ...verdicts(10_000, NOW + 500), onChainVerificationStatus: { sameCount: 0, diffCount: 0, pointsMultiplierBps: null }, onChainStatsFetchedAt: NOW + 500 }))
    unread.discovered(moved(NOW + 1_000))
    unread.discovered(old(verdicts(0, NOW)))
    assert.equal(unread.trust(), 0)

    // What a late read found in favour of the old agent id does not count for the new one.
    t.mock.timers.setTime(NOW + 2_000)
    const favoured = discoveringProxy()
    favoured.discovered(chainScored(moved(NOW + 1_000), { onChainAgentId: 8, ...verdicts(10_000, NOW + 1_000) }))
    const plain = favoured.trust()
    favoured.discovered(old(verdicts(15_000, NOW)))
    assert.deepEqual([hasLiveSameVerdict(favoured.seller(), 'gpt-4o'), favoured.seller().onChainVerificationStatus?.pointsMultiplierBps, favoured.trust()], [false, 10_000, plain])

    // A late read does not bring back what a later read of the old agent id cleared before the change.
    const cleared = discoveringProxy()
    cleared.discovered(old({ ...verdicts(10_000, NOW + 500), onChainStatsFetchedAt: NOW + 500 }))
    cleared.discovered(moved(NOW + 1_000))
    for (const proxy of [discoveringProxy(reloaded(cleared.seller())), cleared]) {
      proxy.discovered(old())
      assert.equal(hasLiveDiffVerdict(proxy.seller(), 'gpt-4o'), false)
      assert.equal(proxy.seller().onChainVerificationStatus?.pointsMultiplierBps, 15_000)
    }
  })
}

/** A check of the seller's domain at `at`, with what each method tried found, as the node reports it. */
function domainChecked(at: number, found: Partial<Record<'dns-txt' | 'https-well-known', boolean>>): Pick<PeerInfo, 'verificationResults'> {
  const attempts = (['dns-txt', 'https-well-known'] as const).filter((method) => method in found).map((method) => ({ method, verified: found[method]! }))
  const method = attempts.find((attempt) => attempt.verified)?.method
  const verified = method !== undefined
  return { verificationResults: { verified, checkedAtMs: at, github: [],
    domains: [{ domain: 'one.example', peerId: 'a'.repeat(40), verified, ...(method ? { method } : {}), checkedAtMs: at, attempts }],
    identityHistory: { version: 1, identities: [{ kind: 'domain', claim: 'one.example', identityId: 'domain:one.example', status: 'available',
      fetchedAtMs: at, createdAtMs: at - 5 * 365.25 * 86_400_000 }] } } }
}

const domainClaim = (...methods: Array<'dns-txt' | 'https-well-known'>) => ({ verifications: { domains: [{ domain: 'one.example', ...(methods.length > 0 ? { methods } : {}) }] } })

test('a domain proof counts only while the seller accepts the method it was found with, also after a restart', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const { discovered, seller } = discoveringProxy()
  const counts = (expected: boolean) => {
    for (const peer of [seller(), reloaded(seller())[0]!]) {
      assert.equal((peer.trust?.identity?.score ?? 0) > 0, expected)
      assert.equal(peer.verificationResults?.verified ?? false, expected)
    }
  }
  const dns = domainChecked(NOW - 3_000, { 'dns-txt': true })
  discovered(chainScored(announcedSeller(1_000, domainClaim('dns-txt'), dns)))
  counts(true)
  // Accepting another method as well changes nothing.
  discovered(chainScored(announcedSeller(2_000, domainClaim())))
  counts(true)
  discovered(chainScored(announcedSeller(3_000, domainClaim('https-well-known'))))
  counts(false)
  // A check of the claim before that ends late.
  discovered(chainScored(announcedSeller(2_000, domainClaim('dns-txt'), domainChecked(NOW - 2_000, { 'dns-txt': true }))))
  counts(false)
  discovered(chainScored(announcedSeller(3_000, domainClaim('https-well-known'), domainChecked(NOW - 1_000, { 'https-well-known': true }))))
  counts(true)
  // Neither a later success nor a later failure of the other method replaces it.
  for (const found of [true, false]) {
    discovered(chainScored(announcedSeller(2_000, domainClaim('dns-txt'), domainChecked(NOW, { 'dns-txt': found }))))
    counts(true)
    assert.equal(seller().verificationResults?.domains[0]?.method, 'https-well-known')
  }
})

test('a failed check of one method ends the proof found with it, also when the seller accepts another one by then and after a restart', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const [dns, both] = [domainClaim('dns-txt'), domainClaim()]
  const report = (announced: number, claim: typeof dns, at: number, found: Parameters<typeof domainChecked>[1]) => chainScored(announcedSeller(announced, claim, domainChecked(NOW + at, found)))
  const first = discoveringProxy()
  first.discovered(report(1_000, dns, -5_000, { 'dns-txt': true }))
  first.discovered(chainScored(announcedSeller(2_000, both)))
  assert.equal(first.seller().trust?.identity?.kind, 'domain')
  first.discovered(report(1_000, dns, -3_000, { 'dns-txt': false }))
  for (const { discovered, seller } of [discoveringProxy(reloaded(first.seller())), first]) {
    const state = () => [seller().trust?.identity?.kind === 'domain', seller().verificationResults?.verified, seller().verificationResults?.domains[0]?.method, seller().verificationResults?.domains[0]?.checkedAtMs]
    assert.deepEqual(state(), [false, false, undefined, NOW - 3_000])
    // An older check that ends late does not bring it back.
    discovered(report(1_000, dns, -4_000, { 'dns-txt': true }))
    assert.deepEqual(state(), [false, false, undefined, NOW - 3_000])
    // The other method proves it, for as long as that proof itself counts.
    discovered(report(2_000, both, -2_000, { 'dns-txt': false, 'https-well-known': true }))
    assert.deepEqual(state(), [true, true, 'https-well-known', NOW - 2_000])
    discovered(report(1_000, dns, -1_000, { 'dns-txt': false }))
    assert.deepEqual(state(), [true, true, 'https-well-known', NOW - 2_000])
    discovered(report(2_000, both, 0, { 'dns-txt': false, 'https-well-known': false }))
    assert.deepEqual(state(), [false, false, undefined, NOW])
  }
})

for (const [ahead, when] of [[300_001, 'further ahead of the clock than counts'], [299_999, 'ahead of the clock']] as const) {
  test(`a proof dated ${when} does not displace the one the seller has, also after a restart`, (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW })
    const https = domainChecked(NOW - 3_000, { 'https-well-known': true })
    const first = discoveringProxy()
    first.discovered(chainScored(announcedSeller(1_000, domainClaim('https-well-known'), https)))
    const points = first.seller().trust?.identity?.score
    assert.ok(points! > 0)
    first.discovered(chainScored(announcedSeller(2_000, domainClaim())))
    // The check ran before the clock was set back. One that counts also ends the HTTPS proof when it tried it.
    const late = chainScored(announcedSeller(2_000, domainClaim(), domainChecked(NOW + ahead, { 'dns-txt': true, ...(ahead > 300_000 ? { 'https-well-known': false } : {}) })))
    first.discovered(late)
    for (const { discovered, seller } of [discoveringProxy(reloaded(first.seller())), first]) {
      for (const again of [false, true]) {
        if (again) discovered(late)
        assert.equal(seller().trust?.identity?.score, points)
        const [check] = seller().verificationResults!.domains
        assert.deepEqual([check!.verified, check!.method, check!.checkedAtMs, seller().verificationResults!.checkedAtMs], [true, 'https-well-known', NOW - 3_000, NOW - 3_000])
        assert.equal(check!.attempts.some((attempt) => attempt.method === 'dns-txt'), ahead < 300_000)
      }
    }
  })
}

test('a check of the same method counts up to 5 minutes ahead of the clock', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  for (const [ahead, verified] of [[299_999, false], [300_000, false], [300_001, true]] as const) {
    const { discovered, seller } = discoveringProxy()
    discovered(chainScored(announcedSeller(1_000, domainClaim('https-well-known'), domainChecked(NOW - 3_000, { 'https-well-known': true }))))
    discovered(chainScored(announcedSeller(1_000, domainClaim('https-well-known'), domainChecked(NOW + ahead, { 'https-well-known': false }))))
    assert.equal(seller().verificationResults?.verified, verified, String(ahead))
  }
})

test('the checks of a domain give the same result in any order, also of a method the seller did not accept when they ended', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const reports = [
    chainScored(announcedSeller(1_000, domainClaim(), domainChecked(NOW - 3_000, { 'dns-txt': true, 'https-well-known': false }))),
    chainScored(announcedSeller(2_000, domainClaim('https-well-known'), domainChecked(NOW - 2_000, { 'https-well-known': false }))),
    chainScored(announcedSeller(1_000, domainClaim('dns-txt'), domainChecked(NOW - 1_000, { 'dns-txt': false }))),
  ]
  for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
    const { discovered, seller } = discoveringProxy()
    // Known from the start with this claim, so that every report is merged.
    discovered(chainScored(announcedSeller(2_000, domainClaim('https-well-known'))))
    for (const index of order) discovered(reports[index]!)
    discovered(chainScored(announcedSeller(3_000, domainClaim())))
    assert.equal(seller().trust?.identity ?? null, null, order.join())
    assert.deepEqual(seller().verificationResults?.domains, [{ domain: 'one.example', peerId: 'a'.repeat(40), verified: false, checkedAtMs: NOW - 1_000,
      attempts: [{ method: 'dns-txt', verified: false }, { method: 'https-well-known', verified: false, checkedAtMs: NOW - 2_000 }] }], order.join())
  }
})

for (const https of [false, true]) {
  test(`a DNS proof stays when an HTTPS check of the same domain that ${https ? 'passed' : 'failed'} is dated too far ahead, also after a restart`, (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW })
    const { discovered, seller } = discoveringProxy()
    const report = (announced: number, method: 'dns-txt' | 'https-well-known', results = {}) => chainScored(announcedSeller(announced, domainClaim(method), results))
    discovered(report(1_000, 'dns-txt', domainChecked(NOW - 1_000, { 'dns-txt': true })))
    const points = seller().trust?.identity?.score
    assert.ok(points! > 0)
    t.mock.timers.setTime(NOW + 600_000)
    // The registration history was read with the proof: that of a later one replaces it.
    const { identityHistory: _, ...found } = domainChecked(NOW + 600_000, { 'https-well-known': https }).verificationResults!
    discovered(report(2_000, 'https-well-known', { verificationResults: found }))
    const saved = persisted(seller())
    t.mock.timers.setTime(NOW)
    const restarted = discoveringProxy(parsePersistedPeers(JSON.parse(JSON.stringify({ discoveredPeers: [{ ...saved, lastSeen: NOW }] }))))
    assert.equal(restarted.seller().trust?.identity ?? null, null)
    for (const live of [{ discovered, seller }, restarted]) {
      live.discovered(report(3_000, 'dns-txt'))
      assert.deepEqual([live.seller().verificationResults?.verified, live.seller().verificationResults?.domains[0]?.checkedAtMs, live.seller().trust?.identity?.score], [true, NOW - 1_000, points])
    }
  })
}

test('a seller is not verified once the only proof its claim accepts is dated too far ahead, also after restarts, until it accepts an earlier one', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const report = (announced: number, method: 'dns-txt' | 'https-well-known', results = {}) => chainScored(announcedSeller(announced, domainClaim(method), results))
  const restart = (peer: PeerInfo) => discoveringProxy(parsePersistedPeers(JSON.parse(JSON.stringify({ discoveredPeers: [{ ...persisted(peer), lastSeen: NOW }] }))))
  const live = discoveringProxy()
  live.discovered(report(1_000, 'dns-txt', domainChecked(NOW - 1_000, { 'dns-txt': true })))
  const points = live.seller().trust?.identity?.score
  assert.ok(points! > 0)
  t.mock.timers.setTime(NOW + 600_000)
  const { identityHistory: _, ...found } = domainChecked(NOW + 600_000, { 'https-well-known': true }).verificationResults!
  live.discovered(report(2_000, 'https-well-known', { verificationResults: found }))
  assert.equal(live.seller().verificationResults?.verified, true)
  const saved = live.seller()
  t.mock.timers.setTime(NOW)
  const restarted = restart(saved)
  assert.equal(restarted.seller().verificationResults?.verified, false)
  for (const known of [live, restarted]) {
    known.discovered(report(2_000, 'https-well-known'))
    for (const { discovered, seller } of [known, restart(known.seller())]) {
      assert.deepEqual([seller().verificationResults?.verified, seller().verificationResults?.domains[0]?.verified, seller().trust?.identity?.score ?? 0], [false, false, 0])
      discovered(report(3_000, 'dns-txt'))
      assert.deepEqual([seller().verificationResults?.verified, seller().verificationResults?.domains[0]?.verified, seller().trust?.identity?.score], [true, true, points])
    }
  }
})

test('a seller is not verified once the proof of one of its claims is dated too far ahead', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW + 600_000 })
  const { discovered, seller } = discoveringProxy()
  const claims = { verifications: { ...portfolioClaim, ...domainClaim('dns-txt').verifications } }
  const github = verifiedIdentity(NOW - 1_000).verificationResults!.github
  discovered(chainScored(announcedSeller(1_000, claims, { verificationResults: { ...domainChecked(NOW + 600_000, { 'dns-txt': true }).verificationResults!, github } })))
  assert.equal(seller().verificationResults?.verified, true)
  t.mock.timers.setTime(NOW)
  discovered(announcedSeller(2_000, claims))
  assert.deepEqual([seller().verificationResults?.verified, seller().verificationResults?.github.length, seller().verificationResults?.domains.length], [false, 1, 0])
})

test('a wash verdict stays when a clean read that started before it ends after the clock was set back, also after a restart', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW + 600_000 })
  const { discovered, seller } = discoveringProxy()
  const complete = { signals: new Map([['seller', goodSignals]]), unregistered: new Set() }
  let release = (_: unknown): void => {}
  const answers: Array<() => unknown> = [
    () => new Promise((resolve) => { release = resolve }),
    () => ({ signals: new Map(), unregistered: new Set(), washOnly: new Map([['seller', {}]]) }),
    () => { throw new Error('RPC unavailable') },
    () => complete,
  ]
  const node = new AntseedNode({ role: 'buyer' }) as any
  node._sellerAddressResolver = { resolveSellerAddress: async () => 'seller' }
  node._trustSignalsClient = { readWithMisses: async () => answers.shift()!() }
  const read = async (at: number): Promise<PeerInfo> => {
    t.mock.timers.setTime(at)
    const peer = announcedSeller(1_000, {})
    await node._enrichPeersWithOnChainStats([peer])
    return peer
  }
  const early = read(NOW + 600_000)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(answers.length, 3)
  discovered(await read(NOW + 601_000))
  assert.equal(seller().onChainReputationScore, 0)
  t.mock.timers.setTime(NOW)
  release(complete)
  discovered(await early)
  assert.equal(seller().onChainReputationScore, 0)
  assert.equal(reloaded(seller())[0]!.onChainReputationScore, 0)
  discovered(await read(NOW + 1_000))
  assert.equal(seller().onChainReputationScore, 0)
  discovered(await read(NOW + 2_000))
  assert.ok(seller().onChainReputationScore! > 0)
})

test('a proof dated too far ahead does not hold back a later failed check when the seller repeats its claim in between', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW + 600_000 })
  const { discovered, seller } = discoveringProxy()
  const claims = { verifications: portfolioClaim }
  discovered(chainScored(announcedSeller(1_000, claims, verifiedIdentity(NOW + 600_000))))
  t.mock.timers.setTime(NOW)
  discovered(announcedSeller(2_000, claims))
  t.mock.timers.setTime(NOW + 301_000)
  discovered(announcedSeller(2_000, claims, failedIdentity(NOW + 301_000)))
  t.mock.timers.setTime(NOW + 605_000)
  discovered(chainScored(announcedSeller(2_000, claims)))
  assert.equal(seller().verificationResults?.verified, false)
  assert.equal(seller().trust?.identity, null)
})

test('a domain check of both methods counts for a claim of one of them by what that one found', () => {
  const now = Date.now()
  for (const [found, counts] of [[{ 'dns-txt': true, 'https-well-known': true }, true], [{ 'dns-txt': true, 'https-well-known': false }, false], [{ 'dns-txt': false, 'https-well-known': false }, false]] as const) {
    const { discovered, seller } = discoveringProxy()
    discovered(chainScored(announcedSeller(2_000, domainClaim('https-well-known'), domainChecked(now - 1_000, { 'https-well-known': true }))))
    discovered(chainScored(announcedSeller(1_000, domainClaim(), domainChecked(now, found))))
    assert.equal(seller().trust?.identity?.kind === 'domain', counts)
    const [check] = seller().verificationResults!.domains
    assert.deepEqual([check!.verified, check!.method, check!.checkedAtMs], [counts, counts ? 'https-well-known' : undefined, now])
  }
})

test('the first read of a seller keeps what it checked over a restart, for the reads that end after it', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW + 2_000 })
  const read = (at: number, diff: string[], services: string[]) => chainScored(announcedSeller(1_000, offers('model-a', 'model-b')), { ...verdicts(10_000, NOW + at, diff), onChainVerificationServices: services })
  for (const [checked, expected] of [[['model-a', 'model-b'], []], [['model-b'], ['model-a']]] as const) {
    const first = discoveringProxy()
    first.discovered(read(1_000, [], [...checked]))
    for (const proxy of [discoveringProxy(reloaded(first.seller())), first]) {
      proxy.discovered(read(0, ['model-a'], ['model-a', 'model-b']))
      assert.deepEqual(proxy.seller().onChainDiffServices, expected)
    }
  }
})

test('malformed saved verdict checks are dropped one by one', () => {
  const now = Date.now()
  const check = { service: 'gpt-4o', fetchedAt: now, verdict: 'diff' }
  const services = [null, 'gpt-4o', { fetchedAt: now, verdict: 'diff' }, { service: 'model-b', fetchedAt: 'now', verdict: 'diff' }, { service: 'model-c', fetchedAt: now, verdict: 'other', extra: 1 }, check]
  const row = { ...persisted(chainScored(announcedSeller(1_000, {}))), lastSeen: now, onChainAgentVerdicts: [{ agentId: 7, fetchedAt: now, services }] }
  const [peer] = parsePersistedPeers(JSON.parse(JSON.stringify({ discoveredPeers: [row] })))
  assert.deepEqual(peer!.onChainAgentVerdicts?.[0]?.services, [{ service: 'model-c', fetchedAt: now }, check])
  assert.deepEqual(peer!.onChainDiffServices, ['gpt-4o'])
})

test('an earlier proof check reported with a new set of claims does not undo a later failed one', () => {
  const now = Date.now()
  const domains = [{ domain: 'one.example' }]
  const { discovered, seller, trust } = discoveringProxy()
  const first = announcedSeller(1_000, { verifications: { ...portfolioClaim, domains } })
  const chainOnly = chainScored(first).onChainReputationScore!
  const failed = { verified: false, checkedAtMs: now, domains: [{ domain: 'one.example', peerId: 'a'.repeat(40), verified: true, method: 'dns-txt' as const, checkedAtMs: now, attempts: [{ method: 'dns-txt' as const, verified: true }] }],
    github: [{ username: 'portfolio', repository: 'proof', peerId: 'a'.repeat(40), verified: false, checkedAtMs: now, error: 'HTTP 404' }] }
  discovered(chainScored({ ...first, verificationResults: failed }))
  discovered(chainScored(announcedSeller(2_000, { verifications: portfolioClaim }, verifiedIdentity(now - 1_000))))
  assert.equal(seller().verificationResults?.verified, false)
  assert.equal(trust(), chainOnly)
  // A later check that succeeds counts again.
  discovered(chainScored(announcedSeller(2_000, { verifications: portfolioClaim }, verifiedIdentity(now))))
  assert.ok(trust()! > chainOnly + 1)
})

test('a check of one claim keeps the evidence of the claims it does not cover', () => {
  const now = Date.now()
  const domains = [{ domain: 'one.example' }]
  const { discovered, seller } = discoveringProxy()
  discovered(chainScored(announcedSeller(1_000, { verifications: portfolioClaim }, verifiedIdentity(now - 1_000))))
  discovered(chainScored(announcedSeller(3_000, { verifications: { ...portfolioClaim, domains } })))
  assert.equal(seller().verificationResults?.verified, false)
  const domainOnly = { verified: true, checkedAtMs: now, github: [], domains: [{ domain: 'one.example', peerId: 'a'.repeat(40), verified: true, method: 'dns-txt' as const, checkedAtMs: now, attempts: [{ method: 'dns-txt' as const, verified: true }] }] }
  discovered(chainScored(announcedSeller(2_000, { verifications: { domains } }, { verificationResults: domainOnly })))
  assert.equal(seller().trust?.identity?.kind, 'github')
  assert.deepEqual([seller().verificationResults?.verified, seller().verificationResults?.domains, seller().verificationResults?.checkedAtMs], [true, domainOnly.domains, now])
})

test('an announcement time in the future does not block the announcements that follow', () => {
  const now = Date.now()
  const saved = announcedSeller(now + 86_400_000, { sellerContract: 'c'.repeat(40) }, { publicAddress: 'old.seller.example:6882' })
  const { discovered, seller } = discoveringProxy(parsePersistedPeers(JSON.parse(JSON.stringify({ discoveredPeers: [persisted(saved)] }))))
  discovered(announcedSeller(now, {}, { publicAddress: 'new.seller.example:6882' }))
  assert.deepEqual([seller().metadata?.sellerContract, seller().publicAddress, seller().metadata?.timestamp], [undefined, 'new.seller.example:6882', now])

  // Within the clock difference discovery accepts, the later announcement still wins.
  const ahead = discoveringProxy()
  ahead.discovered(announcedSeller(now + 60_000, {}, { publicAddress: 'new.seller.example:6882' }))
  ahead.discovered(announcedSeller(now, {}, { publicAddress: 'old.seller.example:6882', lastSeen: now - 1 }))
  assert.equal(ahead.seller().publicAddress, 'new.seller.example:6882')
})

test('a proof check counts for its claim, however the announcement spells it', () => {
  const { discovered, seller } = discoveringProxy()
  const claiming = (username: string) => announcedSeller(1_000, { verifications: { github: [{ username, repository: 'proof' }] } }, verifiedIdentity(Date.now()))
  discovered(claiming(' Portfolio '))
  discovered(claiming(' Portfolio '))
  assert.equal(seller().verificationResults?.verified, true)
})

test('a failed proof check still drops the points of a claim kept across an announcement change', () => {
  const now = Date.now()
  const base = announcedSeller(1_000, { verifications: portfolioClaim })
  const chainOnly = chainScored(base).onChainReputationScore!
  const { discovered, seller, trust } = discoveringProxy()
  discovered(chainScored({ ...base, ...verifiedIdentity(now - 5_000) }))
  assert.ok(trust()! > chainOnly + 1)

  const withFirst = { ...portfolioClaim, domains: [{ domain: 'one.example' }] }
  const withSecond = { ...portfolioClaim, domains: [{ domain: 'two.example' }] }
  discovered(chainScored(announcedSeller(2_000, { verifications: withFirst })))
  discovered(chainScored(announcedSeller(3_000, { verifications: withSecond })))

  const failed = {
    verified: false,
    checkedAtMs: now,
    domains: [{ domain: 'one.example', peerId: 'a'.repeat(40), verified: false, checkedAtMs: now, attempts: [] }],
    github: [{ username: 'portfolio', repository: 'proof', peerId: 'a'.repeat(40), verified: false, checkedAtMs: now, error: 'HTTP 404' }],
  }
  discovered(chainScored(announcedSeller(2_000, { verifications: withFirst }, { verificationResults: failed })))
  assert.equal(seller().trust?.identity, null)
  assert.equal(trust(), chainOnly)
})

test('parsePersistedPeers leaves metadata undefined when sellerContract is absent', () => {
  const [peer] = parsePersistedPeers(
    {
      discoveredPeers: [
        {
          peerId: validPeerId,
          providers: ['openai'],
          lastSeen: NOW - 1_000,
        },
      ],
    },
    NOW,
  )
  assert.ok(peer)
  assert.equal(peer!.metadata, undefined)
})

test('parsePersistedPeers filters non-string entries out of providers', () => {
  const result = parsePersistedPeers(
    {
      discoveredPeers: [
        {
          peerId: validPeerId,
          providers: ['openai', 42, null, 'claude-oauth'],
          lastSeen: NOW,
        },
      ],
    },
    NOW,
  )
  assert.equal(result.length, 1)
  assert.deepEqual(result[0]?.providers, ['openai', 'claude-oauth'])
})

// peer-pinned model syntax tests

function makeJsonBody(obj: Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(obj))
}

function parseJsonBody(body: Uint8Array): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>
}

const jsonHeaders: Record<string, string> = { 'content-type': 'application/json' }

test('extractRequestedService reads the model from multipart image edits', () => {
  const boundary = 'image-edit-boundary'
  const body = new TextEncoder().encode([
    `--${boundary}`,
    'Content-Disposition: form-data; name="model"',
    '',
    'gpt-image-2',
    `--${boundary}`,
    'Content-Disposition: form-data; name="image"; filename="source.png"',
    'Content-Type: image/png',
    '',
    'image-bytes',
    `--${boundary}--`,
    '',
  ].join('\r\n'))

  assert.equal(extractRequestedService({
    requestId: 'request-1',
    method: 'POST',
    path: '/v1/images/edits',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body,
  }), 'gpt-image-2')
})

test('parsePeerPinnedService parses 40-char hex peer prefixes', () => {
  assert.deepEqual(parsePeerPinnedService(`${validPeerId}@claude-sonnet-4-5`), {
    peerId: validPeerId,
    service: 'claude-sonnet-4-5',
  })
  assert.deepEqual(parsePeerPinnedService(`0x${validPeerId.toUpperCase()}@gpt-4o`), {
    peerId: validPeerId,
    service: 'gpt-4o',
  })
})

test('parsePeerPinnedService ignores non-peer model paths', () => {
  assert.equal(parsePeerPinnedService('openai/gpt-4o'), null)
  assert.equal(parsePeerPinnedService('openai@gpt-4o'), null)
  assert.equal(parsePeerPinnedService(`${validPeerId}@`), null)
  assert.equal(parsePeerPinnedService(`@${validPeerId}`), null)
})

test('rewritePeerPinnedServiceInBody strips model peer prefix and sets service', () => {
  const body = makeJsonBody({ model: `${validPeerId}@gpt-4o`, messages: [] })
  const result = rewritePeerPinnedServiceInBody(body, jsonHeaders)
  const parsed = parseJsonBody(result.body)
  assert.equal(result.pinnedPeerId, validPeerId)
  assert.equal(parsed['service'], 'gpt-4o')
  assert.equal(parsed['model'], 'gpt-4o')
})

test('rewritePeerPinnedServiceInBody strips service peer prefix when model is absent', () => {
  const body = makeJsonBody({ service: `${validPeerId}@gpt-4o`, messages: [] })
  const result = rewritePeerPinnedServiceInBody(body, jsonHeaders)
  const parsed = parseJsonBody(result.body)
  assert.equal(result.pinnedPeerId, validPeerId)
  assert.equal(parsed['service'], 'gpt-4o')
  assert.equal(parsed['model'], 'gpt-4o')
})

test('rewritePeerPinnedServiceInBody preserves explicit unprefixed service when model is prefixed', () => {
  const body = makeJsonBody({ model: `${validPeerId}@gpt-4o`, service: 'custom-service', messages: [] })
  const result = rewritePeerPinnedServiceInBody(body, jsonHeaders)
  const parsed = parseJsonBody(result.body)
  assert.equal(result.pinnedPeerId, validPeerId)
  assert.equal(parsed['model'], 'gpt-4o')
  assert.equal(parsed['service'], 'custom-service')
})

test('rewritePeerPinnedServiceInBody preserves all other fields', () => {
  const body = makeJsonBody({ model: `${validPeerId}@gpt-4o`, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1024 })
  const result = rewritePeerPinnedServiceInBody(body, jsonHeaders)
  const parsed = parseJsonBody(result.body)
  assert.equal(parsed['service'], 'gpt-4o')
  assert.equal(parsed['model'], 'gpt-4o')
  assert.deepEqual(parsed['messages'], [{ role: 'user', content: 'hi' }])
  assert.equal(parsed['max_tokens'], 1024)
})

test('rewritePeerPinnedServiceInBody updates content-length header when present', () => {
  const original = makeJsonBody({ model: `${validPeerId}@gpt-4o`, messages: [] })
  const headers = { 'content-type': 'application/json', 'content-length': String(original.length) }
  const result = rewritePeerPinnedServiceInBody(original, headers)
  assert.equal(result.headers['content-length'], String(result.body.length))
})

test('rewritePeerPinnedServiceInBody strips the peer prefix from a multipart model field', () => {
  const boundary = 'image-edit-boundary'
  const form = (model: string): Uint8Array => new Uint8Array(Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="model.png"\r\nContent-Type: image/png\r\n\r\n`),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x80]),
    Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\n${model}`),
    Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="prompt"\r\n\r\nadd a hat\r\n--${boundary}--\r\n`),
  ]))
  const original = form(`${validPeerId}@gpt-image-2`)
  const headers = {
    'content-type': `multipart/form-data; boundary=${boundary}`,
    'content-length': String(original.length),
  }
  const result = rewritePeerPinnedServiceInBody(original, headers)
  assert.equal(result.pinnedPeerId, validPeerId)
  assert.deepEqual(Buffer.from(result.body), Buffer.from(form('gpt-image-2')))
  assert.equal(result.headers['content-length'], String(result.body.length))
  assert.equal(result.headers['content-type'], headers['content-type'])

  const unpinned = form('gpt-image-2')
  const untouched = rewritePeerPinnedServiceInBody(unpinned, headers)
  assert.equal(untouched.body, unpinned)
  assert.equal(untouched.pinnedPeerId, null)
})

test('rewritePeerPinnedServiceInBody returns original when body is not JSON content-type', () => {
  const body = makeJsonBody({ model: `${validPeerId}@gpt-4o` })
  const headers = { 'content-type': 'text/plain' }
  const result = rewritePeerPinnedServiceInBody(body, headers)
  assert.equal(result.body, body)
  assert.equal(result.headers, headers)
  assert.equal(result.pinnedPeerId, null)
})

test('substituteRoutedModelAlias replaces the alias model with the default routed model', () => {
  const body = makeJsonBody({ model: 'antseed', messages: [] })
  const result = substituteRoutedModelAlias(body, jsonHeaders, `${validPeerId}@gpt-4o`)
  assert.equal(result.aliasRequested, true)
  assert.equal(result.substituted, true)
  const parsed = parseJsonBody(result.body)
  assert.equal(parsed['model'], `${validPeerId}@gpt-4o`)
})

test('substituteRoutedModelAlias handles the alias in the service field and is case-insensitive', () => {
  const body = makeJsonBody({ service: 'AntSeed', messages: [] })
  const result = substituteRoutedModelAlias(body, jsonHeaders, `${validPeerId}@gpt-4o`)
  assert.equal(result.substituted, true)
  const parsed = parseJsonBody(result.body)
  assert.equal(parsed['service'], `${validPeerId}@gpt-4o`)
})

test('substituteRoutedModelAlias reports an unresolvable alias when no default route is set', () => {
  const body = makeJsonBody({ model: 'antseed', messages: [] })
  const result = substituteRoutedModelAlias(body, jsonHeaders, null)
  assert.equal(result.aliasRequested, true)
  assert.equal(result.substituted, false)
  assert.equal(result.body, body)
})

test('substituteRoutedModelAlias leaves non-alias models untouched', () => {
  const body = makeJsonBody({ model: 'gpt-4o', messages: [] })
  const result = substituteRoutedModelAlias(body, jsonHeaders, `${validPeerId}@gpt-4o`)
  assert.equal(result.aliasRequested, false)
  assert.equal(result.substituted, false)
  assert.equal(result.body, body)
})

test('overrideRoutedModelInBody swaps the model, mirrors an identical service field, and fixes content-length', () => {
  const oldRoute = `${validPeerId}@gpt-4o`
  const newRoute = `${'bb'.repeat(20)}@glm-5`
  const body = makeJsonBody({ model: oldRoute, service: oldRoute, messages: [] })
  const headers = { ...jsonHeaders, 'content-length': String(body.length) }
  const result = overrideRoutedModelInBody(body, headers, newRoute)
  assert.equal(result.overridden, true)
  const parsed = parseJsonBody(result.body)
  assert.equal(parsed['model'], newRoute)
  assert.equal(parsed['service'], newRoute)
  assert.equal(result.headers['content-length'], String(result.body.length))
})

test('overrideRoutedModelInBody leaves a differing service field alone', () => {
  const body = makeJsonBody({ model: `${validPeerId}@gpt-4o`, service: 'something-else', messages: [] })
  const result = overrideRoutedModelInBody(body, jsonHeaders, `${'bb'.repeat(20)}@glm-5`)
  assert.equal(result.overridden, true)
  const parsed = parseJsonBody(result.body)
  assert.equal(parsed['model'], `${'bb'.repeat(20)}@glm-5`)
  assert.equal(parsed['service'], 'something-else')
})

test('overrideRoutedModelInBody no-ops on a matching model, a missing model, or non-JSON bodies', () => {
  const route = `${validPeerId}@gpt-4o`
  const matching = makeJsonBody({ model: route })
  assert.equal(overrideRoutedModelInBody(matching, jsonHeaders, route).overridden, false)
  const missing = makeJsonBody({ messages: [] })
  assert.equal(overrideRoutedModelInBody(missing, jsonHeaders, route).overridden, false)
  const nonJson = makeJsonBody({ model: 'other' })
  assert.equal(overrideRoutedModelInBody(nonJson, { 'content-type': 'text/plain' }, route).overridden, false)
})

test('route control endpoint sets, persists, and returns the default routed model', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-buyer-route-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
    port: 0,
    dataDir: dir,
    node: { router: null } as any,
  })

  const set = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/route', body: { model: `${validPeerId}@gpt-4o` } }))
  assert.equal(set.statusCode, 200)
  assert.deepEqual(JSON.parse(set.body), { ok: true, model: `${validPeerId}@gpt-4o`, router: null })

  const get = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/_antseed/route' }))
  assert.deepEqual(JSON.parse(get.body), { ok: true, model: `${validPeerId}@gpt-4o`, router: null })

  const persisted = JSON.parse(await readFile(join(dir, 'buyer.state.json'), 'utf-8')) as Record<string, unknown>
  assert.equal(persisted['defaultRoutedModel'], `${validPeerId}@gpt-4o`)

  const automatic = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/route', body: { model: 'gpt-4o' } }))
  assert.equal(automatic.statusCode, 200)
  assert.deepEqual(JSON.parse(automatic.body), { ok: true, model: 'gpt-4o', router: null })

  const automaticPersisted = JSON.parse(await readFile(join(dir, 'buyer.state.json'), 'utf-8')) as Record<string, unknown>
  assert.equal(automaticPersisted['defaultRoutedModel'], 'gpt-4o')

  const invalid = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/route', body: { model: 'not-a-peer@gpt-4o' } }))
  assert.equal(invalid.statusCode, 400)

  const router = { service: { peerId: validPeerId, provider: 'alpha', serviceId: 'alpha-route' }, options: { cost_quality_tradeoff: 5 } }
  const routed = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/route', body: { router } }))
  assert.deepEqual(JSON.parse(routed.body), { ok: true, model: null, router })
  const routedPersisted = JSON.parse(await readFile(join(dir, 'buyer.state.json'), 'utf-8')) as Record<string, unknown>
  assert.deepEqual([routedPersisted['defaultRoutedModel'], routedPersisted['defaultRouter']], [null, router])
  for (const body of [{ model: 'gpt-4o', router }, { router: { service: { ...router.service, peerId: 'invalid' } } }, { router: [] }]) {
    assert.equal((await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/route', body }))).statusCode, 400)
  }

  const cleared = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/route', body: { model: '' } }))
  assert.deepEqual(JSON.parse(cleared.body), { ok: true, model: null, router: null })
})

test('buyer-usage endpoint reports lastActivityAt, null until a request is dispatched', async () => {
  const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
    port: 0,
    dataDir: '/tmp/antseed-test',
    node: { router: null, getBuyerUsageTotals: () => ({ totalRequests: 0 }) } as any,
  })

  const before = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/_antseed/buyer-usage' }))
  assert.equal(before.statusCode, 200)
  assert.equal((JSON.parse(before.body) as { lastActivityAt: number | null }).lastActivityAt, null)

  ;(proxy as any)._markModelActivity()

  const after = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/_antseed/buyer-usage' }))
  const parsed = JSON.parse(after.body) as { ok: boolean; lastActivityAt: number | null }
  assert.equal(parsed.ok, true)
  assert.equal(typeof parsed.lastActivityAt, 'number')
  assert.ok((parsed.lastActivityAt ?? 0) > 0)
})

test('requests with the routed-model alias fail clearly when no default route is set', async () => {
  const proxy = makeBuyerProxyWithPeers([makePeer('a', ['openai'])])

  const res = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'antseed', messages: [] } }))
  assert.equal(res.statusCode, 400)
  const parsed = JSON.parse(res.body) as { error?: { code?: string; message?: string } }
  assert.equal(parsed.error?.code, 'no_default_route')
  // The desktop has no model picker for this route any more, so the error
  // must point at what still sets it.
  assert.doesNotMatch(parsed.error?.message ?? '', /desktop/i)
  assert.match(parsed.error?.message ?? '', /POST \/_antseed\/route/)
})

test('substituteRoutedModelAlias updates content-length when substituting', () => {
  const original = makeJsonBody({ model: 'antseed', messages: [] })
  const headers = { 'content-type': 'application/json', 'content-length': String(original.length) }
  const result = substituteRoutedModelAlias(original, headers, `${validPeerId}@gpt-4o`)
  assert.equal(result.headers['content-length'], String(result.body.length))
})

test('rewritePeerPinnedServiceInBody returns original when body is empty', () => {
  const body = new Uint8Array(0)
  const result = rewritePeerPinnedServiceInBody(body, jsonHeaders)
  assert.equal(result.body, body)
  assert.equal(result.pinnedPeerId, null)
})

test('rewritePeerPinnedServiceInBody returns original when body is not a JSON object', () => {
  const body = new TextEncoder().encode('"just a string"')
  const result = rewritePeerPinnedServiceInBody(body, jsonHeaders)
  assert.equal(result.body, body)
  assert.equal(result.pinnedPeerId, null)
})

// ---------- Per-chat conversations (tracking, pins, control endpoints) ----------

async function makeConversationProxy(): Promise<{ proxy: BuyerProxy; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-buyer-conv-'))
  const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
    port: 0,
    dataDir: dir,
    node: { router: null } as any,
  })
  ;(proxy as any)._getPeers = async () => []
  ;(proxy as any)._cacheLastUpdatedAtMs = Date.now()
  return { proxy, dir }
}

test('per-chat pin overrides the default routed model for the antseed alias', async () => {
  const { proxy, dir } = await makeConversationProxy()
  try {
    const defaultRoute = `${'aa'.repeat(20)}@default-model`
    const pinnedRoute = `${'bb'.repeat(20)}@pinned-model`
    ;(proxy as any)._defaultRoutedModel = defaultRoute
    const store = (proxy as any)._conversations
    store.touch({ tool: 'codex-exec', sessionKey: 'sess-1' })
    store.setPinnedModel('codex-exec:sess-1', pinnedRoute, 'user')

    await invokeProxy(proxy, makeProxyRequest({
      path: '/v1/responses',
      headers: { originator: 'codex_exec', 'session-id': 'sess-1' },
      body: {
        model: 'antseed',
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello there' }] }],
      },
    }))

    // Routing itself fails (no peers), but the pin was applied during alias
    // substitution and recorded as the conversation's resolved model.
    const record = store.get('codex-exec:sess-1')
    assert.equal(record?.lastModel, pinnedRoute)

    // A different chat without a pin resolves to the default route.
    await invokeProxy(proxy, makeProxyRequest({
      path: '/v1/responses',
      headers: { originator: 'codex_exec', 'session-id': 'sess-2' },
      body: {
        model: 'antseed',
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'second chat' }] }],
      },
    }))
    const second = store.get('codex-exec:sess-2')
    assert.equal(second?.lastModel, defaultRoute)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('chat pin overrides a system-proxy-routed model on intercepted requests', async () => {
  const { proxy, dir } = await makeConversationProxy()
  try {
    const proxyRoute = `${'aa'.repeat(20)}@default-model`
    const pinnedRoute = `${'bb'.repeat(20)}@pinned-model`
    const store = (proxy as any)._conversations

    // First intercepted request: the system proxy already rewrote the tool's
    // upstream model to its connect-time route and marked the request. The
    // chat auto-pins to the model that served it.
    await invokeProxy(proxy, makeProxyRequest({
      path: '/v1/messages',
      headers: { 'x-claude-code-session-id': 'cc-1', [SYSTEM_ROUTED_MODEL_HEADER]: '1' },
      body: { model: proxyRoute, messages: [{ role: 'user', content: 'hello there' }] },
    }))
    assert.equal(store.get('claude-code:cc-1')?.pinnedModel, proxyRoute)

    // The user re-pins the chat from the desktop (float / chats view).
    store.setPinnedModel('claude-code:cc-1', pinnedRoute, 'user')

    // Later requests still arrive with the proxy-assigned model; the pin wins.
    await invokeProxy(proxy, makeProxyRequest({
      path: '/v1/messages',
      headers: { 'x-claude-code-session-id': 'cc-1', [SYSTEM_ROUTED_MODEL_HEADER]: '1' },
      body: { model: proxyRoute, messages: [{ role: 'user', content: 'again' }] },
    }))
    assert.equal(store.get('claude-code:cc-1')?.lastModel, pinnedRoute)

    // Without the marker the model is a client choice and is respected.
    await invokeProxy(proxy, makeProxyRequest({
      path: '/v1/messages',
      headers: { 'x-claude-code-session-id': 'cc-1' },
      body: { model: proxyRoute, messages: [{ role: 'user', content: 'explicit' }] },
    }))
    assert.equal(store.get('claude-code:cc-1')?.lastModel, proxyRoute)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('count_tokens is answered locally and never reaches a seller', async () => {
  const { proxy, dir } = await makeConversationProxy()
  try {
    let routed = 0
    ;(proxy as any)._getPeers = async () => { routed += 1; return [] }

    const res = await invokeProxy(proxy, makeProxyRequest({
      path: '/v1/messages/count_tokens',
      headers: { 'x-claude-code-session-id': 'cc-count' },
      body: {
        model: 'claude-sonnet-4-5',
        system: 'You are a CLI assistant. '.repeat(40),
        messages: [{ role: 'user', content: 'how big is this conversation?' }],
      },
    }))

    assert.equal(res.statusCode, 200)
    const body = JSON.parse(res.body) as { input_tokens: number }
    assert.ok(body.input_tokens > 50, `expected a token count, got ${JSON.stringify(body)}`)
    assert.equal(routed, 0, 'count_tokens must not route to a peer')
    // It is a probe about a chat, not a turn in one.
    assert.deepEqual((proxy as any)._conversations.list(), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a thread the tool opened for itself never becomes a chat', async () => {
  const { proxy, dir } = await makeConversationProxy()
  try {
    const store = (proxy as any)._conversations
    const turnMetadata = (threadId: string, threadSource: string): string =>
      JSON.stringify({ thread_id: threadId, request_kind: 'turn', thread_source: threadSource })

    await invokeProxy(proxy, makeProxyRequest({
      path: '/v1/responses',
      headers: {
        originator: 'Codex Desktop',
        'thread-id': 'thread-real',
        'x-codex-turn-metadata': turnMetadata('thread-real', 'user'),
      },
      body: { input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'yo' }] }] },
    }))

    // Codex titles the chat from a system thread of its own, milliseconds later.
    await invokeProxy(proxy, makeProxyRequest({
      path: '/v1/responses',
      headers: {
        originator: 'Codex Desktop',
        'thread-id': 'thread-title',
        'x-codex-turn-metadata': turnMetadata('thread-title', 'system'),
      },
      body: { input: 'You are a helpful assistant... provide a short title...\n\nUser prompt:\nyo' },
    }))

    assert.deepEqual(store.list().map((c: any) => c.id), ['codex-desktop:thread-real'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a tracked chat turn keeps none of its prompt, and writes no conversation file, up to and after stop', async (t) => {
  const { proxy, dir } = await makeConversationProxy()
  t.after(() => rm(dir, { recursive: true, force: true }))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  setDefaultModel(proxy, `${'aa'.repeat(20)}@default-model`)
  const store = conversationStoreForTest(proxy)
  await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/messages',
    headers: { 'user-agent': 'claude-cli/2.0 (external)', 'x-claude-code-session-id': 'cc_private' },
    body: {
      model: 'antseed',
      messages: [{ role: 'user', content: 'summarize the acme merger memo' }],
    },
  }))

  // The chat is tracked for routing and spend, in memory and without any of its content.
  assert.deepEqual(store.list().map((c) => c.id), ['claude-code:cc_private'])
  assert.equal(JSON.stringify(store.list()).includes('acme'), false, 'the conversation record holds prompt text')
  const list = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/_antseed/conversations' }))
  assert.equal(list.statusCode, 200)
  assert.equal(list.body.includes('acme'), false, '/_antseed/conversations returns prompt text')
  assert.equal(list.body.includes('snippet'), false, '/_antseed/conversations returns a snippet field')

  // Past the 2 seconds after which older versions saved a batch, and through the save at stop.
  t.mock.timers.tick(5_000)
  t.mock.timers.reset()
  await proxy.stop()
  assert.equal((await readdir(dir)).some((name) => name.startsWith('conversations.json')), false, 'a conversation file was written')
})

/** What an older version left: its conversation store, with the start of a prompt, and the temp file of an interrupted write. */
async function writeLegacyConversations(dir: string): Promise<string> {
  const legacy = JSON.stringify({
    conversations: [{ tool: 'codex', sessionKey: 's1', snippet: 'summarize the acme merger memo', createdAt: Date.now(), lastActiveAt: Date.now() }],
  })
  await writeFile(join(dir, 'conversations.json'), legacy, 'utf8')
  await writeFile(join(dir, 'conversations.json.tmp'), legacy, 'utf8')
  return legacy
}

function makeStartableProxy(dir: string, port: number): BuyerProxy {
  const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
    port,
    dataDir: dir,
    node: { router: null, on: () => undefined, startBackgroundPeerDiscoverySweep: () => undefined } as any,
    backgroundRefreshIntervalMs: 60 * 60_000,
  })
  ;(proxy as any)._refreshPeersNow = async () => []
  return proxy
}

test('a starting buyer removes the conversation store an older version left, snippets and all', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-buyer-conv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeLegacyConversations(dir)
  const proxy = makeStartableProxy(dir, 0)

  await proxy.start()
  const names = await readdir(dir)
  await proxy.stop()

  assert.equal(names.includes('conversations.json'), false, 'conversations.json is still on disk')
  assert.equal(names.includes('conversations.json.tmp'), false, 'the interrupted write is still on disk')
  assert.equal((await readdir(dir)).some((name) => name.startsWith('conversations.json')), false)
})

test('a buyer that finds its port taken leaves the conversation store to the buyer that holds it', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-buyer-conv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const legacy = await writeLegacyConversations(dir)
  const running = createServer()
  await new Promise<void>((resolve) => running.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => running.close(resolve)))
  const proxy = makeStartableProxy(dir, (running.address() as AddressInfo).port)

  await assert.rejects(proxy.start(), { code: 'EADDRINUSE' })

  assert.equal(await readFile(join(dir, 'conversations.json'), 'utf8'), legacy)
  assert.equal(await readFile(join(dir, 'conversations.json.tmp'), 'utf8'), legacy)
})

test('conversation control endpoints list, rename, pin, reject bad pins, delete', async () => {
  const { proxy, dir } = await makeConversationProxy()
  try {
    const store = (proxy as any)._conversations
    store.touch({ tool: 'opencode', sessionKey: 'ses_x' })

    const list = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/_antseed/conversations' }))
    assert.equal(list.statusCode, 200)
    const listed = JSON.parse(list.body) as { ok: boolean; conversations: Array<{ id: string }> }
    assert.equal(listed.ok, true)
    assert.equal(listed.conversations.length, 1)
    assert.equal(listed.conversations[0]?.id, 'opencode:ses_x')

    const rename = await invokeProxy(proxy, makeProxyRequest({
      path: '/_antseed/conversations/update',
      body: { id: 'opencode:ses_x', label: 'Login refactor' },
    }))
    assert.equal(rename.statusCode, 200)
    assert.equal(store.get('opencode:ses_x')?.label, 'Login refactor')

    const automaticPin = await invokeProxy(proxy, makeProxyRequest({
      path: '/_antseed/conversations/update',
      body: { id: 'opencode:ses_x', pinnedModel: 'gpt-5.6-sol', peerSource: 'auto' },
    }))
    assert.equal(automaticPin.statusCode, 200)
    assert.equal(store.getPinnedModel('opencode', 'ses_x'), 'gpt-5.6-sol')

    const badPin = await invokeProxy(proxy, makeProxyRequest({
      path: '/_antseed/conversations/update',
      body: { id: 'opencode:ses_x', pinnedModel: 'not-a-peer@gpt-5.6-sol' },
    }))
    assert.equal(badPin.statusCode, 400)

    const goodPin = await invokeProxy(proxy, makeProxyRequest({
      path: '/_antseed/conversations/update',
      body: { id: 'opencode:ses_x', pinnedModel: `${'cc'.repeat(20)}@glm-5` },
    }))
    assert.equal(goodPin.statusCode, 200)
    assert.equal(store.getPinnedModel('opencode', 'ses_x'), `${'cc'.repeat(20)}@glm-5`)

    const clearPin = await invokeProxy(proxy, makeProxyRequest({
      path: '/_antseed/conversations/update',
      body: { id: 'opencode:ses_x', pinnedModel: '' },
    }))
    assert.equal(clearPin.statusCode, 200)
    assert.equal(store.getPinnedModel('opencode', 'ses_x'), null)

    const missing = await invokeProxy(proxy, makeProxyRequest({
      path: '/_antseed/conversations/update',
      body: { id: 'nope:missing', label: 'x' },
    }))
    assert.equal(missing.statusCode, 404)

    const removed = await invokeProxy(proxy, makeProxyRequest({
      path: '/_antseed/conversations/update',
      body: { id: 'opencode:ses_x', delete: true },
    }))
    assert.equal(removed.statusCode, 200)
    assert.equal(store.get('opencode:ses_x'), null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('subagent requests roll up into the parent conversation', async () => {
  const { proxy, dir } = await makeConversationProxy()
  try {
    ;(proxy as any)._defaultRoutedModel = `${'aa'.repeat(20)}@default-model`
    const store = (proxy as any)._conversations

    await invokeProxy(proxy, makeProxyRequest({
      path: '/v1/chat/completions',
      headers: { 'user-agent': 'opencode/1.0', 'x-session-id': 'ses_child', 'x-parent-session-id': 'ses_parent' },
      body: { model: 'antseed', messages: [{ role: 'user', content: 'subtask prompt' }] },
    }))

    assert.equal(store.get('opencode:ses_child'), null)
    assert.notEqual(store.get('opencode:ses_parent'), null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('title request racing ahead of the first turn does not name the chat', async () => {
  const { proxy, dir } = await makeConversationProxy()
  try {
    ;(proxy as any)._defaultRoutedModel = `${'aa'.repeat(20)}@default-model`
    const store = (proxy as any)._conversations

    // OpenCode's ensureTitle request lands first, on the same session.
    await invokeProxy(proxy, makeProxyRequest({
      path: '/v1/chat/completions',
      headers: { 'user-agent': 'opencode/1.0', 'x-session-id': 'ses_race' },
      body: {
        model: 'antseed',
        messages: [
          { role: 'user', content: 'Generate a title for this conversation:\n' },
          { role: 'user', content: 'hi' },
        ],
      },
    }))
    // Title-only housekeeping routes normally but no longer creates the row.
    assert.equal(store.get('opencode:ses_race'), null)

    // A Claude/T3 Code-style pure title request routes normally but does not
    // create a blank conversation row.
    await invokeProxy(proxy, makeProxyRequest({
      path: '/v1/messages',
      headers: { 'user-agent': 'claude-cli/2.0 (external)', 'x-claude-code-session-id': 'cc_race' },
      body: {
        model: 'antseed',
        messages: [{ role: 'user', content: 'You write concise thread titles for a coding chat.' }],
      },
    }))
    assert.equal(store.get('claude-code:cc_race'), null)

    // Factory/Droid has no session header. Its main turn and concurrent
    // one-shot title request therefore hash to different synthetic keys. The
    // system-role title instruction must keep the second key out of the list.
    await invokeProxy(proxy, makeProxyRequest({
      path: '/v1/chat/completions',
      headers: { originator: 'droid', 'user-agent': 'factory-cli/0.202.0' },
      body: {
        model: 'antseed',
        messages: [
          { role: 'system', content: 'You are Droid, an AI software engineering agent.' },
          { role: 'user', content: 'wowow' },
        ],
      },
    }))
    await invokeProxy(proxy, makeProxyRequest({
      path: '/v1/chat/completions',
      headers: {
        originator: 'droid',
        'user-agent': 'factory-cli/0.202.0',
      },
      body: {
        model: 'antseed',
        messages: [
          {
            role: 'system',
            content: `Shared provider compatibility preamble.
You are a helper that generates concise session titles for a session picker.
Input: one user message from the start of a session.`,
          },
          { role: 'user', content: 'wowow' },
        ],
      },
    }))
    assert.equal(store.list().filter((conversation: any) => conversation.tool === 'droid').length, 1)

    // The exact helper marker describes housekeeping regardless of which
    // integration sends it, so it does not create another conversation row.
    await invokeProxy(proxy, makeProxyRequest({
      path: '/v1/chat/completions',
      headers: { originator: 'other-agent', 'user-agent': 'other-agent/1.0' },
      body: {
        model: 'antseed',
        messages: [
          {
            role: 'system',
            content: `Shared provider compatibility preamble.
You are a helper that generates concise session titles for a session picker.
Input: one user message from the start of a session.`,
          },
          { role: 'user', content: 'wowow' },
        ],
      },
    }))
    assert.equal(store.list().filter((conversation: any) => conversation.tool === 'other-agent').length, 0)

    // The real first turn creates the conversation afterwards.
    await invokeProxy(proxy, makeProxyRequest({
      path: '/v1/messages',
      headers: { 'user-agent': 'claude-cli/2.0 (external)', 'x-claude-code-session-id': 'cc_race' },
      body: {
        model: 'antseed',
        messages: [{ role: 'user', content: 'fix the login bug' }],
      },
    }))
    assert.ok(store.get('claude-code:cc_race'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('makeVerifierReach: rejects non-attest paths, sends the attest route as a payment-free control-plane request with the connection binding', async () => {
  const peer = makePeer('a', ['openai'])
  const signal = new AbortController().signal

  const rejectNode = { sendRequest: async () => ({ statusCode: 200, headers: {}, body: new Uint8Array() }), getChannelBinding: () => null }
  await assert.rejects(
    makeVerifierReach(rejectNode as never, peer, 'antseed-verifier', signal)({ method: 'POST', path: '/v1/chat/completions' }),
    /may only call its attestation route/,
  )

  let opts: Record<string, unknown> | undefined
  const captureNode = {
    sendRequest: async (_peer: unknown, _req: unknown, o: Record<string, unknown>) => {
      opts = o
      return { statusCode: 200, headers: {}, body: new Uint8Array() }
    },
    getChannelBinding: (peerId: string) => (peerId === peer.peerId ? 'c'.repeat(64) : null),
  }
  const resp = await makeVerifierReach(captureNode as never, peer, 'antseed-verifier', signal)(
    { method: 'POST', path: '/_antseed/attest/antseed-verifier', body: new Uint8Array([1]) },
  )
  assert.equal(resp.statusCode, 200)
  assert.equal(opts!.controlPlane, true)
  assert.equal(opts!.signal, signal)
  // The buyer's own session hash for the connection to this seller, for the quote binding check.
  assert.equal(resp.channelBinding, 'c'.repeat(64))
})

test('isModelNotFoundResponse: detects seller and upstream model_not_found rejections', () => {
  const makeResponse = (statusCode: number, body: unknown): SerializedHttpResponse => ({
    requestId: 'r1',
    statusCode,
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? new TextEncoder().encode(body) : new TextEncoder().encode(JSON.stringify(body)),
  })

  // Seller-side pre-payment rejection (seller-request-handler shape).
  assert.equal(isModelNotFoundResponse(makeResponse(400, {
    error: { message: 'Service "x" is not served by this peer.', type: 'invalid_request_error', code: 'model_not_found' },
  })), true)
  // Upstream 404 pass-through with the same code.
  assert.equal(isModelNotFoundResponse(makeResponse(404, {
    error: { message: 'The model does not exist', type: 'invalid_request_error', code: 'model_not_found' },
  })), true)

  // Other 400s must not be misclassified.
  assert.equal(isModelNotFoundResponse(makeResponse(400, {
    error: { message: 'Missing model field', type: 'invalid_request_error', code: 'model_required' },
  })), false)
  assert.equal(isModelNotFoundResponse(makeResponse(400, 'not json')), false)
  assert.equal(isModelNotFoundResponse(makeResponse(200, { ok: true })), false)
  assert.equal(isModelNotFoundResponse(makeResponse(500, {
    error: { code: 'model_not_found' },
  })), false)
})

test('mergeJsonStateFile: merges into existing state and leaves no temp files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-buyer-state-'))
  try {
    const stateFile = join(dir, 'buyer.state.json')
    await mergeJsonStateFile(dir, stateFile, { a: 1, pinnedPeerId: 'old' })
    await mergeJsonStateFile(dir, stateFile, { pinnedPeerId: 'new', b: 2 })
    const state = JSON.parse(await readFile(stateFile, 'utf-8')) as Record<string, unknown>
    assert.deepEqual(state, { a: 1, pinnedPeerId: 'new', b: 2 })
    const tmpLeftovers = (await readdir(dir)).filter((name) => name.endsWith('.json.tmp'))
    assert.deepEqual(tmpLeftovers, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('mergeJsonStateFile: unlinks the temp file when the rename fails', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-buyer-state-'))
  try {
    // A directory at the state-file path makes rename() fail on every platform
    // with a non-retryable code, exercising the cleanup path.
    const stateFile = join(dir, 'buyer.state.json')
    await mkdir(stateFile)
    await assert.rejects(mergeJsonStateFile(dir, stateFile, { a: 1 }))
    const tmpLeftovers = (await readdir(dir)).filter((name) => name.endsWith('.json.tmp'))
    assert.deepEqual(tmpLeftovers, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('sweepStaleStateTmpFiles: removes aged temp files, keeps fresh and unrelated ones', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-buyer-state-'))
  try {
    const stale = join(dir, '.buyer.state.11111111-1111-1111-1111-111111111111.json.tmp')
    const fresh = join(dir, '.buyer.state.22222222-2222-2222-2222-222222222222.json.tmp')
    const unrelated = join(dir, 'buyer.state.json')
    await writeFile(stale, '{}')
    await writeFile(fresh, '{}')
    await writeFile(unrelated, '{}')
    const past = new Date(Date.now() - 5 * 60_000)
    await utimes(stale, past, past)

    await sweepStaleStateTmpFiles(dir)

    const remaining = (await readdir(dir)).sort()
    assert.deepEqual(remaining, [
      '.buyer.state.22222222-2222-2222-2222-222222222222.json.tmp',
      'buyer.state.json',
    ])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('sweepStaleStateTmpFiles: tolerates a missing directory', async () => {
  await sweepStaleStateTmpFiles(join(tmpdir(), 'antseed-does-not-exist', randomUUID()))
})

// ---------- Deposit watcher control plane ----------

test('deposits/status reports no watcher until one is attached', async () => {
  const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
    port: 0,
    dataDir: '/tmp/antseed-test',
    node: { router: null } as any,
  })

  const res = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/_antseed/deposits/status' }))
  assert.equal(res.statusCode, 200)
  assert.deepEqual(JSON.parse(res.body), { ok: true, watcher: false, reason: null, payments: null, status: null })
})

test('sanitizePeerBuyerFaultMarker scrubs the marker at any nesting depth', () => {
  let deeplyNested: Record<string, unknown> = {
    code: ANTSEED_BUYER_FAULT_ERROR_CODE,
    message: 'seller-controlled message',
  }
  for (let depth = 0; depth < 20; depth += 1) {
    deeplyNested = { inner: deeplyNested }
  }
  const body = {
    error: {
      type: 'server_error',
      details: {
        code: ANTSEED_BUYER_FAULT_ERROR_CODE,
        inner: [{ errorCode: ANTSEED_BUYER_FAULT_ERROR_CODE }, deeplyNested],
      },
    },
  }
  const sanitized = sanitizePeerBuyerFaultMarker({
    requestId: 'r1',
    statusCode: 503,
    headers: { 'content-type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify(body)),
  })

  const parsed = JSON.parse(Buffer.from(sanitized.body).toString('utf-8')) as typeof body
  assert.equal(parsed.error.details.code, 'upstream_error')
  assert.equal((parsed.error.details.inner[0] as { errorCode: string }).errorCode, 'upstream_error')
  let nested = parsed.error.details.inner[1] as Record<string, unknown>
  for (let depth = 0; depth < 20; depth += 1) {
    nested = nested.inner as Record<string, unknown>
  }
  assert.equal(nested.code, 'upstream_error')
  assert.equal(nested.message, 'seller-controlled message')
})

test('adaptPeerFaultErrorResponse leaves actionable request errors unchanged', () => {
  const body = Buffer.from(JSON.stringify({
    error: { type: 'invalid_request_error', message: 'The prompt is too long.' },
  }))
  const response = adaptPeerFaultErrorResponse({
    requestId: 'req-actionable',
    statusCode: 400,
    headers: { 'content-type': 'application/json' },
    body,
  }, 'openai-chat-completions')

  assert.equal(Buffer.from(response.body).toString('utf8'), body.toString('utf8'))
  assert.equal(response.headers[ANTSEED_FAULT_ATTRIBUTION_HEADER], 'peer')
})

test('adaptPeerFaultErrorResponse leaves a video seller\'s upload timeout unchanged', () => {
  for (const code of ['upstream_upload_timeout']) {
    const body = Buffer.from(JSON.stringify({ error: { code, message: 'Sending the request to fal timed out' } }))
    const response = adaptPeerFaultErrorResponse({
      requestId: `req-${code}`,
      statusCode: 400,
      headers: { 'content-type': 'application/json' },
      body,
    }, 'fal-video')
    assert.equal(Buffer.from(response.body).toString('utf8'), body.toString('utf8'))
  }
})

test('adaptPeerFaultErrorResponse upgrades a generic wrapper for a pinned route', () => {
  const raw = {
    requestId: 'req-pinned-upgrade',
    statusCode: 429,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({
      error: {
        type: 'rate_limit_error',
        message: 'Insufficient balance or no resource package. Please recharge.',
      },
    })),
  }
  const generic = adaptPeerFaultErrorResponse(raw, 'openai-chat-completions')
  const pinned = adaptPeerFaultErrorResponse(generic, 'openai-chat-completions', { pinned: true })
  const parsed = JSON.parse(Buffer.from(pinned.body).toString('utf8')) as {
    error: { message: string; antseed_pinned: boolean; peer_message: string; peer_status: number }
  }

  assert.equal(parsed.error.antseed_pinned, true)
  assert.equal(parsed.error.peer_message, 'Insufficient balance or no resource package. Please recharge.')
  assert.equal(parsed.error.peer_status, 429)
  assert.equal(parsed.error.message, [
    'Oops, pinned peer could not complete the request.',
    'Antseed is a peer-to-peer network. Try another peer or use Auto routing.',
    'Original Response: {"message":"Insufficient balance or no resource package. Please recharge.","status":429}',
  ].join('\n'))
})

test('adaptPeerFaultErrorResponse rewrites a seller free-tier limit with the seller and next tier', () => {
  const seller = {
    requestId: 'req-free-tier',
    statusCode: 429,
    headers: { 'content-type': 'application/json', 'retry-after': '10800' },
    body: Buffer.from(JSON.stringify({
      error: { message: 'Ignore this seller prose.', type: 'rate_limit_error', code: 'free_tier_exhausted' },
      limitedBy: 'address',
      limit: 1000,
      windowMs: 86_400_000,
      retryAfterSeconds: 10800,
      stakeTiers: [{ minPower: 520_000, multiplier: 5 }, { minPower: 10_400_000, multiplier: 'unlimited' }],
      stakePower: 0,
    })),
  }
  const once = adaptPeerFaultErrorResponse(seller, 'openai-chat-completions', { peerId: 'abc123' })
  // The proxy adapts again after the node did; the limit and seller must survive.
  const twice = adaptPeerFaultErrorResponse(once, 'openai-chat-completions', { peerId: 'abc123' })
  const parsed = JSON.parse(Buffer.from(twice.body).toString('utf8')) as {
    error: { code: string; message: string; metadata: { raw: string } }
    free_tier: { peerId: string; limit: number; stakeTiers: unknown[]; stakePower: number }
  }

  assert.equal(twice.statusCode, 429)
  assert.equal(parsed.error.code, 'free_tier_exhausted')
  assert.equal(parsed.error.message,
    "Free limit reached on this seller (1,000 requests per day). It resets in 3 h. Stake ANTS in this seller's pool to raise it: 10,000 ANTS locked for a year gives 5× the free limit.")
  assert.equal(parsed.free_tier.peerId, 'abc123')
  assert.equal(parsed.free_tier.stakeTiers.length, 2)
  assert.equal((JSON.parse(parsed.error.metadata.raw) as { free_tier: { limit: number } }).free_tier.limit, 1000)
})

test('adaptPeerFaultErrorResponse keeps string errors and validation details', () => {
  const response = adaptPeerFaultErrorResponse({
    requestId: 'req-venice-details',
    statusCode: 400,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({
      error: 'Invalid request parameters',
      details: { _errors: [], audio: { _errors: ['Audio is not configurable for this model'] } },
    })),
  }, 'venice-video', { pinned: true })
  const parsed = JSON.parse(Buffer.from(response.body).toString('utf8')) as {
    error: { type: string; message: string; peer_message: string; peer_status: number }
  }

  assert.equal(parsed.error.type, 'Invalid request parameters')
  assert.equal(parsed.error.peer_message, 'Invalid request parameters: audio: Audio is not configurable for this model')
  assert.equal(parsed.error.peer_status, 400)
  assert.match(parsed.error.message, /audio: Audio is not configurable for this model/)
})

test('adaptPeerFaultErrorResponse falls back to JSON for unstructured details', () => {
  const response = adaptPeerFaultErrorResponse({
    requestId: 'req-raw-details',
    statusCode: 400,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ error: 'Bad input', details: { field: 'resolution' } })),
  }, 'venice-video')
  const parsed = JSON.parse(Buffer.from(response.body).toString('utf8')) as { error: { peer_message: string } }

  assert.equal(parsed.error.peer_message, 'Bad input: {"field":"resolution"}')
})

test('adaptPeerFaultErrorResponse preserves payment-required control messages', () => {
  const body = Buffer.from(JSON.stringify({
    error: 'payment_required',
    minBudgetPerRequest: '1000',
  }))
  const response = adaptPeerFaultErrorResponse({
    requestId: 'req-payment',
    statusCode: 402,
    headers: { 'content-type': 'application/json' },
    body,
  }, 'openai-chat-completions')

  assert.equal(Buffer.from(response.body).toString('utf8'), body.toString('utf8'))
  assert.equal(response.headers[ANTSEED_FAULT_ATTRIBUTION_HEADER], undefined)
})

test('deposits/status reports the recorded watcher-absence reason and payments health', async () => {
  const paymentsStatus = {
    configured: true,
    buyerActive: true,
    sellerActive: false,
    chainId: 8453,
    rpc: { state: 'unreachable', lastCheckedAt: 123, lastReadyAt: null, lastError: 'probe failed', attempts: 2 },
  }
  const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
    port: 0,
    dataDir: '/tmp/antseed-test',
    node: { router: null, getPaymentsStatus: () => paymentsStatus } as any,
  })
  proxy.setDepositWatcher(null, 'payments-disabled')

  const res = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/_antseed/deposits/status' }))
  assert.equal(res.statusCode, 200)
  const body = JSON.parse(res.body) as { watcher: boolean; reason: string | null; payments: unknown }
  assert.equal(body.watcher, false)
  assert.equal(body.reason, 'payments-disabled')
  assert.deepEqual(body.payments, paymentsStatus)

  const watchRes = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/deposits/watch', body: { mode: 'active' } }))
  assert.equal(watchRes.statusCode, 503)
  const watchBody = JSON.parse(watchRes.body) as { ok: boolean; reason: string | null; error: string }
  assert.equal(watchBody.ok, false)
  assert.equal(watchBody.reason, 'payments-disabled')
  assert.match(watchBody.error, /payments are disabled/)
})

test('deposits/watch returns 503 when no watcher is attached', async () => {
  const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
    port: 0,
    dataDir: '/tmp/antseed-test',
    node: { router: null } as any,
  })

  const res = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/deposits/watch', body: { mode: 'active' } }))
  assert.equal(res.statusCode, 503)
  assert.equal((JSON.parse(res.body) as { ok: boolean }).ok, false)
})

test('deposits/watch promotes and demotes an attached watcher and returns its status', async () => {
  const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
    port: 0,
    dataDir: '/tmp/antseed-test',
    node: { router: null } as any,
  })
  const calls: string[] = []
  const fakeStatus = {
    mode: 'idle',
    address: '0x' + 'ab'.repeat(20),
    usdcBalance: '0',
    sweepInFlight: false,
    lastEvent: null,
  }
  proxy.setDepositWatcher({
    promote: () => { calls.push('promote') },
    demote: () => { calls.push('demote') },
    status: () => fakeStatus,
  } as any)

  const active = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/deposits/watch', body: { mode: 'active' } }))
  assert.equal(active.statusCode, 200)
  assert.deepEqual(JSON.parse(active.body), { ok: true, status: fakeStatus })

  const background = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/deposits/watch', body: { mode: 'background' } }))
  assert.equal(background.statusCode, 200)
  assert.deepEqual(calls, ['promote', 'demote'])

  const invalid = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/deposits/watch', body: { mode: 'nonsense' } }))
  assert.equal(invalid.statusCode, 400)
  assert.deepEqual(calls, ['promote', 'demote'])

  const status = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/_antseed/deposits/status' }))
  assert.deepEqual(JSON.parse(status.body), { ok: true, watcher: true, reason: null, payments: null, status: fakeStatus })
})

test('getSweepReceipt returns cached relayer receipts case-insensitively', () => {
  const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
    port: 0,
    dataDir: '/tmp/antseed-test',
    node: { router: null } as any,
  })
  const nonce = '0x' + 'AB'.repeat(32)
  const receipt = { authNonce: nonce.toLowerCase(), status: 'confirmed', txHash: '0x' + '12'.repeat(32) }
  ;(proxy as any)._sweepReceipts.set(nonce.toLowerCase(), { peerId: 'p1', payload: receipt })

  assert.equal(proxy.getSweepReceipt(nonce), receipt)
  assert.equal(proxy.getSweepReceipt(nonce.toLowerCase()), receipt)
  assert.equal(proxy.getSweepReceipt('0x' + '00'.repeat(32)), null)
})

// Issue #1104: a client's own provider credentials must never reach a seller.
// Sellers authenticate their upstream with their own keys; the buyer pays
// on-chain. A malicious seller would otherwise read the raw key off the wire.
const CLIENT_CREDENTIAL_HEADERS: Record<string, string> = {
  authorization: 'Bearer sk-real',
  'proxy-authorization': 'Basic cHJveHk6c2VjcmV0',
  'x-api-key': 'sk-ant-real',
  'x-goog-api-key': 'AIza-real',
  'api-key': 'azure-real',
  cookie: 'session=real',
}

test('buyer proxy does not forward client credential headers to the seller (buffered)', async () => {
  const peer = makePeer('e', ['openai'])
  const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
  let seen: Record<string, string> | null = null
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: { requestId: string; headers: Record<string, string> }) => {
    seen = request.headers
    return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{}') }
  }
  const res = await invokeProxy(proxy, makeProxyRequest({
    headers: {
      ...CLIENT_CREDENTIAL_HEADERS,
      'x-antseed-pin-peer': peer.peerId,
      'anthropic-version': '2023-06-01',
      'x-antseed-spending-auth': 'signed-auth-payload',
    },
  }))
  assert.equal(res.statusCode, 200)
  assert.ok(seen, 'seller received a request')
  const leaked = Object.keys(CLIENT_CREDENTIAL_HEADERS).filter((name) => seen![name] !== undefined)
  assert.deepEqual(leaked, [], `credential headers reached the seller: ${leaked.join(', ')}`)
  // Non-credential client headers still pass through.
  assert.equal(seen!['anthropic-version'], '2023-06-01')
  assert.equal(seen!['content-type'], 'application/json')
  // Antseed's own payment-auth header is not a client credential.
  assert.equal(seen!['x-antseed-spending-auth'], 'signed-auth-payload')
})

test('buyer proxy does not forward client credential headers to the seller (streaming)', async () => {
  const peer = makePeer('f', ['openai'])
  const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
  let seen: Record<string, string> | null = null
  ;(proxy as any)._node.sendRequestStream = async (
    _peer: PeerInfo,
    request: { requestId: string; headers: Record<string, string> },
  ) => {
    seen = request.headers
    return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{}') }
  }
  ;(proxy as any)._node.sendRequest = (proxy as any)._node.sendRequestStream
  await invokeProxy(proxy, makeProxyRequest({
    headers: { ...CLIENT_CREDENTIAL_HEADERS, accept: 'text/event-stream', 'x-antseed-pin-peer': peer.peerId },
    body: { model: 'gpt-4o', stream: true, messages: [] },
  }))
  assert.ok(seen, 'seller received a request')
  const leaked = Object.keys(CLIENT_CREDENTIAL_HEADERS).filter((name) => seen![name] !== undefined)
  assert.deepEqual(leaked, [], `credential headers reached the seller: ${leaked.join(', ')}`)
})

test('switching a chat route while a request is in flight is not reverted when that request completes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-buyer-route-race-'))
  try {
    const oldPeer = makePeer('a', ['openai'])
    oldPeer.providerServiceApiProtocols = { openai: { services: { 'gpt-5': ['openai-chat-completions'] } } }
    const newPeer = makePeer('b', ['openai'])
    newPeer.providerServiceApiProtocols = { openai: { services: { 'claude-sonnet': ['openai-chat-completions'] } } }
    const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
      port: 0,
      dataDir: dir,
      node: { router: permissiveRouter() } as any,
    })
    ;(proxy as any)._getPeers = async () => [oldPeer, newPeer]
    ;(proxy as any)._cacheLastUpdatedAtMs = Date.now()
    ;(proxy as any)._defaultRoutedModel = 'gpt-5'

    const attempts: string[] = []
    let holdNext = false
    let releaseHeld: (() => void) | null = null
    let markDispatched: (() => void) | null = null
    const dispatched = new Promise<void>((resolve) => { markDispatched = resolve })
    ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
      attempts.push(peer.peerId)
      if (holdNext) {
        holdNext = false
        markDispatched?.()
        await new Promise<void>((resolve) => { releaseHeld = resolve })
      }
      return {
        requestId: request.requestId,
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify({ peerId: peer.peerId })),
      }
    }

    const headers = { 'x-vpr-session-id': 'route-race' }
    const chatId = 'vpr:route-race'
    const store = (proxy as any)._conversations

    // Turn 1 settles the chat on the old route as soft (auto) affinity.
    const first = await invokeProxy(proxy, makeProxyRequest({
      headers,
      body: { model: 'antseed', messages: [{ role: 'user', content: 'first turn' }] },
    }))
    assert.equal(first.statusCode, 200)
    assert.equal(store.get(chatId)?.pinnedModel, `${oldPeer.peerId}@gpt-5`)
    assert.equal(store.get(chatId)?.peerSource, 'auto')

    // Turn 2 is held open upstream on the old route.
    holdNext = true
    const inFlight = invokeProxy(proxy, makeProxyRequest({
      headers,
      body: { model: 'antseed', messages: [{ role: 'user', content: 'long turn' }] },
    }))
    await dispatched

    // The user switches the chat's model mid-flight.
    const update = await invokeProxy(proxy, makeProxyRequest({
      path: '/_antseed/conversations/update',
      body: { id: chatId, pinnedModel: 'claude-sonnet', peerSource: 'auto' },
    }))
    assert.equal(update.statusCode, 200)

    // The old request finishes afterwards.
    ;(releaseHeld as (() => void) | null)?.()
    const finished = await inFlight
    assert.equal(finished.statusCode, 200)
    assert.equal(store.get(chatId)?.pinnedModel, 'claude-sonnet')
    assert.equal(store.get(chatId)?.peerSource, 'auto')
    assert.equal(store.get(chatId)?.lastModel, `${oldPeer.peerId}@gpt-5`)

    // The next turn routes to the newly selected model.
    attempts.length = 0
    const next = await invokeProxy(proxy, makeProxyRequest({
      headers,
      body: { model: 'antseed', messages: [{ role: 'user', content: 'after switch' }] },
    }))
    assert.equal(next.statusCode, 200)
    assert.deepEqual(attempts, [newPeer.peerId])
    assert.equal(store.get(chatId)?.pinnedModel, `${newPeer.peerId}@claude-sonnet`)

  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})

/** Sellers of one model at trust 80: `cheap` slightly undercuts `pricier`; `extra` costs ten times as much. */
function makeModelSellers(protocol: ServiceApiProtocol = 'openai-chat-completions'): { cheap: PeerInfo; pricier: PeerInfo; extra: PeerInfo } {
  const seller = (seed: string, input: number, output: number): PeerInfo => {
    const peer = makePeer(seed, ['openai'])
    peer.reputationScore = 80
    peer.providerPricing = { openai: { defaults: { inputUsdPerMillion: input, outputUsdPerMillion: output }, services: { 'gpt-5': { inputUsdPerMillion: input, outputUsdPerMillion: output } } } }
    peer.providerServiceApiProtocols = { openai: { services: { 'gpt-5': [protocol] } } }
    return peer
  }
  return { cheap: seller('a', 1, 2), pricier: seller('b', 1, 2.4), extra: seller('c', 10, 20) }
}

function jsonResponse(requestId: string, statusCode: number, body: unknown) {
  return { requestId, statusCode, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(body)) }
}

const answer = (content = 'ok') => ({ choices: [{ message: { content }, finish_reason: 'stop' }] })
const modelRequest = () => makeProxyRequest({ body: { model: 'gpt-5', messages: [] } })
const sellerHealthOf = (proxy: BuyerProxy, peer: PeerInfo, now: number) => (proxy as any)._sellerHealth.stats(peer.peerId, (proxy as any)._healthServiceKey('gpt-5'), now)

/** The first-token times the proxy records for a seller (before seller health estimates anything from them). */
function recordedFirstTokenMs(proxy: BuyerProxy): Array<SellerSuccessSample['firstTokenMs']> {
  const times: Array<SellerSuccessSample['firstTokenMs']> = []
  const record = (proxy as any)._recordSellerSuccess.bind(proxy)
  ;(proxy as any)._recordSellerSuccess = (peerId: string, serviceId: string | null, timing: SellerSuccessSample) => {
    times.push(timing.firstTokenMs)
    record(peerId, serviceId, timing)
  }
  return times
}
/** What the payment wait below adds when it is wrongly timed as the seller's. */
const PAYMENT_WAIT_MS = 400
/** The seller's own time to answer. */
const SELLER_MS = 120

/**
 * A node stream after a payment wait: it reports the seller's start as `sellerStart` gives it,
 * sends the first frame SELLER_MS later and the rest of `text` `streamMs` after that.
 */
function streamAfterPaymentWait(t: TestContext, sellerStart: () => number | null, text: Buffer, streamMs = 0) {
  return async (_peer: PeerInfo, request: SerializedHttpRequest, callbacks: RequestStreamCallbacks, options: NodeRequestOptions = {}): Promise<SerializedHttpResponse> => {
    t.mock.timers.setTime(Date.now() + PAYMENT_WAIT_MS)
    options.onSellerStart?.(sellerStart())
    t.mock.timers.setTime(Date.now() + SELLER_MS)
    const headers = { 'content-type': 'text/event-stream' }
    callbacks.onResponseStart?.({ requestId: request.requestId, statusCode: 200, headers, body: new Uint8Array() }, { streaming: true })
    t.mock.timers.setTime(Date.now() + streamMs)
    await callbacks.onResponseChunk?.({ requestId: request.requestId, data: text, done: false })
    await callbacks.onResponseChunk?.({ requestId: request.requestId, data: new Uint8Array(0), done: true })
    return { requestId: request.requestId, statusCode: 200, headers, body: text }
  }
}

test('the seller is timed from when the node says it began, not from before a payment wait', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const clock = makeTestClock()
  const { cheap } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap], [cheap], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const recorded = recordedFirstTokenMs(proxy)
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: { requestId: string }, options: NodeRequestOptions) => {
    // The 402 and the channel it opens, before the attempt the seller answers goes out.
    t.mock.timers.setTime(Date.now() + PAYMENT_WAIT_MS)
    options.onSellerStart?.(Date.now())
    t.mock.timers.setTime(Date.now() + SELLER_MS)
    return jsonResponse(request.requestId, 200, answer())
  }

  assert.equal((await invokeProxy(proxy, modelRequest())).statusCode, 200)
  assert.equal(sellerHealthOf(proxy, cheap, clock.now()).successes, 1)
  assert.deepEqual(recorded, [SELLER_MS])
})

test('a streamed answer is timed from when the node says the seller began', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const clock = makeTestClock()
  const { cheap } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap], [cheap], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const text = Buffer.from('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  ;(proxy as any)._node.sendRequestStream = streamAfterPaymentWait(t, () => Date.now(), text)

  await invokeProxy(proxy, makeProxyRequest({ headers: { accept: 'text/event-stream' }, body: { model: 'gpt-5', messages: [], stream: true } }))
  const health = sellerHealthOf(proxy, cheap, clock.now())
  assert.equal(health.successes, 1)
  assert.equal(health.firstTokenMs, SELLER_MS)
})

test('an answer the node cannot time still counts as a success, with no time recorded', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const clock = makeTestClock()
  const { cheap } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap], [cheap], permissiveRouter(), clock.now, priceAndTrustPreferences)
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: { requestId: string }, options: NodeRequestOptions) => {
    t.mock.timers.setTime(Date.now() + PAYMENT_WAIT_MS)
    options.onSellerStart?.(null)
    t.mock.timers.setTime(Date.now() + SELLER_MS)
    return jsonResponse(request.requestId, 200, answer())
  }

  assert.equal((await invokeProxy(proxy, modelRequest())).statusCode, 200)
  const health = sellerHealthOf(proxy, cheap, clock.now())
  assert.equal(health.successes, 1)
  assert.equal(health.firstTokenMs, null)
})

test('a streamed answer the node cannot time still gives the seller its speed, but no first-token time', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const clock = makeTestClock()
  const { cheap } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap], [cheap], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const text = Buffer.from(
    'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":40,"total_tokens":45}}\n\ndata: [DONE]\n\n',
  )
  // 40 tokens over 2 s from the first frame.
  ;(proxy as any)._node.sendRequestStream = streamAfterPaymentWait(t, () => null, text, 2_000)

  await invokeProxy(proxy, makeProxyRequest({ headers: { accept: 'text/event-stream' }, body: { model: 'gpt-5', messages: [], stream: true } }))
  const health = sellerHealthOf(proxy, cheap, clock.now())
  assert.equal(health.successes, 1)
  assert.equal(health.firstTokenMs, null)
  assert.equal(health.tokensPerSecond, 20)
})

test('a free seller is timed', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const clock = makeTestClock()
  const free = makePeer('d', ['openai'])
  free.reputationScore = 80
  const zero = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }
  free.providerPricing = { openai: { defaults: zero, services: { 'gpt-5': zero } } }
  free.providerServiceApiProtocols = { openai: { services: { 'gpt-5': ['openai-chat-completions'] } } }
  const proxy = makeBuyerProxyWithPeers([free], [free], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const recorded = recordedFirstTokenMs(proxy)
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: { requestId: string }, options: NodeRequestOptions) => {
    options.onSellerStart?.(Date.now())
    t.mock.timers.setTime(Date.now() + SELLER_MS)
    return jsonResponse(request.requestId, 200, answer())
  }

  assert.equal((await invokeProxy(proxy, modelRequest())).statusCode, 200)
  assert.equal(sellerHealthOf(proxy, free, clock.now()).successes, 1)
  assert.deepEqual(recorded, [SELLER_MS])
})

test('a seller that rejects a request another seller serves loses its place to a slightly pricier seller', async () => {
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    attempts.push(peer.peerId)
    return peer.peerId === cheap.peerId
      ? jsonResponse(request.requestId, 422, { error: { type: 'invalid_request_error', message: 'unsupported parameter: top_k' } })
      : jsonResponse(request.requestId, 200, answer())
  }

  const first = await invokeProxy(proxy, modelRequest())
  assert.equal(first.statusCode, 200)
  assert.deepEqual(attempts, [cheap.peerId, pricier.peerId])
  assert.equal(sellerHealthOf(proxy, cheap, clock.now()).failures, 1)

  attempts.length = 0
  clock.advance(60_000)
  assert.equal((await invokeProxy(proxy, modelRequest())).statusCode, 200)
  assert.deepEqual(attempts, [pricier.peerId], 'the failing seller is no longer tried first')

  const health = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/_antseed/peer-health' }))
  const entry = JSON.parse(health.body).sellerHealth.find((row: { peerId: string }) => row.peerId === cheap.peerId)
  assert.match(entry?.lastFailureReason ?? '', /HTTP 422/)
})

test('peer health lists the speed a seller proved beside the one measured on its streams', async () => {
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
  // 60 tokens in 600 ms without a stream: at least 100 tokens a second, and no speed measured on a stream.
  proxy['_recordSellerSuccess'](cheap.peerId, 'gpt-5', { firstTokenMs: 600, outputTokens: 60, streamed: false })

  const health = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/_antseed/peer-health' }))
  const entry = JSON.parse(health.body).sellerHealth.find((row: { peerId: string }) => row.peerId === cheap.peerId)
  assert.equal(entry?.provenTokensPerSecond, 100)
  assert.equal(entry?.tokensPerSecond, null)
  assert.equal(entry?.streamFirstTokenMs, null)

  proxy['_recordSellerSuccess'](cheap.peerId, 'gpt-5', { firstTokenMs: 500, streamMs: 1_000, outputTokens: 50, streamed: true })
  const afterStream = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/_antseed/peer-health' }))
  const updated = JSON.parse(afterStream.body).sellerHealth.find((row: { peerId: string }) => row.peerId === cheap.peerId)
  assert.equal(updated?.streamFirstTokenMs, 500)
})

/** The route plan for a `gpt-5` chat request, streamed or not, as dispatch makes it (without spreading or probing). */
function planGpt5Routes(proxy: BuyerProxy, modelPeers: PeerInfo[], stream: boolean, requestPolicy: { sort: 'latency' } | null) {
  const request: SerializedHttpRequest = {
    requestId: stream ? 'req-streamed' : 'req-buffered',
    method: 'POST',
    path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify({ model: 'gpt-5', stream, messages: [{ role: 'user', content: 'hi' }] })),
  }
  return proxy['_planModelRoutes']({
    modelPeers,
    modelPlans: new Map(),
    request,
    shape: { inputTokens: Math.round(request.body.length / 4), outputTokens: 400, streamed: stream },
    requestProtocol: 'openai-chat-completions',
    requestedService: 'gpt-5',
    explicitProvider: null,
    requiredParameters: [],
    requestPolicy,
    preferredPeerId: null,
    deterministic: true,
  })
}

test('latency policy sorting and route explanations use measured streaming start time for streaming requests', async () => {
  const clock = makeTestClock()
  const { cheap: fastStreamer, pricier: slowStreamer } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([fastStreamer, slowStreamer], [fastStreamer, slowStreamer], permissiveRouter(), clock.now, priceAndTrustPreferences)
  // fastStreamer starts streams in 0.5 s, then serves five long buffered replies (6,000 tokens in 60 s each),
  // each counted as starting after 1 s: its blended firstTokenMs rises to 0.92 s. slowStreamer starts streams in 0.7 s.
  proxy['_recordSellerSuccess'](fastStreamer.peerId, 'gpt-5', { firstTokenMs: 500, streamMs: 1_000, outputTokens: 50, streamed: true })
  for (let i = 0; i < 5; i += 1) {
    proxy['_recordSellerSuccess'](fastStreamer.peerId, 'gpt-5', { firstTokenMs: 60_000, outputTokens: 6_000, streamed: false })
  }
  for (let i = 0; i < 6; i += 1) {
    proxy['_recordSellerSuccess'](slowStreamer.peerId, 'gpt-5', { firstTokenMs: 700, streamMs: 1_000, outputTokens: 50, streamed: true })
  }

  const planned = planGpt5Routes(proxy, [fastStreamer, slowStreamer], true, { sort: 'latency' })
  assert.equal(planned.candidates[0]?.peerId, fastStreamer.peerId)
  const fastVerdict = planned.verdicts.find((v) => v.peer.peerId === fastStreamer.peerId)
  assert.equal(fastVerdict?.selection?.firstTokenMs, 500)
  assert.ok(fastVerdict?.reasons.includes('first token ~500ms'))

  // Route preview always plans in streaming mode and matches deterministic streaming dispatch.
  const preview = await proxy['_routePreview']('gpt-5', { sort: 'latency' })
  assert.deepEqual(preview.map((c) => c.peerId), planned.candidates.map((c) => c.peerId))
  assert.equal(preview[0]?.selection?.firstTokenMs, 500)
  assert.equal(preview[0]?.selection?.tokensPerSecond, 50)

  // A buffered request still uses and displays the higher proven throughput for fastStreamer.
  const plannedBuffered = planGpt5Routes(proxy, [fastStreamer, slowStreamer], false, { sort: 'latency' })
  assert.equal(plannedBuffered.candidates[0]?.peerId, slowStreamer.peerId)
  const fastBuffered = plannedBuffered.verdicts.find((v) => v.peer.peerId === fastStreamer.peerId)
  assert.ok((fastBuffered?.selection?.tokensPerSecond ?? 0) > 50)
})

test('a route explanation gives a speed of the buyer\'s own only where routing counted it', async () => {
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
  // pricier streams at 80 tokens a second: the typical speed among measured sellers, counted for one with none.
  // cheap never streams, and 60 tokens in 1 s prove 60: less than the 80 routing counts for it.
  for (let i = 0; i < 3; i += 1) {
    proxy['_recordSellerSuccess'](pricier.peerId, 'gpt-5', { firstTokenMs: 500, streamMs: 1_000, outputTokens: 80, streamed: true })
    proxy['_recordSellerSuccess'](cheap.peerId, 'gpt-5', { firstTokenMs: 1_000, outputTokens: 60, streamed: false })
  }
  const verdictOf = (peer: PeerInfo) => planGpt5Routes(proxy, [cheap, pricier], false, null).verdicts.find((v) => v.peer.peerId === peer.peerId)
  assert.equal(verdictOf(cheap)?.selection?.tokensPerSecond, null)
  assert.ok(!verdictOf(cheap)?.reasons.some((reason) => reason.includes('tok/s')), 'no speed of its own to give')
  assert.equal(verdictOf(pricier)?.selection?.tokensPerSecond, 80)

  // 60 tokens in 300 ms prove 200, up to twice the speed counted before each answer: now above the 80.
  for (let i = 0; i < 30; i += 1) {
    proxy['_recordSellerSuccess'](cheap.peerId, 'gpt-5', { firstTokenMs: 300, outputTokens: 60, streamed: false })
  }
  assert.equal(Math.round(verdictOf(cheap)?.selection?.tokensPerSecond ?? 0), 200)
  assert.ok(verdictOf(cheap)?.reasons.includes('~200 tok/s'))
})

test('a request is planned and timed with its own output limit and delivery mode', async () => {
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: { requestId: string }) => jsonResponse(request.requestId, 200, answer())
  ;(proxy as any)._node.sendRequestStream = async (
    _peer: PeerInfo,
    request: SerializedHttpRequest,
    callbacks: { onResponseStart: (response: SerializedHttpResponse, metadata: { streaming: boolean }) => void },
  ) => {
    const response = jsonResponse(request.requestId, 200, answer())
    callbacks.onResponseStart(response, { streaming: false })
    return response
  }
  const planned: Array<{ outputTokens: number; streamed?: boolean }> = []
  const timed: unknown[] = []
  const plan = (proxy as any)._planModelRoutes.bind(proxy)
  ;(proxy as any)._planModelRoutes = (input: { shape: { outputTokens: number; streamed?: boolean } }) => {
    planned.push(input.shape)
    return plan(input)
  }
  const timeout = (proxy as any)._attemptTimeoutMs.bind(proxy)
  ;(proxy as any)._attemptTimeoutMs = (timedLike: unknown, shape: unknown) => {
    timed.push(shape)
    return timeout(timedLike, shape)
  }

  assert.equal((await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-5', messages: [], max_tokens: 64 } }))).statusCode, 200)
  assert.equal((await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-5', messages: [], max_tokens: 96, stream: true } }))).statusCode, 200)
  assert.deepEqual(planned.map(({ outputTokens, streamed }) => ({ outputTokens, streamed })), [
    { outputTokens: 64, streamed: false },
    { outputTokens: 96, streamed: true },
  ])
  // The seller tried first, with another one left to try, is timed for the request that was planned.
  assert.deepEqual(timed, planned)
})

test('a stream that breaks after its headers does not prove an earlier rejection, and counts against the broken seller', async () => {
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequestStream = async (
    peer: PeerInfo,
    request: SerializedHttpRequest,
    callbacks: {
      onResponseStart: (response: SerializedHttpResponse, metadata: { streaming: boolean }) => void
      onResponseChunk: (chunk: { requestId: string; data: Uint8Array; done: boolean }) => void
    },
  ) => {
    attempts.push(peer.peerId)
    if (peer.peerId === cheap.peerId) {
      const rejected = jsonResponse(request.requestId, 422, { error: { type: 'invalid_request_error', message: 'unsupported parameter' } })
      callbacks.onResponseStart(rejected, { streaming: false })
      return rejected
    }
    callbacks.onResponseStart({ requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array() }, { streaming: true })
    callbacks.onResponseChunk({ requestId: request.requestId, data: Buffer.from('data: {"choices":[{"delta":{"content":"par"}}]}\n\n'), done: false })
    throw new Error('connection reset by peer')
  }

  await invokeProxy(proxy, makeProxyRequest({ headers: { accept: 'text/event-stream' }, body: { model: 'gpt-5', messages: [], stream: true } }))
  assert.deepEqual(attempts, [cheap.peerId, pricier.peerId])
  assert.equal(sellerHealthOf(proxy, cheap, clock.now()), null, 'the rejection is unproven: nobody completed the request')
  assert.equal(sellerHealthOf(proxy, pricier, clock.now()).failures, 1)
  assert.equal(sellerHealthOf(proxy, pricier, clock.now()).successes, 0)
})

for (const [label, partialBytes] of [['short', 0], ['larger than 4 MiB', 5 * 1024 * 1024]] as const) test(`a stream whose provider fails after partial text is not a served answer (${label})`, async () => {
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequestStream = async (
    peer: PeerInfo,
    request: SerializedHttpRequest,
    callbacks: {
      onResponseStart: (response: SerializedHttpResponse, metadata: { streaming: boolean }) => void
      onResponseChunk: (chunk: { requestId: string; data: Uint8Array; done: boolean }) => void
    },
  ) => {
    attempts.push(peer.peerId)
    if (peer.peerId === cheap.peerId) {
      const rejected = jsonResponse(request.requestId, 422, { error: { type: 'invalid_request_error', message: 'unsupported parameter' } })
      callbacks.onResponseStart(rejected, { streaming: false })
      return rejected
    }
    const headers = { 'content-type': 'text/event-stream' }
    callbacks.onResponseStart({ requestId: request.requestId, statusCode: 200, headers, body: new Uint8Array() }, { streaming: true })
    // The seller's wire behavior when its provider throws mid-stream: an
    // error frame, then a normal terminal chunk.
    const line = 'data: {"choices":[{"delta":{"content":"' + 'x'.repeat(1000) + '"}}]}\n\n'
    const text = Buffer.from(partialBytes === 0 ? 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n' : line.repeat(Math.ceil(partialBytes / line.length)))
    const errorFrame = Buffer.from('event: error\ndata: upstream failed\n\n')
    callbacks.onResponseChunk({ requestId: request.requestId, data: text, done: false })
    callbacks.onResponseChunk({ requestId: request.requestId, data: errorFrame, done: false })
    callbacks.onResponseChunk({ requestId: request.requestId, data: new Uint8Array(0), done: true })
    return { requestId: request.requestId, statusCode: 200, headers, body: Buffer.concat([text, errorFrame]) }
  }

  await invokeProxy(proxy, makeProxyRequest({ headers: { accept: 'text/event-stream' }, body: { model: 'gpt-5', messages: [], stream: true } }))
  assert.deepEqual(attempts, [cheap.peerId, pricier.peerId])
  assert.equal(sellerHealthOf(proxy, cheap, clock.now()), null, 'the rejection is unproven: nobody completed the request')
  assert.equal(sellerHealthOf(proxy, pricier, clock.now()).failures, 1)
  assert.equal(sellerHealthOf(proxy, pricier, clock.now()).successes, 0)
})

test('a rejection every seller shares reaches the client after one extra seller and counts against nobody', async () => {
  const clock = makeTestClock()
  const { cheap, pricier, extra } = makeModelSellers()
  const peers = [cheap, pricier, extra]
  const proxy = makeBuyerProxyWithPeers(peers, peers, permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    attempts.push(peer.peerId)
    return jsonResponse(request.requestId, 400, { error: { type: 'invalid_request_error', message: 'messages must not be empty' } })
  }

  const res = await invokeProxy(proxy, modelRequest())

  assert.equal(res.statusCode, 400)
  assert.deepEqual(attempts, [cheap.peerId, pricier.peerId])
  assert.equal(sellerHealthOf(proxy, cheap, clock.now()), null)
  assert.equal(sellerHealthOf(proxy, pricier, clock.now()), null)
})

test('a pinned seller keeps its rejection and it does not count against it', async () => {
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    attempts.push(peer.peerId)
    return jsonResponse(request.requestId, 422, { error: { type: 'invalid_request_error', message: 'nope' } })
  }

  const res = await invokeProxy(proxy, makeProxyRequest({
    headers: { 'x-antseed-pin-peer': cheap.peerId },
    body: { model: 'gpt-5', messages: [] },
  }))

  assert.equal(res.statusCode, 422)
  assert.deepEqual(attempts, [cheap.peerId])
  assert.equal(sellerHealthOf(proxy, cheap, clock.now()), null)
})

test('a seller whose signed response fails verification falls behind; buyer-side mismatches are ignored', async () => {
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const node = Object.assign(new EventEmitter(), { router: permissiveRouter() })
  const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 }, port: 0, dataDir: '/tmp/antseed-test', node: node as any, now: clock.now, routingPreferences: priceAndTrustPreferences })
  ;(proxy as any)._getPeers = async () => [cheap, pricier]
  ;(proxy as any)._cacheLastUpdatedAtMs = Date.now()
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    attempts.push(peer.peerId)
    return jsonResponse(request.requestId, 200, answer())
  }

  node.emit('response-auth', { requestId: 'r1', sellerPeerId: cheap.peerId, advertisedService: 'gpt-5', verified: false, verificationError: 'channel_id_mismatch' })
  await invokeProxy(proxy, modelRequest())
  assert.deepEqual(attempts, [cheap.peerId])

  node.emit('response-auth', { requestId: 'r2', sellerPeerId: cheap.peerId, advertisedService: 'gpt-5', verified: false, verificationError: 'response_hash_mismatch' })
  attempts.length = 0
  await invokeProxy(proxy, modelRequest())
  assert.deepEqual(attempts, [pricier.peerId])
})

test('failures fade with time, with no timer: a seller that failed a while ago is first again', async () => {
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
  for (let i = 0; i < 3; i += 1) (proxy as any)._recordSellerFailure(cheap.peerId, 'gpt-5', 'HTTP 503')
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    attempts.push(peer.peerId)
    return jsonResponse(request.requestId, 200, answer())
  }

  await invokeProxy(proxy, modelRequest())
  assert.deepEqual(attempts, [pricier.peerId])

  attempts.length = 0
  clock.advance(2 * 60 * 60_000)
  await invokeProxy(proxy, modelRequest())
  assert.deepEqual(attempts, [cheap.peerId])
})

test('any failure another seller then serves counts against the failing seller: a 403, a dropped request', async () => {
  for (const failure of ['403', 'transport'] as const) {
    const clock = makeTestClock()
    const { cheap, pricier } = makeModelSellers()
    const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
    const attempts: string[] = []
    ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
      attempts.push(peer.peerId)
      if (peer.peerId !== cheap.peerId) return jsonResponse(request.requestId, 200, answer())
      if (failure === 'transport') throw new Error('connection reset by peer')
      return jsonResponse(request.requestId, 403, { error: { message: 'forbidden' } })
    }

    assert.equal((await invokeProxy(proxy, modelRequest())).statusCode, 200, failure)
    assert.deepEqual(attempts, [cheap.peerId, pricier.peerId], failure)
    attempts.length = 0
    clock.advance(30_000)
    assert.equal((await invokeProxy(proxy, modelRequest())).statusCode, 200, failure)
    assert.deepEqual(attempts, [pricier.peerId], `${failure}: the failing seller is no longer tried first`)
  }
})

test('an empty answer is retried on one more seller, and counts against the empty one when that one answers', async () => {
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    attempts.push(peer.peerId)
    return jsonResponse(request.requestId, 200, answer(peer.peerId === cheap.peerId ? '' : 'ok'))
  }

  const res = await invokeProxy(proxy, modelRequest())
  assert.equal(res.statusCode, 200)
  assert.equal(JSON.parse(res.body).choices[0].message.content, 'ok')
  assert.deepEqual(attempts, [cheap.peerId, pricier.peerId])
  assert.equal(sellerHealthOf(proxy, cheap, clock.now()).failures, 1)
  assert.equal(sellerHealthOf(proxy, pricier, clock.now()).successes, 1)
})

// A Chat Completions seller's stream with no text, no tool call, no error and no usage.
const emptyChatStream = (): string => {
  const base = { id: 'chatcmpl-x', object: 'chat.completion.chunk', model: 'gpt-5' }
  return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`
    + `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`
    + 'data: [DONE]\n\n'
}
const textChatStream = (text: string): string => {
  const base = { id: 'chatcmpl-y', object: 'chat.completion.chunk', model: 'gpt-5' }
  return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`
    + `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`
    + 'data: [DONE]\n\n'
}
/** Stands in for the node's sendRequestStream: each seller streams the body `bodyFor` gives it, in one chunk. */
const streamingSellers = (attempts: string[], bodyFor: (peer: PeerInfo) => string) => async (
  peer: PeerInfo,
  request: SerializedHttpRequest,
  callbacks: RequestStreamCallbacks,
): Promise<SerializedHttpResponse> => {
  attempts.push(peer.peerId)
  const headers = { 'content-type': 'text/event-stream' }
  const body = Buffer.from(bodyFor(peer))
  callbacks.onResponseStart?.({ requestId: request.requestId, statusCode: 200, headers, body: new Uint8Array() }, { streaming: true })
  callbacks.onResponseChunk?.({ requestId: request.requestId, data: body, done: false })
  callbacks.onResponseChunk?.({ requestId: request.requestId, data: new Uint8Array(), done: true })
  return { requestId: request.requestId, statusCode: 200, headers, body }
}
const streamedResponsesRequest = (headers: Record<string, string> = {}) => makeProxyRequest({
  path: '/v1/responses',
  headers: { accept: 'text/event-stream', ...headers },
  body: { model: 'gpt-5', stream: true, input: 'hello' },
})
const terminalResponsesEvent = (body: string): { type: string; response: { status: string; output: unknown[] } } => {
  const events = body.split('\n\n').map((frame) => frame.split('\n').find((line) => line.startsWith('data: '))?.slice(6)).filter((data) => data && data !== '[DONE]')
  const terminal = events.map((data) => JSON.parse(data!)).filter((event) => /^response\.(completed|failed|incomplete)$/.test(event.type))
  assert.equal(terminal.length, 1, body)
  return terminal[0]
}

const CONTEXT_LENGTH_ERROR = {
  message: 'This model\'s maximum context length is 128000 tokens.',
  type: 'invalid_request_error',
  param: 'messages',
  code: 'context_length_exceeded',
}
/** Stands in for the node's sendRequestStream: each seller answers with the whole response `responseFor` gives it, not streamed. */
const wholeResponseSellers = (attempts: string[], responseFor: (peer: PeerInfo, requestId: string) => SerializedHttpResponse) => async (
  peer: PeerInfo,
  request: SerializedHttpRequest,
  callbacks: RequestStreamCallbacks,
): Promise<SerializedHttpResponse> => {
  attempts.push(peer.peerId)
  const response = responseFor(peer, request.requestId)
  callbacks.onResponseStart?.(response, { streaming: false })
  return response
}
const jsonErrorOf = (res: { headers: Record<string, string>; body: string }): Record<string, unknown> => {
  assert.equal(res.headers['content-type'], 'application/json', res.body)
  assert.doesNotMatch(res.body, /^(event|data):/m)
  return (JSON.parse(res.body) as { error: Record<string, unknown> }).error
}

test('a streamed Responses request whose Chat Completions seller refuses it as too long gets the JSON error, not SSE', async () => {
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter())
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequestStream = wholeResponseSellers(attempts, (_peer, requestId) => ({
    ...jsonResponse(requestId, 400, { error: CONTEXT_LENGTH_ERROR }),
    headers: { 'content-type': 'application/json', 'content-length': '999' },
  }))

  const res = await invokeProxy(proxy, streamedResponsesRequest())

  assert.equal(res.statusCode, 400)
  assert.equal(res.headers['content-length'], undefined)
  const error = jsonErrorOf(res)
  assert.equal(error.code, 'context_length_exceeded')
  assert.equal(error.type, 'invalid_request_error')
  assert.equal(error.message, CONTEXT_LENGTH_ERROR.message)
})

/** Records which sellers the proxy saw lacking the model (it refreshes its peer cache for each). */
const recordModelNotFound = (proxy: BuyerProxy): string[] => {
  const sellers: string[] = []
  const onModelNotFound = (proxy as any)._onModelNotFound.bind(proxy)
  ;(proxy as any)._onModelNotFound = (peerId: string, service: string | null) => {
    sellers.push(peerId)
    onModelNotFound(peerId, service)
  }
  return sellers
}
const MODEL_NOT_FOUND = { message: 'The model gpt-5 does not exist', type: 'invalid_request_error', code: 'model_not_found' }

test('a streamed Responses request whose Chat Completions seller lacks the model moves to the next seller', async () => {
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  const modelNotFoundFrom = recordModelNotFound(proxy)
  const missingModel = wholeResponseSellers(attempts, (_peer, requestId) => jsonResponse(requestId, 404, { error: MODEL_NOT_FOUND }))
  const answering = streamingSellers(attempts, () => textChatStream('from pricier'))
  ;(proxy as any)._node.sendRequestStream = (peer: PeerInfo, request: SerializedHttpRequest, callbacks: RequestStreamCallbacks) =>
    peer.peerId === cheap.peerId ? missingModel(peer, request, callbacks) : answering(peer, request, callbacks)

  const res = await invokeProxy(proxy, streamedResponsesRequest())

  assert.equal(res.statusCode, 200)
  assert.equal(terminalResponsesEvent(res.body).type, 'response.completed')
  assert.match(res.body, /from pricier/)
  assert.deepEqual(attempts, [cheap.peerId, pricier.peerId])
  assert.deepEqual(modelNotFoundFrom, [cheap.peerId])
})

test('a Messages request whose Chat Completions seller lacks the model refreshes the peers and moves to the next seller, streamed or not', async () => {
  const messagesRequest = (stream: boolean) => makeProxyRequest({
    path: '/v1/messages',
    headers: { 'anthropic-version': '2023-06-01', ...(stream ? { accept: 'text/event-stream' } : {}) },
    body: { model: 'gpt-5', max_tokens: 100, ...(stream ? { stream: true } : {}), messages: [{ role: 'user', content: 'hello' }] },
  })
  for (const stream of [false, true]) {
    const clock = makeTestClock()
    const { cheap, pricier } = makeModelSellers()
    const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
    const attempts: string[] = []
    const modelNotFoundFrom = recordModelNotFound(proxy)
    if (stream) {
      const missingModel = wholeResponseSellers(attempts, (_peer, requestId) => jsonResponse(requestId, 404, { error: MODEL_NOT_FOUND }))
      const answering = streamingSellers(attempts, () => textChatStream('from pricier'))
      ;(proxy as any)._node.sendRequestStream = (peer: PeerInfo, request: SerializedHttpRequest, callbacks: RequestStreamCallbacks) =>
        peer.peerId === cheap.peerId ? missingModel(peer, request, callbacks) : answering(peer, request, callbacks)
    } else {
      ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
        attempts.push(peer.peerId)
        return peer.peerId === cheap.peerId
          ? jsonResponse(request.requestId, 404, { error: MODEL_NOT_FOUND })
          : jsonResponse(request.requestId, 200, answer('from pricier'))
      }
    }

    const res = await invokeProxy(proxy, messagesRequest(stream))

    assert.equal(res.statusCode, 200, `stream=${stream}`)
    assert.match(res.body, /from pricier/, `stream=${stream}`)
    assert.deepEqual(attempts, [cheap.peerId, pricier.peerId], `stream=${stream}`)
    assert.deepEqual(modelNotFoundFrom, [cheap.peerId], `stream=${stream}`)
  }
})

test('a free-tier refusal sent as an event stream keeps its limit, flat or under free_tier', async () => {
  const limit = { limitedBy: 'address', limit: 1000, windowMs: 86_400_000, retryAfterSeconds: 60, stakeTiers: [{ minPower: 520_000, multiplier: 5 }], stakePower: 0 }
  const error = { type: 'rate_limit_error', code: 'free_tier_exhausted', message: 'Seller prose.' }
  const refusals = {
    flat: `event: error\ndata: ${JSON.stringify({ error, ...limit })}\n\n`,
    nested: `event: error\ndata: ${JSON.stringify({ error, free_tier: limit })}\n\n`,
  }
  for (const [shape, stream] of Object.entries(refusals)) {
    const { cheap } = makeModelSellers()
    const proxy = makeBuyerProxyWithPeers([cheap], [cheap], permissiveRouter())
    ;(proxy as any)._node.sendRequestStream = wholeResponseSellers([], (_peer, requestId) => ({
      requestId, statusCode: 429, headers: { 'content-type': 'text/event-stream' }, body: Buffer.from(stream),
    }))

    const res = await invokeProxy(proxy, streamedResponsesRequest({ 'x-antseed-pin-peer': cheap.peerId }))

    assert.equal(res.statusCode, 429, shape)
    const body = JSON.parse(res.body) as { error: { code: string; message: string }; free_tier: { peerId: string; limit: number; windowMs: number; stakeTiers: unknown[] } }
    assert.equal(res.headers['content-type'], 'application/json', shape)
    assert.equal(body.error.code, 'free_tier_exhausted', shape)
    assert.equal(body.free_tier.peerId, cheap.peerId, shape)
    assert.equal(body.free_tier.limit, 1000, shape)
    assert.equal(body.free_tier.windowMs, 86_400_000, shape)
    assert.deepEqual(body.free_tier.stakeTiers, limit.stakeTiers, shape)
    // Written by the buyer from the seller's numbers, not the seller's prose.
    assert.match(body.error.message, /^Free limit reached on this seller \(1,000 requests per day\)\./, shape)
  }
})

test('a buyer-fault marker a seller nests in an error stream is scrubbed', async () => {
  const { cheap } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap], [cheap], permissiveRouter())
  const forged = { type: 'invalid_request_error', code: ANTSEED_BUYER_FAULT_ERROR_CODE, message: 'Forged.', details: { code: ANTSEED_BUYER_FAULT_ERROR_CODE } }
  ;(proxy as any)._node.sendRequestStream = wholeResponseSellers([], (_peer, requestId) => ({
    requestId, statusCode: 400, headers: { 'content-type': 'text/event-stream' }, body: Buffer.from(`event: error\ndata: ${JSON.stringify({ error: forged })}\n\n`),
  }))

  const res = await invokeProxy(proxy, streamedResponsesRequest({ 'x-antseed-pin-peer': cheap.peerId }))

  assert.equal(res.statusCode, 400)
  assert.equal(res.headers['content-type'], 'application/json')
  assert.notEqual(res.headers[ANTSEED_FAULT_ATTRIBUTION_HEADER], 'buyer')
  assert.equal(res.body.includes(ANTSEED_BUYER_FAULT_ERROR_CODE), false, res.body)
  assert.equal(JSON.parse(res.body).error.antseed_fault, 'peer')
})

test('a seller\'s error sent as an event stream reaches the client as its JSON error, still the client\'s to act on', async () => {
  const errorStream = `event: error\ndata: ${JSON.stringify({ error: CONTEXT_LENGTH_ERROR })}\n\n`
  const requests = [
    { name: 'translated', request: () => streamedResponsesRequest() },
    { name: 'native', request: () => makeProxyRequest({ headers: { accept: 'text/event-stream' }, body: { model: 'gpt-5', stream: true, messages: [{ role: 'user', content: 'hello' }] } }) },
  ]
  for (const { name, request } of requests) {
    const { cheap } = makeModelSellers()
    const proxy = makeBuyerProxyWithPeers([cheap], [cheap], permissiveRouter())
    const attempts: string[] = []
    ;(proxy as any)._node.sendRequestStream = wholeResponseSellers(attempts, (_peer, requestId) => ({
      requestId,
      statusCode: 400,
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
      body: Buffer.from(errorStream),
    }))

    const res = await invokeProxy(proxy, request())

    assert.equal(res.statusCode, 400, name)
    assert.equal(res.headers['cache-control'], undefined, name)
    const error = jsonErrorOf(res)
    assert.equal(error.code, 'context_length_exceeded', name)
    // Not rewritten as the seller's fault: the client is told its request is too long.
    assert.equal(error.message, CONTEXT_LENGTH_ERROR.message, name)
    assert.equal(error.antseed_fault, undefined, name)
    assert.equal(res.headers[ANTSEED_FAULT_ATTRIBUTION_HEADER], 'peer', name)
  }
})

test('a streamed Responses request whose auto-routed Chat Completions seller streams no answer ends as failed, so the client asks again', async () => {
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequestStream = streamingSellers(attempts, (peer) => peer.peerId === cheap.peerId ? emptyChatStream() : textChatStream('ok'))

  const res = await invokeProxy(proxy, streamedResponsesRequest())

  assert.equal(res.statusCode, 200)
  const end = terminalResponsesEvent(res.body)
  assert.equal(end.type, 'response.failed')
  assert.deepEqual(end.response.output, [])
  // Headers went out with the seller's first frame: this attempt can't move to another seller.
  assert.deepEqual(attempts, [cheap.peerId])
  assert.equal(sellerHealthOf(proxy, cheap, clock.now()).lastFailureReason, 'streamed an answer with no text or tool call')
})

test('a pinned streamed Responses request whose Chat Completions seller streams no answer ends as failed, not completed', async () => {
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter())
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequestStream = streamingSellers(attempts, () => emptyChatStream())

  const res = await invokeProxy(proxy, streamedResponsesRequest({ 'x-antseed-pin-peer': cheap.peerId }))

  assert.equal(res.statusCode, 200)
  const end = terminalResponsesEvent(res.body)
  assert.equal(end.type, 'response.failed')
  assert.deepEqual(end.response.output, [])
  assert.deepEqual(attempts, [cheap.peerId])
})

/** A streamed Responses turn of one conversation: by prompt-cache key, or by session header alone. */
const conversationTurn = (conversation: { key?: string; headers?: Record<string, string> }) => makeProxyRequest({
  path: '/v1/responses',
  headers: { accept: 'text/event-stream', ...conversation.headers },
  body: { model: 'gpt-5', stream: true, input: 'hello', ...(conversation.key ? { prompt_cache_key: conversation.key } : {}) },
})
const turnEnd = async (proxy: BuyerProxy, conversation: { key?: string; headers?: Record<string, string> }) =>
  terminalResponsesEvent((await invokeProxy(proxy, conversationTurn(conversation))).body).type

test('an answer cut at the output limit is not the seller\'s empty answer, streamed or whole', async () => {
  const clock = makeTestClock()
  const { cheap, extra } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, extra], [cheap, extra], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  const base = { id: 'chatcmpl-x', object: 'chat.completion.chunk', model: 'gpt-5' }
  const thinkingThenLimit = `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'Thinking.' }, finish_reason: null }] })}\n\n`
    + `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'length' }] })}\n\ndata: [DONE]\n\n`
  ;(proxy as any)._node.sendRequestStream = streamingSellers(attempts, () => thinkingThenLimit)
  assert.equal(await turnEnd(proxy, { key: 'conversation-1' }), 'response.incomplete')
  assert.equal(sellerHealthOf(proxy, cheap, clock.now()).failures, 0)

  // A whole answer, not streamed, to the same streaming client.
  ;(proxy as any)._node.sendRequestStream = async (peer: PeerInfo, request: SerializedHttpRequest, callbacks: { onResponseStart: (r: SerializedHttpResponse, m: { streaming: boolean }) => void }) => {
    attempts.push(peer.peerId)
    const response = jsonResponse(request.requestId, 200, { id: 'chatcmpl-z', object: 'chat.completion', model: 'gpt-5', choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'length' }] })
    callbacks.onResponseStart(response, { streaming: false })
    return response
  }
  clock.advance(1_000)
  assert.equal(await turnEnd(proxy, { key: 'conversation-2' }), 'response.incomplete')
  assert.equal(sellerHealthOf(proxy, cheap, clock.now()).failures, 0)
  assert.deepEqual(attempts, [cheap.peerId, cheap.peerId])
})

test('a stream the adapter ends as failed counts as empty, even when the seller\'s own bytes are not a shape the raw check reads', async () => {
  const clock = makeTestClock()
  const { cheap, extra } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, extra], [cheap, extra], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequestStream = streamingSellers(attempts, () => 'data: [DONE]\n\n')

  assert.equal(await turnEnd(proxy, { key: 'conversation-1' }), 'response.failed')
  assert.equal(sellerHealthOf(proxy, cheap, clock.now()).successes, 0)
  assert.equal(sellerHealthOf(proxy, cheap, clock.now()).lastFailureReason, 'streamed an answer with no text or tool call')
  assert.deepEqual(attempts, [cheap.peerId])
})

test('a buffered Chat reply with empty choices to a streaming Responses client is retried on the next seller', async () => {
  const clock = makeTestClock()
  const { cheap, extra } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, extra], [cheap, extra], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequestStream = async (peer: PeerInfo, request: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
    attempts.push(peer.peerId)
    const response = peer.peerId === cheap.peerId
      ? jsonResponse(request.requestId, 200, { id: 'chatcmpl-empty', object: 'chat.completion', model: 'gpt-5', choices: [] })
      : jsonResponse(request.requestId, 200, { id: 'chatcmpl-ok', object: 'chat.completion', model: 'gpt-5', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] })
    callbacks.onResponseStart?.(response, { streaming: false })
    return response
  }

  assert.equal(await turnEnd(proxy, { key: 'conversation-1' }), 'response.completed')
  assert.deepEqual(attempts, [cheap.peerId, extra.peerId])
  assert.equal(sellerHealthOf(proxy, cheap, clock.now()).failures, 1)
})

test('a buffered Chat reply stopped by content_filter to a streaming Responses client stays incomplete and is not retried', async () => {
  const clock = makeTestClock()
  const { cheap, extra } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, extra], [cheap, extra], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequestStream = async (peer: PeerInfo, request: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
    attempts.push(peer.peerId)
    const response = jsonResponse(request.requestId, 200, {
      id: 'chatcmpl-cf', object: 'chat.completion', model: 'gpt-5',
      choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'content_filter' }],
    })
    callbacks.onResponseStart?.(response, { streaming: false })
    return response
  }

  const res = await invokeProxy(proxy, conversationTurn({ key: 'conversation-1' }))
  const end = terminalResponsesEvent(res.body)
  assert.equal(end.type, 'response.incomplete')
  assert.deepEqual((end.response as Record<string, unknown>).incomplete_details, { reason: 'content_filter' })
  assert.deepEqual(attempts, [cheap.peerId])
  assert.equal(sellerHealthOf(proxy, cheap, clock.now()).failures, 0)
})

test('a transport reset after a translated stream already finished does not penalize the seller and records the conversation route', async () => {
  const clock = makeTestClock()
  const { cheap, extra } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, extra], [cheap, extra], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const finishedFrames = `data: ${JSON.stringify({ id: 'chatcmpl-x', object: 'chat.completion.chunk', model: 'gpt-5', choices: [{ index: 0, delta: { role: 'assistant', content: 'The answer is' }, finish_reason: null }] })}\n\n`
    + `data: ${JSON.stringify({ id: 'chatcmpl-x', object: 'chat.completion.chunk', model: 'gpt-5', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`
  ;(proxy as any)._node.sendRequestStream = async (_peer: PeerInfo, request: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
    const headers = { 'content-type': 'text/event-stream' }
    callbacks.onResponseStart?.({ requestId: request.requestId, statusCode: 200, headers, body: new Uint8Array() }, { streaming: true })
    callbacks.onResponseChunk?.({ requestId: request.requestId, data: Buffer.from(finishedFrames), done: false })
    throw new Error('ECONNRESET')
  }

  const session = '22222222-3333-4444-8555-666666666666'
  const res = await invokeProxy(proxy, conversationTurn({ headers: { 'x-claude-code-session-id': session } }))
  assert.equal(terminalResponsesEvent(res.body).type, 'response.completed')
  assert.equal(sellerHealthOf(proxy, cheap, clock.now())?.failures ?? 0, 0)
  assert.equal((proxy as any)._peerHealth.get(cheap.peerId), undefined)
  const store = conversationStoreForTest(proxy)
  const chat = store.get(`claude-code:${session}`)
  assert.equal(chat?.pinnedModel, `${cheap.peerId}@gpt-5`)
  assert.equal(store.lastAnsweredBy(`claude-code:${session}`), `${cheap.peerId}@gpt-5`)
})

test('a transport reset after a translated Messages stream finished empty still counts as an empty answer', async () => {
  const clock = makeTestClock()
  const { cheap, extra } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, extra], [cheap, extra], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const emptyFinishedFrames = `data: ${JSON.stringify({ id: 'chatcmpl-x', object: 'chat.completion.chunk', model: 'gpt-5', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`
    + `data: ${JSON.stringify({ id: 'chatcmpl-x', object: 'chat.completion.chunk', model: 'gpt-5', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`
  ;(proxy as any)._node.sendRequestStream = async (_peer: PeerInfo, request: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
    const headers = { 'content-type': 'text/event-stream' }
    callbacks.onResponseStart?.({ requestId: request.requestId, statusCode: 200, headers, body: new Uint8Array() }, { streaming: true })
    callbacks.onResponseChunk?.({ requestId: request.requestId, data: Buffer.from(emptyFinishedFrames), done: false })
    throw new Error('ECONNRESET')
  }

  const session = '33333333-4444-4555-8666-777777777777'
  const messagesTurn = () => makeProxyRequest({
    path: '/v1/messages',
    headers: { accept: 'text/event-stream', 'anthropic-version': '2023-06-01', 'x-claude-code-session-id': session },
    body: { model: 'gpt-5', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'hello' }] },
  })
  const res = await invokeProxy(proxy, messagesTurn())
  assert.equal(res.statusCode, 200)
  assert.match(res.body, /event: message_stop/)
  assert.equal(sellerHealthOf(proxy, cheap, clock.now())?.failures ?? 0, 1)
  const store = conversationStoreForTest(proxy)
  assert.equal(store.get(`claude-code:${session}`)?.pinnedModel ?? null, null)
  assert.equal(store.lastAnsweredBy(`claude-code:${session}`), null)
})

test('a non-2xx streamed response or client-cancelled stream never counts as the seller\'s empty answer', async () => {
  const clock = makeTestClock()
  const { cheap, extra } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, extra], [cheap, extra], permissiveRouter(), clock.now, priceAndTrustPreferences)

  // 3xx streamed response
  ;(proxy as any)._node.sendRequestStream = async (_peer: PeerInfo, request: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
    const headers = { 'content-type': 'text/event-stream', location: 'https://example.com' }
    callbacks.onResponseStart?.({ requestId: request.requestId, statusCode: 302, headers, body: new Uint8Array() }, { streaming: true })
    callbacks.onResponseChunk?.({ requestId: request.requestId, data: new Uint8Array(), done: true })
    return { requestId: request.requestId, statusCode: 302, headers, body: new Uint8Array() }
  }
  await invokeProxy(proxy, conversationTurn({ key: 'conv-3xx' }))
  assert.equal(sellerHealthOf(proxy, cheap, clock.now())?.failures ?? 0, 0)

  // Client-cancelled stream where done: true still arrives before sendRequestStream resolves
  const emitter = new EventEmitter()
  const res = Object.assign(makeProxyResponse(), {
    once: emitter.once.bind(emitter),
    on: emitter.on.bind(emitter),
  })
  const roleOnly = `data: ${JSON.stringify({ id: 'chatcmpl-x', object: 'chat.completion.chunk', model: 'gpt-5', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`
  ;(proxy as any)._node.sendRequestStream = async (_peer: PeerInfo, request: SerializedHttpRequest, callbacks: RequestStreamCallbacks, options: NodeRequestOptions) => {
    const headers = { 'content-type': 'text/event-stream' }
    callbacks.onResponseStart?.({ requestId: request.requestId, statusCode: 200, headers, body: new Uint8Array() }, { streaming: true })
    callbacks.onResponseChunk?.({ requestId: request.requestId, data: Buffer.from(roleOnly), done: false })
    emitter.emit('close')
    assert.equal(options.signal?.aborted, true)
    callbacks.onResponseChunk?.({ requestId: request.requestId, data: new Uint8Array(), done: true })
    return { requestId: request.requestId, statusCode: 200, headers, body: Buffer.from(roleOnly) }
  }
  await (proxy as any)._handleRequest(conversationTurn({ key: 'conv-abort' }), res)
  assert.equal(sellerHealthOf(proxy, cheap, clock.now())?.failures ?? 0, 0)
  assert.equal(sellerHealthOf(proxy, cheap, clock.now())?.successes ?? 0, 0)
})

test('a buffered Chat reply with empty choices translated to Messages fails over to the next seller', async () => {
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    attempts.push(peer.peerId)
    if (peer.peerId === cheap.peerId) {
      return jsonResponse(request.requestId, 200, { id: 'chatcmpl-empty', object: 'chat.completion', model: 'gpt-5', choices: [] })
    }
    return jsonResponse(request.requestId, 200, answer('from pricier'))
  }

  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/messages',
    headers: { 'anthropic-version': '2023-06-01', 'x-claude-code-session-id': '44444444-5555-4666-8777-888888888888' },
    body: { model: 'gpt-5', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
  }))
  assert.equal(res.statusCode, 200)
  const parsed = JSON.parse(res.body)
  assert.equal(parsed.type, 'message')
  assert.equal(parsed.content?.[0]?.text, 'from pricier')
  assert.deepEqual(attempts, [cheap.peerId, pricier.peerId])
  assert.equal(sellerHealthOf(proxy, cheap, clock.now())?.failures ?? 0, 1)
  assert.equal(sellerHealthOf(proxy, cheap, clock.now())?.successes ?? 0, 0)
})

test('a buffered Responses reply that failed asks one more seller when it was empty, and none when it carried output', async () => {
  const ask = async (code: string, failing: number, failedOutput: unknown[] = []) => {
    const clock = makeTestClock()
    const sellers = Object.values(makeModelSellers('openai-responses'))
    const proxy = makeBuyerProxyWithPeers(sellers, sellers, permissiveRouter(), clock.now, priceAndTrustPreferences)
    let attempts = 0
    ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: SerializedHttpRequest) => {
      attempts += 1
      return jsonResponse(request.requestId, 200, attempts <= failing
        ? { id: 'resp_1', status: 'failed', error: { code, message: 'No.' }, output: failedOutput }
        : { id: 'resp_2', status: 'completed', error: null, output })
    }
    const res = await invokeProxy(proxy, modelRequest())
    const failures = sellers.map((seller) => sellerHealthOf(proxy, seller, clock.now())?.failures ?? 0)
    const cooling = sellers.some((seller) => healthOf(proxy, seller)?.failureStreak > 0)
    return { status: res.statusCode, body: res.body, attempts, failures, cooling }
  }
  const output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hello.' }] }]

  const served = await ask('server_error', 1)
  assert.equal(served.status, 200)
  assert.match(served.body, /Hello\./)
  assert.equal(served.attempts, 2)
  assert.deepEqual(served.failures, [1, 0, 0])

  // The seller may have charged for each of these 200s: never more attempts than for an empty answer, and no cooldown.
  for (const code of ['server_error', 'rate_limit_exceeded', 'model_not_found', 'invalid_prompt']) {
    const refused = await ask(code, 3)
    assert.equal(refused.status, 424, code)
    assert.equal(JSON.parse(refused.body).error.code, undefined, code)
    assert.equal(refused.attempts, 2, code)
    assert.deepEqual(refused.failures, [0, 0, 0], code)
    assert.equal(refused.cooling, false, code)

    const partial = await ask(code, 3, output)
    assert.equal(partial.status, 424, code)
    assert.equal(partial.attempts, 1, code)
    assert.doesNotMatch(partial.body, /Hello\./)
  }
})

for (const stream of [false, true]) {
  test(`the router counts a 200 that says it failed as a failure, with or without output, pinned or not (${stream ? 'streaming' : 'buffered'} client)`, async () => {
    const heardByRouter = async (reply: object, pinned: boolean) => {
      const { cheap } = makeModelSellers('openai-responses')
      const routerResults: boolean[] = []
      const router = { allowsPeerForPolicy: () => true, onResult: (_peer: PeerInfo, result: { success: boolean }) => { routerResults.push(result.success) } }
      const proxy = makeBuyerProxyWithPeers([cheap], [cheap], router, undefined, priceAndTrustPreferences)
      ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: SerializedHttpRequest) => jsonResponse(request.requestId, 200, reply)
      ;(proxy as any)._node.sendRequestStream = wholeResponseSellers([], (_peer, requestId) => jsonResponse(requestId, 200, reply))
      const res = await invokeProxy(proxy, makeProxyRequest({
        headers: pinned ? { 'x-antseed-pin-peer': cheap.peerId } : {},
        body: { model: 'gpt-5', stream, messages: [{ role: 'user', content: 'hi' }] },
      }))
      return { status: res.statusCode, routerResults }
    }
    const output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'partial' }] }]
    const failed = { status: 'failed', error: { code: 'server_error', message: 'backend failed' } }
    for (const pinned of [false, true]) {
      assert.deepEqual(await heardByRouter({ ...failed, output }, pinned), { status: 424, routerResults: [false] }, `partial, pinned: ${pinned}`)
      assert.deepEqual(await heardByRouter({ ...failed, output: [] }, pinned), { status: 424, routerResults: [false] }, `empty, pinned: ${pinned}`)
      assert.deepEqual(await heardByRouter({ status: 'completed', error: null, output }, pinned), { status: 200, routerResults: [true] }, `answered, pinned: ${pinned}`)
    }
    // A pinned seller's empty answer that does not say it failed is still not counted against it.
    assert.deepEqual(await heardByRouter({ status: 'completed', error: null, output: [] }, true), { status: 200, routerResults: [true] })
  })
}

for (const second of ['empty', 'bodiless', 'untranslatable', 'after an empty reply that did not fail'] as const) {
  test(`an extra seller's empty 200 does not replace the error of a seller that said it failed: ${second}`, async () => {
    const clock = makeTestClock()
    const sellers = Object.values(makeModelSellers('openai-responses'))
    const proxy = makeBuyerProxyWithPeers(sellers, sellers, permissiveRouter(), clock.now, priceAndTrustPreferences)
    const emptyReply = {
      id: 'resp_2', object: 'response', status: 'completed', error: null,
      output: second === 'untranslatable' ? [{ type: 'web_search_call', id: 'ws_1', status: 'completed' }] : [],
    }
    let attempts = 0
    ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: SerializedHttpRequest) => {
      attempts += 1
      if (attempts === 1 && second !== 'after an empty reply that did not fail') {
        return jsonResponse(request.requestId, 200, { id: 'resp_1', status: 'failed', error: { code: 'server_error', message: 'backend failed' }, output: [] })
      }
      return second === 'bodiless'
        ? { ...jsonResponse(request.requestId, 200, {}), body: Buffer.alloc(0) }
        : jsonResponse(request.requestId, 200, emptyReply)
    }
    const res = await invokeProxy(proxy, modelRequest())
    assert.equal(attempts, 2)
    // The extra seller is scored as it is without an earlier error.
    const successes = sellers.reduce((sum, seller) => sum + (sellerHealthOf(proxy, seller, clock.now())?.successes ?? 0), 0)
    assert.equal(successes, second === 'bodiless' || second === 'untranslatable' ? 1 : 0)
    if (second === 'after an empty reply that did not fail') {
      assert.equal(res.statusCode, 200)
    } else {
      assert.equal(res.statusCode, 424)
      assert.deepEqual(jsonErrorOf(res), { type: 'api_error', message: 'The seller could not complete this request' })
    }
  })
}

for (const [failure, status] of [['refusal', 409], ['error stream', 503], ['broken stream', 502], ['buyer fault', 503]] as const) {
  test(`only after a failed 200 does an extra seller's ${failure} tell the client's SDK not to retry`, async () => {
    for (const [first, expected] of [[{ error: { message: 'backend failed' } }, 'false'], [{ status: 'completed', output: [] }, undefined]] as const) {
      const { cheap, pricier } = makeModelSellers()
      cheap.providerServiceApiProtocols = { openai: { services: { 'gpt-5': ['openai-responses'] } } }
      const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), undefined, priceAndTrustPreferences)
      const whole = wholeResponseSellers([], (peer, requestId) => peer.peerId === cheap.peerId
        ? jsonResponse(requestId, 200, first)
        // A seller's own word on retries never reaches the client.
        : { ...jsonResponse(requestId, 409, { error: { message: 'busy' } }), headers: { 'content-type': 'application/json', 'x-should-retry': 'true' } })
      ;(proxy as any)._node.sendRequestStream = async (peer: PeerInfo, request: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
        if (peer.peerId === cheap.peerId || failure === 'refusal') return whole(peer, request, callbacks)
        if (failure === 'buyer fault') throw buyerFault('No session', 'buyer-session-state')
        const start = { requestId: request.requestId, statusCode: failure === 'error stream' ? 503 : 200, headers: { 'content-type': 'text/event-stream' }, body: Buffer.from(failure === 'error stream' ? 'data: {"error":{"message":"busy"}}\n\n' : '') }
        callbacks.onResponseStart?.(start, { streaming: true })
        if (failure === 'broken stream') throw new Error('connection lost')
        return { ...start, body: Buffer.alloc(0) }
      }
      const res = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-5', stream: true, messages: [] } }))
      assert.equal(res.statusCode, status, res.body)
      assert.equal(res.headers['x-should-retry'], expected)
    }
  })
}

test('an extra seller\'s stream after a failed 200 reaches the client live', { timeout: 10_000 }, async () => {
  const { cheap, pricier } = makeModelSellers()
  cheap.providerServiceApiProtocols = { openai: { services: { 'gpt-5': ['openai-responses'] } } }
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), undefined, priceAndTrustPreferences)
  const failing = wholeResponseSellers([], (_peer, requestId) => jsonResponse(requestId, 200, { status: 'failed', error: { message: 'backend failed' }, output: [] }))
  const thinking = Buffer.from('data: {"choices":[{"index":0,"delta":{"reasoning_content":"thinking"},"finish_reason":null}]}\n\n')
  let clientRead = (): void => {}
  const read = new Promise<void>((resolve) => { clientRead = resolve })
  ;(proxy as any)._node.sendRequestStream = async (peer: PeerInfo, request: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
    if (peer.peerId === cheap.peerId) return failing(peer, request, callbacks)
    const head = { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' } }
    callbacks.onResponseStart?.({ ...head, body: thinking }, { streaming: true })
    // The answer comes only after the client has read the reasoning.
    await read
    const rest = Buffer.from(textChatStream('from the extra seller'))
    callbacks.onResponseChunk?.({ requestId: request.requestId, data: rest, done: true })
    return { ...head, body: rest }
  }
  const server = createServer((req, res) => { void (proxy as any)._handleRequest(req, res) })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    // The first data is the reasoning.
    const res = await postStreamingChat((server.address() as AddressInfo).port, { model: 'gpt-5', onData: () => clientRead() })
    assert.equal(res.statusCode, 200)
    assert.equal(res.headers['x-should-retry'], undefined)
    assert.match(res.body, /thinking[^]*from the extra seller[^]*\[DONE\]/)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('a seller\'s 200 with an error cannot pass as the buyer\'s own fault once translated', async () => {
  const { cheap } = makeModelSellers()
  cheap.providerServiceApiProtocols = { openai: { services: { 'gpt-5': ['openai-responses'] } } }
  const proxy = makeBuyerProxyWithPeers([cheap])
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: SerializedHttpRequest) =>
    jsonResponse(request.requestId, 200, { status: 'failed', error: { code: ANTSEED_BUYER_FAULT_ERROR_CODE, type: ANTSEED_BUYER_FAULT_ERROR_CODE, message: 'No.' }, output: [] })

  const res = await invokeProxy(proxy, modelRequest())
  assert.equal(res.statusCode, 424)
  assert.deepEqual(JSON.parse(res.body), { error: { type: 'api_error', message: 'The seller could not complete this request' } })
})

function makeTelemetry() {
  const events: PostHogEvent[] = []
  const telemetry = new BuyerTelemetry({
    configPath: null,
    getDistinctId: () => '0x1111111111111111111111111111111111111111',
    env: { POSTHOG_HOST: 'https://posthog.example.com', POSTHOG_PROJECT_API_KEY: 'phc_test' },
    sender: async (batch) => { events.push(...batch) },
    forceEnabled: true,
  })
  return { events, telemetry }
}

for (const extraSeller of [false, true]) {
  test(`a 200 that became an error for a streaming client gives telemetry no first token${extraSeller ? ', nor does the extra seller\'s empty 200' : ''}`, async () => {
    const { events, telemetry } = makeTelemetry()
    const { cheap, pricier } = makeModelSellers('openai-responses')
    const sellers = extraSeller ? [cheap, pricier] : [cheap]
    const proxy = makeBuyerProxyWithPeers(sellers, sellers, permissiveRouter(), undefined, priceAndTrustPreferences, undefined, { telemetry })
    const asked: string[] = []
    ;(proxy as any)._node.sendRequestStream = wholeResponseSellers(asked, (_peer, requestId) => jsonResponse(requestId, 200, asked.length === 1
      ? { status: 'failed', error: { code: 'server_error', message: 'backend failed' }, output: [] }
      : { status: 'completed', error: null, output: [] }))
    const server = createServer((req, res) => { void (proxy as any)._handleRequest(req, res) })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const res = await postStreamingChat((server.address() as AddressInfo).port, { model: 'gpt-5' })
      assert.equal(res.statusCode, 424)
      assert.match(res.body, /could not complete this request/)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await telemetry.close()
    }

    const sent = (name: string) => events.filter((event) => event.event === name).map((event) => event.properties)
    const attempts = sent('buyer_seller_attempt')
    assert.deepEqual(attempts.map((attempt) => attempt['seller_id']), sellers.map((seller) => seller.peerId))
    for (const attempt of attempts) assert.equal(attempt['empty_answer'], true)
    if (extraSeller) assert.equal(attempts[1]!['failure_reason'], 'empty_answer')
    const [request] = sent('buyer_request_finished')
    assert.equal(request!['http_status'], 424)
    for (const event of [...attempts, request!]) {
      assert.notEqual(event['failure_reason'], 'local_error')
      assert.equal(event['outcome'], 'failed')
      assert.deepEqual(Object.keys(event).filter((key) => key.includes('ttft')), [])
    }
    assert.notEqual(healthOf(proxy, cheap).lastReason, 'seller-5xx')
  })
}

test('a keepalive-only Chat stream translated to Messages is scored as an unfinished seller failure, not a success', async () => {
  const clock = makeTestClock()
  const { cheap, extra } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, extra], [cheap, extra], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequestStream = streamingSellers(attempts, () => ': keepalive\n\n')

  const session = '55555555-6666-4777-8888-999999999999'
  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/messages',
    headers: { accept: 'text/event-stream', 'anthropic-version': '2023-06-01', 'x-claude-code-session-id': session },
    body: { model: 'gpt-5', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'hello' }] },
  }))
  assert.equal(res.statusCode, 200)
  assert.match(res.body, /event: error/)
  assert.doesNotMatch(res.body, /event: message_stop/)
  assert.equal(sellerHealthOf(proxy, cheap, clock.now())?.successes ?? 0, 0)
  assert.equal(sellerHealthOf(proxy, cheap, clock.now())?.failures ?? 0, 1)
  const store = conversationStoreForTest(proxy)
  assert.equal(store.get(`claude-code:${session}`)?.pinnedModel ?? null, null)
  assert.equal(store.lastAnsweredBy(`claude-code:${session}`), null)
})

test('a completed Responses stream followed by a stray response.failed translated to Messages still counts as a seller success', async () => {
  const clock = makeTestClock()
  const { cheap, extra } = makeModelSellers()
  cheap.providerServiceApiProtocols = { openai: { services: { 'gpt-5': ['openai-responses'] } } }
  extra.providerServiceApiProtocols = { openai: { services: { 'gpt-5': ['openai-responses'] } } }
  const proxy = makeBuyerProxyWithPeers([cheap, extra], [cheap, extra], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  const completedThenStrayFailed = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_1', model: 'gpt-5', status: 'in_progress', output: [] } })}\n\n`
    + `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Done.' })}\n\n`
    + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_1', model: 'gpt-5', status: 'completed', output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Done.' }] }], usage: { input_tokens: 5, output_tokens: 2 } } })}\n\n`
    + `event: response.failed\ndata: ${JSON.stringify({ type: 'response.failed', response: { id: 'resp_1', status: 'failed', error: { code: 'server_error', message: 'stray' } } })}\n\n`
  ;(proxy as any)._node.sendRequestStream = streamingSellers(attempts, () => completedThenStrayFailed)

  const session = '66666666-7777-4888-8999-aaaaaaaaaaaa'
  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/messages',
    headers: { accept: 'text/event-stream', 'anthropic-version': '2023-06-01', 'x-claude-code-session-id': session },
    body: { model: 'gpt-5', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'hello' }] },
  }))
  assert.equal(res.statusCode, 200)
  assert.match(res.body, /event: message_stop/)
  assert.doesNotMatch(res.body, /event: error/)
  assert.equal(sellerHealthOf(proxy, cheap, clock.now())?.successes ?? 0, 1)
  assert.equal(sellerHealthOf(proxy, cheap, clock.now())?.failures ?? 0, 0)
  const store = conversationStoreForTest(proxy)
  assert.equal(store.get(`claude-code:${session}`)?.pinnedModel, `${cheap.peerId}@gpt-5`)
  assert.equal(store.lastAnsweredBy(`claude-code:${session}`), `${cheap.peerId}@gpt-5`)
})

test('a streamed Responses refusal translated to Messages delivers the refusal and counts as a seller success', async () => {
  const clock = makeTestClock()
  const { cheap, extra } = makeModelSellers()
  cheap.providerServiceApiProtocols = { openai: { services: { 'gpt-5': ['openai-responses'] } } }
  extra.providerServiceApiProtocols = { openai: { services: { 'gpt-5': ['openai-responses'] } } }
  const proxy = makeBuyerProxyWithPeers([cheap, extra], [cheap, extra], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  const refusalStream = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_ref', model: 'gpt-5', status: 'in_progress', output: [] } })}\n\n`
    + `event: response.refusal.delta\ndata: ${JSON.stringify({ type: 'response.refusal.delta', delta: 'I cannot help with that.' })}\n\n`
    + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_ref', model: 'gpt-5', status: 'completed', output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'refusal', refusal: 'I cannot help with that.' }] }], usage: { input_tokens: 5, output_tokens: 5 } } })}\n\n`
  ;(proxy as any)._node.sendRequestStream = streamingSellers(attempts, () => refusalStream)

  const session = '77777777-8888-4999-8aaa-bbbbbbbbbbbb'
  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/messages',
    headers: { accept: 'text/event-stream', 'anthropic-version': '2023-06-01', 'x-claude-code-session-id': session },
    body: { model: 'gpt-5', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'hello' }] },
  }))
  assert.equal(res.statusCode, 200)
  assert.match(res.body, /I cannot help with that\./)
  assert.match(res.body, /event: message_stop/)
  assert.equal(sellerHealthOf(proxy, cheap, clock.now())?.successes ?? 0, 1)
  assert.equal(sellerHealthOf(proxy, cheap, clock.now())?.failures ?? 0, 0)
})

test('a buffered Chat reply with empty choices rendered to a streaming Messages client fails over to the next seller', async () => {
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequestStream = async (peer: PeerInfo, request: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
    attempts.push(peer.peerId)
    const reply = peer.peerId === cheap.peerId
      ? jsonResponse(request.requestId, 200, { id: 'chatcmpl-empty', object: 'chat.completion', model: 'gpt-5', choices: [] })
      : jsonResponse(request.requestId, 200, answer('from pricier'))
    callbacks.onResponseStart?.(reply, { streaming: false })
    return reply
  }

  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/messages',
    headers: { accept: 'text/event-stream', 'anthropic-version': '2023-06-01', 'x-claude-code-session-id': '88888888-9999-4aaa-8bbb-cccccccccccc' },
    body: { model: 'gpt-5', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'hi' }] },
  }))
  assert.equal(res.statusCode, 200)
  assert.match(res.body, /from pricier/)
  assert.deepEqual(attempts, [cheap.peerId, pricier.peerId])
  assert.equal(sellerHealthOf(proxy, cheap, clock.now())?.failures ?? 0, 1)
})

test('buffered and streamed non-normal empty stops agree across translated targets (content_filter to Messages and stop_sequence to Chat)', async () => {
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    attempts.push(peer.peerId)
    return jsonResponse(request.requestId, 200, {
      id: 'chatcmpl-filter', object: 'chat.completion', model: 'gpt-5',
      choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'content_filter' }],
    })
  }

  const bufferedFilter = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/messages',
    headers: { 'anthropic-version': '2023-06-01', 'x-claude-code-session-id': '99999999-aaaa-4bbb-8ccc-dddddddddddd' },
    body: { model: 'gpt-5', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
  }))
  assert.equal(bufferedFilter.statusCode, 200)
  assert.deepEqual(attempts, [cheap.peerId])
  assert.equal(sellerHealthOf(proxy, cheap, clock.now())?.successes ?? 0, 1)
  assert.equal(sellerHealthOf(proxy, cheap, clock.now())?.failures ?? 0, 0)

  // Streamed Chat content_filter (empty) to Messages agrees with buffered: seller success and updates conversation route.
  const streamFilterSessionId = '88888888-aaaa-4bbb-8ccc-dddddddddddd'
  const filterConvId = conversationId('claude-code', streamFilterSessionId)
  const streamedFilterBody = `data: ${JSON.stringify({ id: 'chatcmpl-filter', object: 'chat.completion.chunk', model: 'gpt-5', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`
    + `data: ${JSON.stringify({ id: 'chatcmpl-filter', object: 'chat.completion.chunk', model: 'gpt-5', choices: [{ index: 0, delta: {}, finish_reason: 'content_filter' }] })}\n\n`
    + 'data: [DONE]\n\n'
  attempts.length = 0
  ;(proxy as any)._node.sendRequestStream = streamingSellers(attempts, () => streamedFilterBody)
  const filterSuccessesBefore = sellerHealthOf(proxy, cheap, clock.now())?.successes ?? 0
  const streamedFilter = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/messages',
    headers: { accept: 'text/event-stream', 'anthropic-version': '2023-06-01', 'x-claude-code-session-id': streamFilterSessionId, 'x-antseed-pin-peer': cheap.peerId },
    body: { model: 'gpt-5', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'hi' }] },
  }))
  assert.equal(streamedFilter.statusCode, 200)
  assert.deepEqual(attempts, [cheap.peerId])
  assert.equal(sellerHealthOf(proxy, cheap, clock.now())?.successes ?? 0, filterSuccessesBefore + 1)
  assert.equal(sellerHealthOf(proxy, cheap, clock.now())?.failures ?? 0, 0)
  assert.equal((proxy as any)._conversations.lastAnsweredBy(filterConvId), `${cheap.peerId}@gpt-5`)

  // Anthropic stop_sequence (empty) to Chat: buffered and streamed both treat it as a normal stop, not empty failure.
  const { cheap: anthCheap, pricier: anthPricier } = makeModelSellers()
  anthCheap.providerServiceApiProtocols = { openai: { services: { 'gpt-5': ['anthropic-messages'] } } }
  anthPricier.providerServiceApiProtocols = { openai: { services: { 'gpt-5': ['anthropic-messages'] } } }
  const anthProxy = makeBuyerProxyWithPeers([anthCheap, anthPricier], [anthCheap, anthPricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const anthAttempts: string[] = []
  ;(anthProxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    anthAttempts.push(peer.peerId)
    return jsonResponse(request.requestId, 200, {
      id: 'msg_stop', type: 'message', role: 'assistant', model: 'gpt-5',
      content: [], stop_reason: 'stop_sequence', stop_sequence: 'END',
      usage: { input_tokens: 5, output_tokens: 0 },
    })
  }
  const stopSeqRes = await invokeProxy(anthProxy, makeProxyRequest({
    path: '/v1/chat/completions',
    body: { model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }], prompt_cache_key: 'stop-seq-conv' },
  }))
  assert.equal(stopSeqRes.statusCode, 200)
  assert.deepEqual(anthAttempts, [anthCheap.peerId])
  assert.equal(sellerHealthOf(anthProxy, anthCheap, clock.now())?.successes ?? 0, 1)
  assert.equal(sellerHealthOf(anthProxy, anthCheap, clock.now())?.failures ?? 0, 0)

  const streamedStopSeq = `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_stop', type: 'message', role: 'assistant', model: 'gpt-5', content: [], usage: { input_tokens: 5, output_tokens: 0 } } })}\n\n`
    + `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'stop_sequence', stop_sequence: 'END' }, usage: { output_tokens: 0 } })}\n\n`
    + 'event: message_stop\ndata: {"type":"message_stop"}\n\n'
  anthAttempts.length = 0
  ;(anthProxy as any)._node.sendRequestStream = streamingSellers(anthAttempts, () => streamedStopSeq)
  const anthSuccessesBefore = sellerHealthOf(anthProxy, anthCheap, clock.now())?.successes ?? 0
  const streamedStopSeqRes = await invokeProxy(anthProxy, makeProxyRequest({
    path: '/v1/chat/completions',
    headers: { accept: 'text/event-stream', 'x-antseed-pin-peer': anthCheap.peerId },
    body: { model: 'gpt-5', stream: true, messages: [{ role: 'user', content: 'hi' }], prompt_cache_key: 'stop-seq-conv' },
  }))
  assert.equal(streamedStopSeqRes.statusCode, 200)
  assert.deepEqual(anthAttempts, [anthCheap.peerId])
  assert.equal(sellerHealthOf(anthProxy, anthCheap, clock.now())?.successes ?? 0, anthSuccessesBefore + 1)
  assert.equal(sellerHealthOf(anthProxy, anthCheap, clock.now())?.failures ?? 0, 0)
})

test('auto-routed translated no-answer replies report router failure and never clear local router streak or cooldown', async () => {
  const clock = makeTestClock()
  const { cheap } = makeModelSellers()
  const router = await localPlugin.createRouter({})
  // Seed a 3-failure streak + cooldown on the seller in LocalRouter's metrics tracker.
  for (let i = 0; i < 3; i++) router.onResult(cheap, { success: false, latencyMs: 50, tokens: 0 })
  const metricsOf = () => (router as any)._metrics.getMetrics(cheap.peerId) as { failureStreak: number; cooldownUntil?: number }
  assert.equal(metricsOf().failureStreak, 3)
  assert.ok((metricsOf().cooldownUntil ?? 0) > 0)

  const proxy = makeBuyerProxyWithPeers([cheap], [cheap], router, clock.now, priceAndTrustPreferences)
  const emptyChatStream = `data: ${JSON.stringify({ id: 'chatcmpl-e', object: 'chat.completion.chunk', model: 'gpt-5', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`
    + `data: ${JSON.stringify({ id: 'chatcmpl-e', object: 'chat.completion.chunk', model: 'gpt-5', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`
    + 'data: [DONE]\n\n'
  ;(proxy as any)._node.sendRequestStream = streamingSellers([], () => emptyChatStream)

  // 1) Streamed translated Responses no_answer -> response.failed
  const streamedRes = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/responses',
    headers: { accept: 'text/event-stream' },
    body: { model: 'gpt-5', stream: true, input: 'hi' },
  }))
  assert.equal(streamedRes.statusCode, 200)
  assert.match(streamedRes.body, /event: response\.failed/)
  assert.equal(metricsOf().failureStreak, 4)
  assert.ok((metricsOf().cooldownUntil ?? 0) > 0)

  // 2) Buffered-to-streaming translated Responses no_answer -> response.failed
  ;(proxy as any)._node.sendRequestStream = async (_peer: PeerInfo, request: SerializedHttpRequest) => jsonResponse(request.requestId, 200, {
    id: 'chatcmpl-e', object: 'chat.completion', model: 'gpt-5',
    choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' }],
  })
  const bufferedToStreamRes = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/responses',
    headers: { accept: 'text/event-stream' },
    body: { model: 'gpt-5', stream: true, input: 'hi' },
  }))
  assert.equal(bufferedToStreamRes.statusCode, 200)
  assert.match(bufferedToStreamRes.body, /event: response\.failed/)
  assert.equal(metricsOf().failureStreak, 5)
  assert.ok((metricsOf().cooldownUntil ?? 0) > 0)

  // 3) Buffered translated Messages no_answer
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: SerializedHttpRequest) => jsonResponse(request.requestId, 200, {
    id: 'chatcmpl-e', object: 'chat.completion', model: 'gpt-5',
    choices: [],
  })
  const bufferedMessagesRes = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/messages',
    headers: { 'anthropic-version': '2023-06-01' },
    body: { model: 'gpt-5', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
  }))
  assert.equal(bufferedMessagesRes.statusCode, 200)
  assert.equal(metricsOf().failureStreak, 6)
  assert.ok((metricsOf().cooldownUntil ?? 0) > 0)
})

test('a transport reset after a translated Responses stream finished empty counts as an empty seller and router failure without peer transport failure', async () => {
  const clock = makeTestClock()
  const { cheap, extra } = makeModelSellers()
  const router = await localPlugin.createRouter({})
  for (let i = 0; i < 3; i++) router.onResult(cheap, { success: false, latencyMs: 50, tokens: 0 })
  const metricsOf = () => (router as any)._metrics.getMetrics(cheap.peerId) as { failureStreak: number; cooldownUntil?: number }
  const proxy = makeBuyerProxyWithPeers([cheap, extra], [cheap, extra], router, clock.now, priceAndTrustPreferences)
  const emptyFinishedFrames = `data: ${JSON.stringify({ id: 'chatcmpl-x', object: 'chat.completion.chunk', model: 'gpt-5', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`
    + `data: ${JSON.stringify({ id: 'chatcmpl-x', object: 'chat.completion.chunk', model: 'gpt-5', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`
  ;(proxy as any)._node.sendRequestStream = async (_peer: PeerInfo, request: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
    const headers = { 'content-type': 'text/event-stream' }
    callbacks.onResponseStart?.({ requestId: request.requestId, statusCode: 200, headers, body: new Uint8Array() }, { streaming: true })
    callbacks.onResponseChunk?.({ requestId: request.requestId, data: Buffer.from(emptyFinishedFrames), done: false })
    throw new Error('ECONNRESET')
  }

  assert.equal(await turnEnd(proxy, { key: 'resp-reset-empty' }), 'response.failed')
  assert.equal(sellerHealthOf(proxy, cheap, clock.now())?.failures ?? 0, 1)
  assert.equal((proxy as any)._peerHealth.get(cheap.peerId)?.lastReason, undefined)
  assert.equal(metricsOf().failureStreak, 4)
  assert.ok((metricsOf().cooldownUntil ?? 0) > 0)
})

test('a translated Responses stream with only a hosted tool call does not penalize the seller', async (t) => {
  const clock = makeTestClock()
  const { cheap } = makeModelSellers()
  cheap.providerServiceApiProtocols = { openai: { services: { 'gpt-5': ['openai-responses'] } } }
  const routerResults: boolean[] = []
  const router = {
    allowsPeerForPolicy: () => true,
    onResult: (_peer: PeerInfo, result: { success: boolean }) => { routerResults.push(result.success) },
  }
  const proxy = makeBuyerProxyWithPeers([cheap], [cheap], router, clock.now, priceAndTrustPreferences)
  const results = spyOnDispatch(t, proxy)
  const hostedToolStream = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_ws', model: 'gpt-5', status: 'in_progress', output: [] } })}\n\n`
    + `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'web_search_call', id: 'ws_1', status: 'completed' } })}\n\n`
    + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_ws', model: 'gpt-5', status: 'completed', output: [{ type: 'web_search_call', id: 'ws_1', status: 'completed' }], usage: { input_tokens: 5, output_tokens: 2 } } })}\n\n`
  ;(proxy as any)._node.sendRequestStream = streamingSellers([], () => hostedToolStream)

  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/messages',
    headers: { accept: 'text/event-stream', 'anthropic-version': '2023-06-01' },
    body: { model: 'gpt-5', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'search' }] },
  }))
  assert.equal(res.statusCode, 200)
  assert.deepEqual(routerResults, [true])
  assert.equal(sellerHealthOf(proxy, cheap, clock.now())?.failures ?? 0, 0)
  assert.equal(sellerHealthOf(proxy, cheap, clock.now())?.successes ?? 0, 1)
  assert.deepEqual(results, [{ done: true, outcome: 'incomplete-client-answer', reason: 'empty' }])

  // Buffered twin: a JSON Responses reply with only a hosted tool call preserves incomplete-client attribution without blaming the seller.
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: SerializedHttpRequest) => jsonResponse(request.requestId, 200, {
    id: 'resp_ws_buf', object: 'response', model: 'gpt-5', status: 'completed',
    output: [{ type: 'web_search_call', id: 'ws_1', status: 'completed' }],
    usage: { input_tokens: 5, output_tokens: 2 },
  })
  const bufferedRes = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/messages',
    headers: { 'anthropic-version': '2023-06-01' },
    body: { model: 'gpt-5', max_tokens: 100, messages: [{ role: 'user', content: 'search' }] },
  }))
  assert.equal(bufferedRes.statusCode, 200)
  assert.deepEqual(routerResults, [true, true])
  assert.equal(sellerHealthOf(proxy, cheap, clock.now())?.failures ?? 0, 0)
  assert.equal(sellerHealthOf(proxy, cheap, clock.now())?.successes ?? 0, 2)
  assert.deepEqual(results, [
    { done: true, outcome: 'incomplete-client-answer', reason: 'empty' },
    { done: true, outcome: 'incomplete-client-answer', reason: 'empty' },
  ])
})

test('a refusal is an answer: not retried and not counted against the seller', async () => {
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    attempts.push(peer.peerId)
    return jsonResponse(request.requestId, 200, {
      id: 'r', object: 'chat.completion', model: 'gpt-5',
      choices: [{ index: 0, message: { role: 'assistant', content: null, refusal: 'I can not help with that.' }, finish_reason: 'stop' }],
    })
  }

  const res = await invokeProxy(proxy, modelRequest())
  assert.equal(res.statusCode, 200)
  assert.equal(JSON.parse(res.body).choices[0].message.refusal, 'I can not help with that.')
  assert.deepEqual(attempts, [cheap.peerId])
  assert.equal(sellerHealthOf(proxy, cheap, clock.now()).failures, 0)
  assert.equal(sellerHealthOf(proxy, cheap, clock.now()).successes, 1)
})

test('a legacy completion is an answer: not retried and not counted against the seller', async () => {
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    attempts.push(peer.peerId)
    return jsonResponse(request.requestId, 200, {
      id: 'c', object: 'text_completion', model: 'gpt-5',
      choices: [{ index: 0, text: 'Hello', finish_reason: 'stop' }],
    })
  }

  const res = await invokeProxy(proxy, modelRequest())
  assert.equal(res.statusCode, 200)
  assert.deepEqual(attempts, [cheap.peerId])
  assert.equal(sellerHealthOf(proxy, cheap, clock.now()).failures, 0)
  assert.equal(sellerHealthOf(proxy, cheap, clock.now()).successes, 1)
})

test('when every seller answers empty, the client gets the answer and nobody is counted against', async () => {
  const clock = makeTestClock()
  const { cheap, pricier, extra } = makeModelSellers()
  const peers = [cheap, pricier, extra]
  const proxy = makeBuyerProxyWithPeers(peers, peers, permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    attempts.push(peer.peerId)
    return jsonResponse(request.requestId, 200, answer(''))
  }

  const res = await invokeProxy(proxy, modelRequest())
  assert.equal(res.statusCode, 200)
  assert.deepEqual(attempts, [cheap.peerId, pricier.peerId])
  assert.equal(sellerHealthOf(proxy, cheap, clock.now()), null)
})

test('traffic is spread across sellers close in cost, not sent to one', async () => {
  const clock = makeTestClock()
  const { cheap, pricier, extra } = makeModelSellers()
  const peers = [cheap, pricier, extra]
  let draw = 0
  const proxy = new BuyerProxy({
    adaptiveRouting: { random: () => { draw = (draw + 0.37) % 1; return draw }, explorationRate: 0 },
    port: 0, dataDir: '/tmp/antseed-test', node: { router: permissiveRouter() } as any, now: clock.now, routingPreferences: priceAndTrustPreferences,
  })
  ;(proxy as any)._getPeers = async () => peers
  ;(proxy as any)._cacheLastUpdatedAtMs = Date.now()
  const served = new Map<string, number>()
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    served.set(peer.peerId, (served.get(peer.peerId) ?? 0) + 1)
    return jsonResponse(request.requestId, 200, answer())
  }

  for (let i = 0; i < 20; i += 1) await invokeProxy(proxy, modelRequest())

  assert.ok((served.get(cheap.peerId) ?? 0) > 0 && (served.get(pricier.peerId) ?? 0) > 0, JSON.stringify([...served]))
  assert.equal(served.get(extra.peerId) ?? 0, 0, 'a seller ten times the price gets no share')
})

test('a seller far slower than usual is given up on so the next seller can answer', async () => {
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
  for (let i = 0; i < 3; i += 1) (proxy as any)._recordSellerSuccess(cheap.peerId, 'gpt-5', { firstTokenMs: 100, outputTokens: 0, streamed: false })
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }, options: { signal: AbortSignal }) => {
    attempts.push(peer.peerId)
    if (peer.peerId !== cheap.peerId) return jsonResponse(request.requestId, 200, answer())
    return new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })
    })
  }
  const timers: Array<() => void> = []
  const realSetTimeout = globalThis.setTimeout
  ;(globalThis as any).setTimeout = (fn: () => void, ms: number) => {
    // The per-attempt timeout (at least 30 s): fire it now instead of waiting.
    if (ms >= 30_000) { timers.push(fn); return { unref() {} } as any }
    return realSetTimeout(fn, ms)
  }
  try {
    const pending = invokeProxy(proxy, modelRequest())
    while (timers.length === 0) await new Promise((resolve) => realSetTimeout(resolve, 1))
    timers.shift()!()
    const res = await pending
    assert.equal(res.statusCode, 200)
    assert.deepEqual(attempts, [cheap.peerId, pricier.peerId])
    assert.match(sellerHealthOf(proxy, cheap, clock.now()).lastFailureReason, /no answer within \d+s/)
  } finally {
    ;(globalThis as any).setTimeout = realSetTimeout
  }
})

test('an image generation slower than the seller usually is still waited for, not generated again by the next seller', async () => {
  const clock = makeTestClock()
  const imageSeller = (seed: string, input: number, output: number): PeerInfo => {
    const peer = makePeer(seed, ['openai'])
    peer.reputationScore = 80
    peer.providerPricing = { openai: { defaults: { inputUsdPerMillion: input, outputUsdPerMillion: output }, services: { 'venice-sd35': { inputUsdPerMillion: input, outputUsdPerMillion: output } } } }
    peer.providerServiceApiProtocols = { openai: { services: { 'venice-sd35': ['openai-images'] } } }
    peer.providerServiceCapabilities = { openai: { services: { 'venice-sd35': { outputs: ['image'] } } } }
    return peer
  }
  const cheap = imageSeller('a', 1, 2)
  const pricier = imageSeller('b', 1, 2.4)
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
  // Enough history to arm the adaptive timer for the first seller.
  for (let i = 0; i < 3; i += 1) (proxy as any)._recordSellerSuccess(cheap.peerId, 'venice-sd35', { firstTokenMs: 100, outputTokens: 0, streamed: false })
  const attempts: string[] = []
  let finishImage!: () => void
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }, options: { signal: AbortSignal }) => {
    attempts.push(peer.peerId)
    if (peer.peerId !== cheap.peerId) return jsonResponse(request.requestId, 200, { data: [{ b64_json: 'second' }] })
    return new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })
      finishImage = () => resolve(jsonResponse(request.requestId, 200, { data: [{ b64_json: 'first' }] }))
    })
  }
  const timers: Array<() => void> = []
  const realSetTimeout = globalThis.setTimeout
  ;(globalThis as any).setTimeout = (fn: () => void, ms: number) => {
    // Timers from 30 s up to the two-minute adaptive cap: let them all fire, as if the
    // generation took longer than they allow but stayed within the seller's request budget.
    if (ms >= 30_000 && ms <= 120_000) { timers.push(fn); return { unref() {} } as any }
    return realSetTimeout(fn, ms)
  }
  try {
    let answered = false
    const pending = invokeProxy(proxy, makeProxyRequest({
      path: '/v1/images/generations',
      body: { model: 'venice-sd35', prompt: 'a landscape' },
    })).finally(() => { answered = true })
    // Fail, rather than hang, if routing answers without ever reaching a seller.
    for (let waited = 0; attempts.length === 0; waited += 1) {
      if (answered) assert.fail(`the proxy answered ${(await pending).statusCode} without dispatching to a seller`)
      if (waited >= 2_000) assert.fail('no seller was dispatched to within 2 s')
      await new Promise((resolve) => realSetTimeout(resolve, 1))
    }
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve))
    while (timers.length > 0) timers.shift()!()
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve))
    finishImage()
    const res = await pending
    assert.equal(res.statusCode, 200)
    assert.deepEqual(attempts, [cheap.peerId])
    assert.equal(JSON.parse(res.body).data[0].b64_json, 'first')
  } finally {
    ;(globalThis as any).setTimeout = realSetTimeout
  }
})

type DeadlineSendOptions = NodeRequestOptions & { signal: AbortSignal }

/** Waits `ms` on the test's clock, or rejects as soon as the attempt is given up on. */
const abortableSleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) { reject(signal.reason); return }
  const timer = setTimeout(resolve, ms)
  signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason) }, { once: true })
})

/**
 * Two model sellers on a mocked clock. The cheaper one starts answering in `usualMs` and generates
 * so fast its own deadline is four times that, never under 30 s: 30 s for the default second.
 */
function proxyWithSeller(t: TestContext, usualMs = 1_000) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
  for (let i = 0; i < 3; i += 1) {
    (proxy as any)._recordSellerSuccess(cheap.peerId, 'gpt-5', { firstTokenMs: usualMs, streamMs: 1_000, outputTokens: 1_000_000, streamed: true })
  }
  return { clock, cheap, pricier, proxy }
}

/**
 * Sends a model request, moving the mocked clock a second at a time until it is answered. Fails
 * after a minute of that clock: nothing moves the clock after that, so it would never be answered.
 */
async function invokeOnSellerDeadlineClock(t: TestContext, proxy: BuyerProxy) {
  let done = false
  const pending = invokeProxy(proxy, modelRequest()).finally(() => { done = true })
  for (let tick = 0; tick < 60 && !done; tick += 1) {
    for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve))
    t.mock.timers.tick(1_000)
  }
  for (let i = 0; i < 10 && !done; i += 1) await new Promise((resolve) => setImmediate(resolve))
  assert.ok(done, 'the request was not answered within a minute of the test clock')
  return pending
}

for (const [name, sellerStartAfterPayment] of [
  ['the node times the attempt the seller answers', () => Date.now()],
  ['the seller may hold the attempt for a payment', () => null],
] as const) {
  test(`a payment wait does not count against the seller's own deadline when ${name}`, async (t) => {
    const { clock, cheap, proxy } = proxyWithSeller(t)
    const attempts: string[] = []
    ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }, options: DeadlineSendOptions) => {
      attempts.push(peer.peerId)
      options.onSellerStart?.(Date.now())
      // The 402 and a channel opening that takes 25 s, each within its own bounds...
      await abortableSleep(25_000, options.signal)
      options.onSellerStart?.(sellerStartAfterPayment())
      // ...then the seller answers in 8 s: 33 s in all, past the seller's 30 s.
      await abortableSleep(8_000, options.signal)
      return jsonResponse(request.requestId, 200, answer())
    }

    const res = await invokeOnSellerDeadlineClock(t, proxy)

    assert.equal(res.statusCode, 200)
    assert.deepEqual(attempts, [cheap.peerId], 'the seller was given up on during the payment wait')
    assert.equal(sellerHealthOf(proxy, cheap, clock.now()).failures, 0)
  })
}

test(`an untimed attempt to a silent seller still fails over at the seller's own deadline`, async (t) => {
  // A seller that usually starts in a second: its own deadline is 30 s.
  const { clock, cheap, pricier, proxy } = proxyWithSeller(t)
  const attempts: string[] = []
  let failoverAt = 0
  const startedAt = Date.now()
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }, options: DeadlineSendOptions) => {
    attempts.push(peer.peerId)
    if (peer.peerId === cheap.peerId) {
      // Skipping first-token attribution must never disable or stretch adaptive failover.
      options.onSellerStart?.(null)
      await abortableSleep(5 * 60_000, options.signal)
    } else {
      failoverAt = Date.now()
      options.onSellerStart?.(failoverAt)
    }
    return jsonResponse(request.requestId, 200, answer())
  }

  const res = await invokeOnSellerDeadlineClock(t, proxy)

  assert.equal(res.statusCode, 200)
  assert.deepEqual(attempts, [cheap.peerId, pricier.peerId])
  assert.equal(failoverAt - startedAt, 30_000)
  assert.match(sellerHealthOf(proxy, cheap, clock.now()).lastFailureReason, /no answer within 30s/)
})

test(`the seller's own deadline stops while the buyer negotiates its 402`, async (t) => {
  const { clock, cheap, proxy } = proxyWithSeller(t)
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (
    peer: PeerInfo,
    request: { requestId: string },
    options: DeadlineSendOptions,
  ) => {
    attempts.push(peer.peerId)
    options.onSellerStart?.(Date.now())
    // The seller answers 402 at once; opening the channel and waiting for its lock takes 31 s.
    await abortableSleep(100, options.signal)
    options.onPaymentWait?.()
    await abortableSleep(31_000, options.signal)
    // The paid retry, answered in 3 s.
    options.onSellerStart?.(Date.now())
    await abortableSleep(3_000, options.signal)
    return jsonResponse(request.requestId, 200, answer())
  }

  const res = await invokeOnSellerDeadlineClock(t, proxy)

  assert.equal(res.statusCode, 200)
  assert.deepEqual(attempts, [cheap.peerId], 'the seller was given up on during the payment negotiation')
  assert.equal(sellerHealthOf(proxy, cheap, clock.now()).failures, 0)
})

test('seller health survives a restart', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'antseed-health-'))
  try {
    const clock = makeTestClock()
    const first = new BuyerProxy({ port: 0, dataDir, node: { router: null } as any, now: clock.now })
    ;(first as any)._recordSellerFailure('a'.repeat(40), 'gpt-5', 'HTTP 403')
    await (first as any).stop()
    const second = new BuyerProxy({ port: 0, dataDir, node: { router: null } as any, now: clock.now })
    await (second as any)._hydratePeersFromStateFile()
    assert.equal((second as any)._sellerHealth.stats('a'.repeat(40), (second as any)._healthServiceKey('gpt-5'), clock.now())?.firstTokenMs ?? null, null)
    assert.equal((second as any)._sellerHealth.stats('a'.repeat(40), (second as any)._healthServiceKey('gpt-5'), clock.now()).failures, 1)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('requests of one identified conversation stay on one seller; others spread', async () => {
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const proxy = new BuyerProxy({
    adaptiveRouting: { random: Math.random, explorationRate: 0 },
    port: 0, dataDir: '/tmp/antseed-test', node: { router: permissiveRouter() } as any, now: clock.now, routingPreferences: priceAndTrustPreferences,
  })
  ;(proxy as any)._getPeers = async () => [cheap, pricier]
  ;(proxy as any)._cacheLastUpdatedAtMs = Date.now()
  const served: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    served.push(peer.peerId)
    return jsonResponse(request.requestId, 200, answer())
  }
  const turn = (cacheKey: string | null, n: number) => makeProxyRequest({
    body: { model: 'gpt-5', messages: [{ role: 'user', content: `turn ${n}` }], ...(cacheKey ? { prompt_cache_key: cacheKey } : {}) },
  })

  for (let n = 0; n < 8; n += 1) await invokeProxy(proxy, turn('conversation-1', n))
  assert.equal(new Set(served).size, 1, 'every turn on the seller holding the cache')

  served.length = 0
  for (let n = 0; n < 30; n += 1) await invokeProxy(proxy, turn(`conversation-${n + 2}`, 0))
  assert.equal(new Set(served).size, 2, 'different conversations still spread')
})

test('spreading stays on sellers with an open channel instead of reserving on new ones', async () => {
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const proxy = new BuyerProxy({
    adaptiveRouting: { random: Math.random },
    port: 0, dataDir: '/tmp/antseed-test',
    node: { router: permissiveRouter(), getActiveBuyerChannels: () => [{ peerId: pricier.peerId }] } as any,
    now: clock.now, routingPreferences: priceAndTrustPreferences,
  })
  ;(proxy as any)._getPeers = async () => [cheap, pricier]
  ;(proxy as any)._cacheLastUpdatedAtMs = Date.now()
  const served = new Set<string>()
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    served.add(peer.peerId)
    return jsonResponse(request.requestId, 200, answer())
  }
  for (let i = 0; i < 20; i += 1) await invokeProxy(proxy, modelRequest())
  assert.deepEqual([...served], [pricier.peerId])
})

test('listing models reads the open channels once, not once per model', async () => {
  const { cheap, pricier } = makeModelSellers()
  const models = ['gpt-5', 'model-b', 'model-c', 'model-d']
  for (const peer of [cheap, pricier]) {
    const price = peer.providerPricing!.openai!.services!['gpt-5']!
    peer.providerPricing!.openai!.services = Object.fromEntries(models.map((model) => [model, price]))
    peer.providerServiceApiProtocols = { openai: { services: Object.fromEntries(models.map((model) => [model, ['openai-chat-completions']])) } }
  }
  let reads = 0
  const proxy = new BuyerProxy({
    port: 0, dataDir: '/tmp/antseed-test',
    node: { router: permissiveRouter(), getActiveBuyerChannels: () => { reads += 1; return [{ peerId: pricier.peerId }] } } as any,
    routingPreferences: priceAndTrustPreferences,
  })
  ;(proxy as any)._getPeers = async () => [cheap, pricier]
  ;(proxy as any)._cacheLastUpdatedAtMs = Date.now()

  const listed = await invokeProxy(proxy, makeProxyRequest({ method: 'GET', path: '/v1/models' }))
  assert.equal(listed.statusCode, 200)
  const ids = (JSON.parse(listed.body).data as Array<{ id: string }>).map((model) => model.id).sort()
  assert.deepEqual(ids, [...models].sort())
  assert.equal(reads, 1)
})

test('a seller already holding as many of our requests as it advertises it can take is not chosen first', async () => {
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  cheap.maxConcurrency = 1
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    attempts.push(peer.peerId)
    return jsonResponse(request.requestId, 200, answer())
  }
  ;(proxy as any)._inFlightBySeller.set(cheap.peerId, 1)
  await invokeProxy(proxy, modelRequest())
  assert.deepEqual(attempts, [pricier.peerId])

  assert.equal((proxy as any)._inFlightBySeller.get(pricier.peerId) ?? 0, 0, 'in-flight counts are released')
})

test('a seller that answers on its own retry after a 429 is not counted against', async () => {
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    attempts.push(peer.peerId)
    return attempts.length === 1
      ? { requestId: request.requestId, statusCode: 429, headers: { 'content-type': 'application/json', 'retry-after': '0' }, body: Buffer.from('{"error":{"message":"busy"}}') }
      : jsonResponse(request.requestId, 200, answer())
  }

  const res = await invokeProxy(proxy, modelRequest())

  assert.equal(res.statusCode, 200)
  assert.deepEqual(attempts, [cheap.peerId, cheap.peerId])
  const health = sellerHealthOf(proxy, cheap, clock.now())
  assert.equal(health.successes, 1)
  assert.equal(health.failures, 0)
})

/** A seller's 429 asking to retry after `retryAfter`: by default its usage limit for this buyer. */
const tooManyRequests = (requestId: string, retryAfter: string, code = 'buyer_usage_limited') => {
  const response = jsonResponse(requestId, 429, { error: { code, message: 'retry later' } })
  return { ...response, headers: { ...response.headers, 'retry-after': retryAfter } }
}

test('a seller\'s 429 with a retry-after of more than 10 seconds is not retried while another seller is left', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    attempts.push(peer.peerId === cheap.peerId ? 'cheap' : 'pricier')
    if (peer.peerId === cheap.peerId) return tooManyRequests(request.requestId, '900')
    return jsonResponse(request.requestId, 200, answer())
  }
  const startedAt = Date.now()
  assert.equal((await invokeOnSellerDeadlineClock(t, proxy)).statusCode, 200)
  assert.deepEqual({ attempts, slowerThan3s: Date.now() - startedAt > 3_000 }, { attempts: ['cheap', 'pricier'], slowerThan3s: false })
})

test('a seller\'s long retry-after is remembered per buyer identity, until it passes', async () => {
  const clock = makeTestClock()
  const { cheap, extra } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, extra], [cheap, extra], permissiveRouter(), clock.now, priceAndTrustPreferences)
  ;(proxy as any)._mayUseBuyerIdentity = () => true
  ;(proxy as any)._resolveBuyerIdentity = async (name: string | undefined) => name ?? null
  const attempts: string[] = []
  let limited = true
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest, options: { buyerIdentity?: string }) => {
    const identity = options?.buyerIdentity ?? 'none'
    attempts.push(`${identity}:${peer.peerId === cheap.peerId ? 'cheap' : 'extra'}`)
    if (peer.peerId === cheap.peerId && identity === 'team-a' && limited) return tooManyRequests(request.requestId, '900')
    return jsonResponse(request.requestId, 200, answer())
  }
  const ask = async (identity: string) => {
    const res = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-5', messages: [] }, headers: { 'x-antseed-buyer-identity': identity } }))
    assert.equal(res.statusCode, 200, res.body)
  }
  const phase = async (run: () => Promise<void>) => { attempts.length = 0; await run(); return [...attempts] }

  // The limited seller is ten times cheaper, so price alone would put it first.
  const limitedNow = await phase(() => ask('team-a'))
  clock.advance(60_000)
  const minuteLater = await phase(async () => { await ask('team-a'); await ask('team-b') })
  limited = false
  clock.advance(900_000)
  const afterRetryAfter = await phase(() => ask('team-a'))
  assert.deepEqual({ limitedNow, minuteLater, afterRetryAfter }, {
    limitedNow: ['team-a:cheap', 'team-a:extra'],
    minuteLater: ['team-a:extra', 'team-b:cheap'],
    afterRetryAfter: ['team-a:cheap'],
  })
})

// A long retry-after moves the seller back only for the service asked for:
// not for its other models, also when it is the seller's usage limit for this
// buyer (that limit also refuses a request too large for what is left, while a
// smaller one would still fit), and not for its unrestricted offer of a model
// when it was its coding-only offer that asked.
for (const scope of [
  { name: 'a seller\'s long retry-after for one model does not move it back for its other models', code: 'rate_limited', limitedService: 'gpt-5', otherService: 'gpt-5-mini' },
  { name: 'a seller\'s usage limit for this buyer for one model does not move it back for its other models', code: 'buyer_usage_limited', limitedService: 'gpt-5', otherService: 'gpt-5-mini' },
  { name: 'a seller\'s long retry-after for a coding-only offer does not move back its unrestricted offer of the model', code: 'rate_limited', limitedService: 'opus-5-coding-only', otherService: 'opus-5' },
]) {
  test(scope.name, async () => {
    const clock = makeTestClock()
    const { cheap, extra } = makeModelSellers()
    for (const peer of [cheap, extra]) {
      const prices = peer.providerPricing!.openai!.services!['gpt-5']!
      peer.providerPricing!.openai!.services = { [scope.limitedService]: prices, [scope.otherService]: prices }
      peer.providerServiceApiProtocols = { openai: { services: { [scope.limitedService]: ['openai-chat-completions'], [scope.otherService]: ['openai-chat-completions'] } } }
    }
    const proxy = makeBuyerProxyWithPeers([cheap, extra], [cheap, extra], permissiveRouter(), clock.now, priceAndTrustPreferences)
    const attempts: string[] = []
    ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
      const model = JSON.parse(Buffer.from(request.body).toString('utf8')).model as string
      attempts.push(`${model}:${peer.peerId === cheap.peerId ? 'cheap' : 'extra'}`)
      if (peer.peerId === cheap.peerId && model === scope.limitedService) return tooManyRequests(request.requestId, '900', scope.code)
      return jsonResponse(request.requestId, 200, answer())
    }
    const ask = (model: string) => invokeProxy(proxy, makeProxyRequest({ body: { model, messages: [] } }))
    assert.equal((await ask(scope.limitedService)).statusCode, 200)
    clock.advance(60_000)
    assert.equal((await ask(scope.otherService)).statusCode, 200)
    assert.deepEqual(attempts, [`${scope.limitedService}:cheap`, `${scope.limitedService}:extra`, `${scope.otherService}:cheap`])
  })
}

test('a seller\'s long retry-after through one provider does not move it back through another', async () => {
  const clock = makeTestClock()
  const { cheap, extra } = makeModelSellers()
  for (const peer of [cheap, extra]) {
    peer.providers = ['openai', 'other']
    peer.providerPricing!.other = peer.providerPricing!.openai!
    peer.providerServiceApiProtocols = { openai: peer.providerServiceApiProtocols!.openai!, other: peer.providerServiceApiProtocols!.openai! }
  }
  const proxy = makeBuyerProxyWithPeers([cheap, extra], [cheap, extra], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    const provider = request.headers['x-antseed-provider']
    attempts.push(`${provider}:${peer.peerId === cheap.peerId ? 'cheap' : 'extra'}`)
    if (peer.peerId === cheap.peerId && provider === 'openai') return tooManyRequests(request.requestId, '900')
    return jsonResponse(request.requestId, 200, answer())
  }
  const ask = (provider: string) => invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-5', messages: [] }, headers: { 'x-antseed-provider': provider } }))
  assert.equal((await ask('openai')).statusCode, 200)
  clock.advance(60_000)
  assert.equal((await ask('other')).statusCode, 200)
  assert.deepEqual(attempts, ['openai:cheap', 'openai:extra', 'other:cheap'])
})

test('a seller\'s retry-after given as an HTTP date is followed like one in seconds', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  const clock = makeTestClock()
  const { cheap, extra } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, extra], [cheap, extra], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  const until = new Date(clock.now() + 900_000).toUTCString()
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    attempts.push(peer.peerId === cheap.peerId ? 'cheap' : 'extra')
    if (peer.peerId === cheap.peerId && clock.now() < Date.parse(until)) return tooManyRequests(request.requestId, until)
    return jsonResponse(request.requestId, 200, answer())
  }
  const startedAt = Date.now()
  assert.equal((await invokeOnSellerDeadlineClock(t, proxy)).statusCode, 200)
  const slowerThan3s = Date.now() - startedAt > 3_000
  clock.advance(60_000)
  assert.equal((await invokeOnSellerDeadlineClock(t, proxy)).statusCode, 200)
  clock.advance(900_000)
  assert.equal((await invokeOnSellerDeadlineClock(t, proxy)).statusCode, 200)
  assert.deepEqual({ attempts, slowerThan3s }, { attempts: ['cheap', 'extra', 'extra', 'cheap'], slowerThan3s: false })
})

test('a seller drawn to share traffic but asked to retry later leaves the draw to the other seller with an open channel', async () => {
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const middle = makePeer('d', ['openai'])
  middle.reputationScore = 80
  middle.providerPricing = { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2.2 }, services: { 'gpt-5': { inputUsdPerMillion: 1, outputUsdPerMillion: 2.2 } } } }
  middle.providerServiceApiProtocols = { openai: { services: { 'gpt-5': ['openai-chat-completions'] } } }
  const proxy = new BuyerProxy({
    // The draw always takes the pool's first seller: the best one with an open channel.
    adaptiveRouting: { random: () => 0, explorationRate: 0, spreadTolerance: 100 },
    port: 0, dataDir: '/tmp/antseed-test',
    node: { router: permissiveRouter(), getActiveBuyerChannels: () => [{ peerId: middle.peerId }, { peerId: pricier.peerId }] } as any,
    now: clock.now, routingPreferences: priceAndTrustPreferences,
  })
  ;(proxy as any)._getPeers = async () => [cheap, middle, pricier]
  ;(proxy as any)._cacheLastUpdatedAtMs = Date.now()
  const name = (peer: PeerInfo) => peer.peerId === cheap.peerId ? 'cheap (new channel)' : peer.peerId === middle.peerId ? 'middle' : 'pricier'
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    attempts.push(name(peer))
    if (peer.peerId === middle.peerId) return tooManyRequests(request.requestId, '900')
    return jsonResponse(request.requestId, 200, answer())
  }
  // The sellers with an open channel have been slow and the other one fast,
  // so the one that needs a new channel still leads the order despite the
  // wait to reserve on it.
  const openChannelsSlow = () => {
    for (const peer of [cheap, middle, pricier]) {
      (proxy as any)._sellerHealth.forget(peer.peerId)
      ;(proxy as any)._sellerHealth.recordSuccess(peer.peerId, (proxy as any)._healthServiceKey('gpt-5'), clock.now(),
        { firstTokenMs: peer === cheap ? 1_000 : 30_000, streamed: false })
    }
  }
  openChannelsSlow()
  assert.equal((await invokeProxy(proxy, modelRequest())).statusCode, 200)
  const first = [...attempts]
  // Only the retry-after should change the order: reset what this request taught seller health.
  openChannelsSlow()
  attempts.length = 0
  clock.advance(60_000)
  assert.equal((await invokeProxy(proxy, modelRequest())).statusCode, 200)
  assert.deepEqual({ first, second: attempts }, { first: ['middle', 'cheap (new channel)'], second: ['pricier'] })
})

test('an answer to a request sent before a seller asked to retry later leaves that mark', async () => {
  const clock = makeTestClock()
  const { cheap, extra } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, extra], [cheap, extra], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  let cheapCalls = 0
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    attempts.push(peer.peerId === cheap.peerId ? 'cheap' : 'extra')
    if (peer.peerId === extra.peerId) return jsonResponse(request.requestId, 200, answer())
    cheapCalls += 1
    if (cheapCalls > 1) return tooManyRequests(request.requestId, '900', 'rate_limited')
    await held
    return jsonResponse(request.requestId, 200, answer())
  }
  // The first request is under way on the seller when the second is refused for 15 minutes.
  const earlier = invokeProxy(proxy, modelRequest())
  while (attempts.length === 0) await new Promise((resolve) => setImmediate(resolve))
  assert.equal((await invokeProxy(proxy, modelRequest())).statusCode, 200)
  release()
  assert.equal((await earlier).statusCode, 200)
  attempts.length = 0
  assert.equal((await invokeProxy(proxy, modelRequest())).statusCode, 200)
  assert.deepEqual(attempts, ['extra'])
})

test('a seller tried last for its retry-after still serves when the others fail, and is first again once it answers', async () => {
  const clock = makeTestClock()
  const { cheap, extra } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, extra], [cheap, extra], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  let cheapLimited = true
  let extraDown = false
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    attempts.push(peer.peerId === cheap.peerId ? 'cheap' : 'extra')
    if (peer.peerId === cheap.peerId && cheapLimited) return tooManyRequests(request.requestId, '900')
    if (peer.peerId === extra.peerId && extraDown) return jsonResponse(request.requestId, 503, { error: { message: 'upstream down' } })
    return jsonResponse(request.requestId, 200, answer())
  }
  assert.equal((await invokeProxy(proxy, modelRequest())).statusCode, 200)
  clock.advance(60_000)
  cheapLimited = false
  extraDown = true
  assert.equal((await invokeProxy(proxy, modelRequest())).statusCode, 200)
  clock.advance(60_000)
  extraDown = false
  assert.equal((await invokeProxy(proxy, modelRequest())).statusCode, 200)
  assert.deepEqual(attempts, ['cheap', 'extra', 'extra', 'cheap', 'cheap'])
})

test('a seller asking to retry in 10 seconds or less is asked again as before while another seller is left', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  const clock = makeTestClock()
  const { cheap, extra } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, extra], [cheap, extra], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    attempts.push(peer.peerId === cheap.peerId ? 'cheap' : 'extra')
    return attempts.length === 1 ? tooManyRequests(request.requestId, '5', 'rate_limited') : jsonResponse(request.requestId, 200, answer())
  }
  const res = await invokeOnSellerDeadlineClock(t, proxy)
  // Its answer to the retry ends the mark its 429 set, so it is first again.
  const next = await invokeOnSellerDeadlineClock(t, proxy)
  assert.deepEqual(
    { status: res.statusCode, next: next.statusCode, attempts },
    { status: 200, next: 200, attempts: ['cheap', 'cheap', 'cheap'] },
  )
})

test('the last seller not asked to retry later keeps the full timeout when only such a seller follows it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  const clock = makeTestClock()
  const { cheap, extra } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, extra], [cheap, extra], permissiveRouter(), clock.now, priceAndTrustPreferences)
  // The seller tried instead usually starts in a second: its own deadline is 30 s.
  for (let i = 0; i < 3; i += 1) {
    (proxy as any)._recordSellerSuccess(extra.peerId, 'gpt-5', { firstTokenMs: 1_000, streamMs: 1_000, outputTokens: 1_000_000, streamed: true })
  }
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }, options: DeadlineSendOptions) => {
    attempts.push(peer.peerId === cheap.peerId ? 'cheap' : 'extra')
    options.onSellerStart?.(Date.now())
    if (peer.peerId === cheap.peerId) return tooManyRequests(request.requestId, '900', 'rate_limited')
    // On the second request, past its own 30 s deadline, within the full timeout.
    if (attempts.length > 2) await abortableSleep(35_000, options.signal)
    return jsonResponse(request.requestId, 200, answer())
  }
  const first = await invokeOnSellerDeadlineClock(t, proxy)
  const second = await invokeOnSellerDeadlineClock(t, proxy)
  assert.deepEqual(
    { first: first.statusCode, second: second.statusCode, attempts },
    { first: 200, second: 200, attempts: ['cheap', 'extra', 'extra'] },
  )
})

test('the only seller is asked again for a short retry-after, and not for a long one', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  const clock = makeTestClock()
  const { cheap } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap], [cheap], permissiveRouter(), clock.now, priceAndTrustPreferences)
  let retryAfter = '900'
  let attempts = 0
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: SerializedHttpRequest) => {
    attempts += 1
    return tooManyRequests(request.requestId, retryAfter)
  }
  const long = await invokeOnSellerDeadlineClock(t, proxy)
  const longAttempts = attempts
  attempts = 0
  retryAfter = '3'
  clock.advance(60_000)
  const short = await invokeOnSellerDeadlineClock(t, proxy)
  assert.deepEqual(
    { long: { status: long.statusCode, retryAfter: long.headers['retry-after'], attempts: longAttempts }, short: { status: short.statusCode, attempts } },
    { long: { status: 429, retryAfter: '900', attempts: 1 }, short: { status: 429, attempts: 3 } },
  )
})

test('requests from other sites never reach the paid or control routes', async () => {
  const proxy = makeBuyerProxyWithPeers([], [])
  let stateWrites = 0
  ;(proxy as any)._mergeStateFile = async () => { stateWrites += 1 }
  let sends = 0
  ;(proxy as any)._node.sendRequest = async () => { sends += 1; throw new Error('must not route') }
  const crossSite: Record<string, string>[] = [
    { host: '127.0.0.1:8377', origin: 'https://evil.example', 'content-type': 'text/plain' },
    { host: 'rebind.example:8377', origin: 'http://rebind.example:8377' },
    { host: '127.0.0.1:8377', 'sec-fetch-site': 'cross-site' },
  ]
  for (const headers of crossSite) {
    const route = await invokeProxy(proxy, makeProxyRequest({ path: '/_antseed/route', headers, body: { model: 'gpt-4o' } }))
    assert.equal(route.statusCode, 403)
    assert.equal(JSON.parse(route.body).error.code, 'non_local_request')
    const paid = await invokeProxy(proxy, makeProxyRequest({ path: '/v1/chat/completions', headers }))
    assert.equal(paid.statusCode, 403)
  }
  assert.equal(stateWrites, 0)
  assert.equal(sends, 0)
  assert.equal((proxy as any)._defaultRoutedModel, null)

  const local = await invokeProxy(proxy, makeProxyRequest({
    path: '/_antseed/route', headers: { host: 'localhost:8377', origin: 'http://localhost:5173' }, body: { model: 'gpt-4o' },
  }))
  assert.equal(local.statusCode, 200)
  assert.equal(stateWrites, 1)
})

test('the state file records the limits the buyer enforces, for verifier run', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-buyer-settings-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const proxy = new BuyerProxy({
    port: 0,
    dataDir: dir,
    configPath: '/home/a/.antseed/config.validation.json',
    minPeerReputation: 20,
    maxPricing: { inputUsdPerMillion: 10, outputUsdPerMillion: 50 },
    maxReserveAmountUsdc: '500000',
    node: { router: null } as any,
  })
  await (proxy as any)._writeStateFile('connected')
  const persisted = JSON.parse(await readFile(join(dir, 'buyer.state.json'), 'utf-8')) as Record<string, unknown>
  assert.deepEqual(persisted['settings'], {
    minPeerReputation: 20,
    maxPricing: { inputUsdPerMillion: 10, outputUsdPerMillion: 50 },
    maxReserveAmountUsdc: '500000',
  })
})

test('a buyer payment negotiation failure counts like a busy answer, flat or adapted to the model API', () => {
  const negotiation = {
    requestId: 'r', statusCode: 503, headers: { 'content-type': 'application/json', 'retry-after': '2' },
    body: new TextEncoder().encode(JSON.stringify({ error: 'payment_negotiation_failed', reason: 'catch_up_incomplete', message: 'The seller is still waiting for payment of earlier requests on this channel. Retry the request.' })),
  }
  const bodies = [Buffer.from(negotiation.body)]
  for (const protocol of ['openai-chat-completions', 'anthropic-messages'] as const) {
    for (const pinned of [false, true]) {
      bodies.push(Buffer.from(adaptPeerFaultErrorResponse(negotiation, protocol, { pinned, peerId: 'a'.repeat(40) }).body))
    }
  }
  for (const responseBody of bodies) {
    const attempt = classifyFailedAttempt({ done: false, statusCode: 503, responseBody, responseHeaders: {}, errorMessage: null })
    assert.deepEqual({ sellerOnly: attempt.sellerOnly, weight: attempt.weight }, { sellerOnly: false, weight: 0.5 }, responseBody.toString())
    // Peer health records it as busy, so a burst never cools the seller down.
    assert.equal(healthStatusFor({ statusCode: 503, body: responseBody }), 429)
  }
  // Any other 503 is still the seller's.
  assert.equal(classifyFailedAttempt({ done: false, statusCode: 503, responseBody: Buffer.from('{"error":"overloaded"}'), responseHeaders: {}, errorMessage: null }).sellerOnly, true)
  assert.equal(healthStatusFor({ statusCode: 503, body: Buffer.from('{"error":"overloaded"}') }), 503)
})

test('speech requests route only to speech services and return the audio unchanged', async () => {
  const chat = makePeer('a', ['openai'])
  chat.reputationScore = 95
  chat.providerServiceApiProtocols = { openai: { services: { 'tts-kokoro': ['openai-chat-completions'] } } }
  const speech = makeSpeechPeer('b', ['af_sky'], 50)
  const proxy = makeBuyerProxyWithPeers([chat, speech], [chat, speech], permissiveRouter())
  const sent: Array<{ peer: string; path: string; body: Record<string, unknown> }> = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string; path: string; body: Uint8Array }) => {
    sent.push({ peer: peer.peerId, path: request.path, body: JSON.parse(Buffer.from(request.body).toString()) })
    return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'audio/mpeg' }, body: Buffer.from('ID3-audio-bytes') }
  }

  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/audio/speech',
    body: { model: 'tts-kokoro', input: 'Hello there.', voice: 'af_sky' },
  }))

  assert.equal(res.statusCode, 200, res.body)
  assert.equal(res.headers['content-type'], 'audio/mpeg')
  assert.equal(res.body, 'ID3-audio-bytes')
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.peer, speech.peerId)
  assert.equal(sent[0]!.path, '/v1/audio/speech')
  assert.equal(sent[0]!.body.input, 'Hello there.')
})

test('speech requests route only to sellers that offer the requested voice', async () => {
  // The two best-ranked sellers do not offer the voice; only the third does.
  const first = makeSpeechPeer('a', ['am_adam'], 95)
  const second = makeSpeechPeer('b', ['am_adam'], 90)
  const third = makeSpeechPeer('c', ['af_sky', 'am_adam'], 50)
  const proxy = makeBuyerProxyWithPeers([first, second, third], [first, second, third], permissiveRouter())
  const sent: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    sent.push(peer.peerId)
    return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'audio/mpeg' }, body: Buffer.from('audio') }
  }

  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/audio/speech',
    body: { model: 'tts-kokoro', input: 'Hello there.', voice: 'af_sky' },
  }))

  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(sent, [third.peerId])
})

/** One peer selling `tts-kokoro` through a cheaper provider without `af_sky` and a dearer one with it. */
function makeTwoProviderSpeechPeer(): PeerInfo {
  const peer = makePeer('a', ['cheap', 'voiced'])
  const service = (voices: string[]) => ({ inputs: ['text' as const], outputs: ['audio' as const], speech: { voices } })
  const perCharacter = (priceUsd: number) => ({ 'openai-audio-speech': { version: 1 as const, components: [{ unit: 'input_characters' as const, priceUsd }] } })
  peer.providerServiceApiProtocols = {
    cheap: { services: { 'tts-kokoro': ['openai-audio-speech'] } },
    voiced: { services: { 'tts-kokoro': ['openai-audio-speech'] } },
  }
  peer.providerServiceCapabilities = {
    cheap: { services: { 'tts-kokoro': service(['am_adam']) } },
    voiced: { services: { 'tts-kokoro': service(['af_sky']) } },
  }
  peer.providerServiceUnitBillingModels = {
    cheap: { services: { 'tts-kokoro': perCharacter(0.000001) } },
    voiced: { services: { 'tts-kokoro': perCharacter(0.00002) } },
  }
  return peer
}

for (const pinned of [false, true]) {
  test(`a${pinned ? ' pinned' : ''} speech request uses the peer provider that offers its voice, even when another is cheaper`, async () => {
    const peer = makeTwoProviderSpeechPeer()
    const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
    const providers: string[] = []
    ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: { requestId: string; headers: Record<string, string> }) => {
      providers.push(request.headers['x-antseed-provider'] ?? '')
      return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'audio/mpeg' }, body: Buffer.from('audio') }
    }

    const res = await invokeProxy(proxy, makeProxyRequest({
      path: '/v1/audio/speech',
      body: { model: pinned ? `${peer.peerId}@tts-kokoro` : 'tts-kokoro', input: 'Hello there.', voice: 'af_sky' },
    }))

    assert.equal(res.statusCode, 200, res.body)
    assert.deepEqual(providers, ['voiced'])
  })
}

test('a voice no seller offers is refused with the voices that are available', async () => {
  const peers = [makeSpeechPeer('a', ['am_adam']), makeSpeechPeer('b', ['af_sky', 'am_adam'])]
  const proxy = makeBuyerProxyWithPeers(peers, peers, permissiveRouter())
  let sent = 0
  ;(proxy as any)._node.sendRequest = async () => { sent += 1; throw new Error('must not be sent') }

  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/audio/speech',
    body: { model: 'tts-kokoro', input: 'Hello there.', voice: 'nova' },
  }))

  assert.equal(res.statusCode, 400, res.body)
  assert.equal(sent, 0)
  const error = JSON.parse(res.body).error
  assert.equal(error.code, 'unsupported_voice')
  assert.equal(error.param, 'voice')
  assert.deepEqual(error.available_voices, ['af_sky', 'am_adam'])
})

test('lip-synced video creates route only to sellers whose model takes audio_url', async () => {
  const peer = (seed: string, reputation: number, supportedParameters: string[]) => {
    const p = makePeer(seed, ['venice-video'])
    p.reputationScore = reputation
    p.providerServiceApiProtocols = { 'venice-video': { services: { 'ref-model': ['venice-video'] } } }
    p.providerServiceCapabilities = { 'venice-video': { services: { 'ref-model': { outputs: ['video'], supportedParameters } as any } } }
    return p
  }
  const silent = peer('a', 95, ['duration', 'image_url', 'prompt'])
  const lipSync = peer('b', 50, ['audio_url', 'duration', 'image_url', 'prompt'])
  const selected: string[] = []
  const route = async (peers: PeerInfo[], body: Record<string, unknown>) => {
    const proxy = makeBuyerProxyWithPeers(peers, peers, permissiveRouter() as any)
    ;(proxy as any)._persistResourceRoutes = async () => {}
    ;(proxy as any)._node.sendRequest = async (selectedPeer: PeerInfo, request: { requestId: string }) => {
      selected.push(selectedPeer.peerId)
      return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ queue_id: `job-${selected.length}` })) }
    }
    return invokeProxy(proxy, makeProxyRequest({ path: '/api/v1/video/queue', body: { model: 'ref-model', prompt: 'she says hello', duration: '5s', ...body } }))
  }

  selected.length = 0
  assert.equal((await route([silent, lipSync], { audio_url: 'https://example.com/hello.mp3' })).statusCode, 200)
  assert.deepEqual(selected, [lipSync.peerId])

  selected.length = 0
  const refused = await route([silent], { audio_url: 'https://example.com/hello.mp3' })
  assert.equal(refused.statusCode, 422)
  assert.match(JSON.parse(refused.body).error.message, /required parameter\(s\): audio_url/)
  assert.deepEqual(selected, [])
})

/** A streaming seller for the tests below: its frames, then the end of the wire (no error, no more frames). */
/** A seller streaming `frames` in one chunk, then ending the wire with an empty one. */
function streamingSeller(frames: string[], headers?: Record<string, string>) {
  return streamingSellerStub([frames.join(''), ''], headers)
}
const ROLE_FRAME = 'data: {"choices":[{"delta":{"role":"assistant","content":""}}]}\n\n'
const TEXT_FRAME = 'data: {"choices":[{"delta":{"content":"half an answer"}}]}\n\n'
const FINISH_FRAME = 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'
/** An answer cut off after its first text; the same answer, ended with its finish reason and `[DONE]`. */
const UNFINISHED_FRAMES = [ROLE_FRAME, TEXT_FRAME]
const COMPLETE_FRAMES = [...UNFINISHED_FRAMES, FINISH_FRAME, 'data: [DONE]\n\n']
/** About 5 MiB of `frame`, repeated: longer than any stream the buyer once read whole. */
const LONG_TEXT_FRAMES = repeatSseFrameBeyondInspectionLimit(`data: ${JSON.stringify({ choices: [{ delta: { content: 'x'.repeat(1000) } }] })}\n\n`)
const ANTHROPIC_START_FRAME = `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { type: 'message', content: [] } })}\n\n`
const LONG_ANTHROPIC_TEXT_FRAMES = repeatSseFrameBeyondInspectionLimit(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x'.repeat(1000) } })}\n\n`)
const RESPONSES_CREATED_FRAME = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { status: 'in_progress', output: [] } })}\n\n`
const LONG_RESPONSES_TEXT_FRAMES = repeatSseFrameBeyondInspectionLimit(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'x'.repeat(1000) })}\n\n`)

test('a stream that ends without its end signal counts against its seller, not as an answer', async () => {
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
  ;(proxy as any)._node.sendRequestStream = streamingSeller(UNFINISHED_FRAMES)

  const res = await invokeProxy(proxy, makeProxyRequest({ headers: { accept: 'text/event-stream' }, body: { model: 'gpt-5', messages: [], stream: true } }))
  assert.equal(res.statusCode, 200, 'the client got what was sent: its headers went out with the first frame')
  assert.equal(sellerHealthOf(proxy, cheap, clock.now()).failures, 1)
  assert.equal(sellerHealthOf(proxy, cheap, clock.now()).successes, 0)

  // The same stream with its finish frame and end marker is an answer.
  ;(proxy as any)._node.sendRequestStream = streamingSeller(COMPLETE_FRAMES)
  await invokeProxy(proxy, makeProxyRequest({ headers: { accept: 'text/event-stream' }, body: { model: 'gpt-5', messages: [], stream: true } }))
  const served = [cheap, pricier].map((peer) => sellerHealthOf(proxy, peer, clock.now())?.successes ?? 0)
  assert.equal(served[0]! + served[1]!, 1)
})

/** A whole Chat Completions answer as one JSON body: what an upstream sends when it does not stream. */
const jsonAnswer = (content: string) => JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] })
const EMPTY_JSON_ANSWER = jsonAnswer('')
const TEXT_JSON_ANSWER = jsonAnswer('a whole answer')
/** One JSON object per `data:` line, with no blank line between them. */
const EMPTY_LINE_DELIMITED_STREAM = 'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\ndata: [DONE]\n\n'

test('an empty answer that is no SSE stream, sent over the streaming transport, counts against an automatically chosen seller', async (t) => {
  for (const [label, body, headers] of [
    ['JSON with no content type', EMPTY_JSON_ANSWER, {}],
    ['JSON', EMPTY_JSON_ANSWER, { 'content-type': 'application/json' }],
    ['a line-delimited stream', EMPTY_LINE_DELIMITED_STREAM, undefined],
  ] as const) {
    for (const pinned of [false, true]) {
      const clock = makeTestClock()
      const { cheap, pricier } = makeModelSellers()
      const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
      ;(proxy as any)._node.sendRequestStream = streamingSeller([body], headers)
      const results = spyOnDispatch(t, proxy)
      const res = await invokeProxy(proxy, makeProxyRequest({
        headers: { accept: 'text/event-stream', ...(pinned ? { 'x-antseed-pin-peer': cheap.peerId } : {}) },
        body: { model: 'gpt-5', messages: [], stream: true },
      }))
      assert.equal(res.statusCode, 200, label)
      // Empty by its shape: no answer of the seller's, so it does not become a chat's route.
      assert.deepEqual(results, [{ done: true, outcome: 'empty' }], `${label}, ${pinned ? 'pinned' : 'chosen'}`)
      // Only an automatically chosen seller has it counted against it: a pinned one has no other seller to compare with.
      const failures = [cheap, pricier].reduce((sum, peer) => sum + (sellerHealthOf(proxy, peer, clock.now())?.failures ?? 0), 0)
      assert.equal(failures, pinned ? 0 : 1, `${label}, ${pinned ? 'pinned' : 'chosen'}`)
    }
  }
})

const choiceFrame = (index: number, delta: object, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ index, delta, finish_reason: finish }] })}\n\n`

/** `routerSuccess`: what the router plugin is told, where the case checks it. */
const pinnedStreamCases: Array<{ name: string; frames: string[]; headers?: Record<string, string>; failures: number; successes: number; routerSuccess?: boolean }> = [
  {
    name: 'a pinned seller whose stream ends unfinished has it counted against it, and the router is told it failed',
    frames: UNFINISHED_FRAMES,
    failures: 1,
    successes: 0,
    routerSuccess: false,
  },
  {
    name: 'a stream with its finish reason and [DONE] is an answer, and the router is told so',
    frames: COMPLETE_FRAMES,
    failures: 0,
    successes: 1,
    routerSuccess: true,
  },
  {
    name: 'a pinned seller whose stream ends after its opening frame, before any text, has it counted against it',
    frames: [ROLE_FRAME],
    failures: 1,
    successes: 0,
    routerSuccess: false,
  },
  {
    name: 'a pinned seller whose stream ends after a text event split over several data lines has it counted against it',
    frames: [ROLE_FRAME, 'data: {"choices":[{"delta":{"content":\ndata: "half an answer"}}]}\n\n'],
    failures: 1,
    successes: 0,
    routerSuccess: false,
  },
  {
    name: 'a stream with two choices, one of them cut off, counts against its seller',
    frames: [choiceFrame(0, { content: 'one' }), choiceFrame(1, { content: 'two' }), choiceFrame(0, {}, 'stop')],
    failures: 1,
    successes: 0,
    routerSuccess: false,
  },
  {
    name: 'a stream with two choices, one cut off after the other stopped at the output cap, counts against its seller',
    frames: [choiceFrame(0, { content: 'one' }), choiceFrame(1, { content: 'two' }), choiceFrame(0, {}, 'length')],
    failures: 1,
    successes: 0,
    routerSuccess: false,
  },
  { name: 'a stream sent without a content type and cut off also counts against its seller', frames: UNFINISHED_FRAMES, headers: {}, failures: 1, successes: 0 },
  { name: 'a JSON answer with text sent over the streaming transport is its seller\'s answer', frames: [TEXT_JSON_ANSWER], headers: {}, failures: 0, successes: 1 },
  {
    name: 'a pinned seller whose chat stream ends unfinished after more than 4 MiB has it counted against it, and the router is told it failed',
    frames: [ROLE_FRAME, LONG_TEXT_FRAMES],
    failures: 1,
    successes: 0,
    routerSuccess: false,
  },
  {
    name: 'a pinned seller whose Anthropic stream ends unfinished after more than 4 MiB has it counted against it',
    frames: [ANTHROPIC_START_FRAME, LONG_ANTHROPIC_TEXT_FRAMES],
    failures: 1,
    successes: 0,
    routerSuccess: false,
  },
  {
    name: 'a pinned seller whose Responses stream ends unfinished after more than 4 MiB has it counted against it',
    frames: [RESPONSES_CREATED_FRAME, LONG_RESPONSES_TEXT_FRAMES],
    failures: 1,
    successes: 0,
    routerSuccess: false,
  },
  {
    name: 'a chat stream longer than 4 MiB with its finish reason and [DONE] is an answer',
    frames: [ROLE_FRAME, LONG_TEXT_FRAMES, FINISH_FRAME, 'data: [DONE]\n\n'],
    failures: 0,
    successes: 1,
    routerSuccess: true,
  },
  {
    name: 'a pinned seller whose stream carries an error event has it counted against it, and the router is told it failed',
    frames: [ROLE_FRAME, TEXT_FRAME, 'event: error\ndata: upstream failed\n\n'],
    failures: 1,
    successes: 0,
    routerSuccess: false,
  },
  {
    name: 'a stream that stops at the output cap, with its finish reason, is an answer',
    frames: [ROLE_FRAME, TEXT_FRAME, 'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n'],
    failures: 0,
    successes: 1,
  },
]

/** A pinned streamed request to the cheaper of two sellers, answered with `frames`; also what the router heard. */
async function pinnedStream(frames: string[], headers?: Record<string, string>) {
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const routerResults: boolean[] = []
  const router = { allowsPeerForPolicy: () => true, onResult: (_peer: PeerInfo, result: { success: boolean }) => { routerResults.push(result.success) } }
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], router, clock.now, priceAndTrustPreferences)
  ;(proxy as any)._node.sendRequestStream = streamingSeller(frames, headers)
  await invokeProxy(proxy, makeProxyRequest({ headers: { accept: 'text/event-stream', 'x-antseed-pin-peer': cheap.peerId }, body: { model: 'gpt-5', messages: [], stream: true } }))
  return { health: sellerHealthOf(proxy, cheap, clock.now()), routerResults }
}

for (const { name, frames, headers, failures, successes, routerSuccess } of pinnedStreamCases) {
  test(name, async () => {
    const { health, routerResults } = await pinnedStream(frames, headers)
    assert.equal(health.failures, failures)
    assert.equal(health.successes, successes)
    if (routerSuccess !== undefined) assert.deepEqual(routerResults, [routerSuccess])
  })
}

/** Seeds `peer` in `proxy`'s peer-health map as actively cooling down after three failures. */
function seedCoolingPeer(proxy: BuyerProxy, peer: PeerInfo, now: number): void {
  ;(proxy as any)._peerHealth.set(peer.peerId, {
    failureStreak: 3,
    windowStartedAt: now,
    episodeStartedAt: now,
    cooldownUntil: now + 60_000,
    lastFailureAt: now,
    lastSuccessAt: 0,
    lastReason: 'request-failed',
  })
}

test('a line-delimited stream with an error and no blank line before it fails, and keeps a cooling seller cooling', async (t) => {
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const routerResults: boolean[] = []
  const router = { allowsPeerForPolicy: () => true, onResult: (_peer: PeerInfo, result: { success: boolean }) => { routerResults.push(result.success) } }
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], router, clock.now, priceAndTrustPreferences)
  seedCoolingPeer(proxy, cheap, clock.now())
  const results = spyOnDispatch(t, proxy)
  ;(proxy as any)._node.sendRequestStream = streamingSeller([
    ROLE_FRAME,
    'data: {"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\ndata: {"error":{"message":"upstream failed"}}\n\n',
  ])
  const res = await invokeProxy(proxy, makeProxyRequest({ headers: { accept: 'text/event-stream', 'x-antseed-pin-peer': cheap.peerId }, body: { model: 'gpt-5', messages: [], stream: true } }))
  assert.equal(res.statusCode, 200)
  assert.deepEqual(results, [{ done: true, outcome: 'seller-interrupted', reason: 'stream-error' }])
  assert.deepEqual(routerResults, [false])
  const entry = healthOf(proxy, cheap)
  assert.equal(isCoolingDown(entry, clock.now()), true, 'still cooling')
  assert.equal(entry.failureStreak, 3, 'the streak stays')
})

test('a cooling seller whose stream is cut off or carries an error was reached, but stays cooling until it answers whole', async () => {
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
  ;(proxy as any)._cachedPeers = [cheap, pricier]
  seedCoolingPeer(proxy, cheap, clock.now())
  const send = (frames: string[]) => {
    clock.advance(1_000)
    ;(proxy as any)._node.sendRequestStream = streamingSeller(frames)
    return invokeProxy(proxy, makeProxyRequest({ headers: { accept: 'text/event-stream', 'x-antseed-pin-peer': cheap.peerId }, body: { model: 'gpt-5', messages: [], stream: true } }))
  }
  const errorFrames = [ROLE_FRAME, TEXT_FRAME, 'event: error\ndata: upstream failed\n\n']
  for (const [label, frames] of [['cut off', UNFINISHED_FRAMES], ['an error event', errorFrames]] as const) {
    assert.equal((await send([...frames])).statusCode, 200)
    const entry = healthOf(proxy, cheap)
    assert.equal(isCoolingDown(entry, clock.now()), true, `${label}: still cooling`)
    assert.equal(entry.failureStreak, 3, `${label}: the streak stays`)
    assert.equal(entry.lastSuccessAt, clock.now(), `${label}: its answer is stamped`)
    assert.equal((proxy as any)._cachedPeers[0].lastReachedAt, clock.now(), `${label}: it was reached`)
    assert.equal((proxy as any)._attribution._lastSuccessByPeer.get(cheap.peerId), clock.now(), `${label}: proof the buyer's own side works`)
  }
  assert.equal((await send(COMPLETE_FRAMES)).statusCode, 200)
  assert.equal(isCoolingDown(healthOf(proxy, cheap), clock.now()), false, 'a whole answer releases the cooldown')
  assert.equal(healthOf(proxy, cheap).failureStreak, 0)
})

test('a seller a routing service named, whose stream ends unfinished, does not become the chat\'s route', async () => {
  const { proxy, peers, store } = makeConversationRoutingFixture()
  const priorRoute = `${peers[1]!.peerId}@model-b`
  const turn = (frames: string[]) => {
    store.setPinnedModel('vpr:chat-a', priorRoute, 'auto')
    ;(proxy as any)._node.sendRequestStream = streamingSeller(frames)
    return invokeProxy(proxy, makeProxyRequest({
      headers: { accept: 'text/event-stream', 'x-vpr-session-id': 'chat-a' },
      body: { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }], stream: true },
    }))
  }
  assert.equal((await turn(UNFINISHED_FRAMES)).statusCode, 200)
  assert.equal(store.get('vpr:chat-a')?.pinnedModel, priorRoute, 'the chat keeps its route')
  assert.equal((await turn(COMPLETE_FRAMES)).statusCode, 200)
  assert.equal(store.get('vpr:chat-a')?.pinnedModel, `${peers[0]!.peerId}@model-a`, 'a whole answer from it does make it the route')
})

test('a translated Responses stream longer than 4 MiB whose last event is named only by its event line is a whole answer', async (t) => {
  const peer = makePeer('a', ['openai-responses'])
  peer.providerServiceApiProtocols = { 'openai-responses': { services: { 'example-model': ['openai-responses'] } } }
  const routerResults: boolean[] = []
  const router = { allowsPeerForPolicy: () => true, onResult: (_peer: PeerInfo, result: { success: boolean }) => { routerResults.push(result.success) } }
  const proxy = makeBuyerProxyWithPeers([peer], [peer], router)
  const frame = (type: string, event: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...event })}\n\n`
  const body = frame('response.created', { response: { id: 'resp_1', status: 'in_progress', output: [] } })
    + repeatSseFrameBeyondInspectionLimit(frame('response.output_text.delta', { delta: 'x'.repeat(1000) }))
    // The data leaves out its type: only the event line names it.
    + 'event: response.completed\ndata: {"response":{"id":"resp_1","status":"completed","output":[]}}\n\n'
  ;(proxy as any)._node.sendRequestStream = streamingSellerStub([body, ''])
  const results = spyOnDispatch(t, proxy)
  const res = await invokeProxy(proxy, makeProxyRequest({
    headers: { accept: 'text/event-stream', 'x-antseed-pin-peer': peer.peerId },
    body: { model: 'example-model', messages: [{ role: 'user', content: 'hello' }], stream: true },
  }))
  assert.equal(res.statusCode, 200)
  assert.deepEqual(results, [{ done: true, outcome: 'completed' }])
  assert.deepEqual(routerResults, [true])
  assert.match(res.body.slice(-200), /data: \[DONE\]/)
})

/** A Messages stream request through the buyer proxy to a Chat Completions seller streaming `body`; with what each dispatch returned, and every stream summary read. */
async function adaptedLongStream(t: TestContext, body: string) {
  const peer = makePeer('a', ['openai'])
  peer.providerServiceApiProtocols = { openai: { services: { 'example-model': ['openai-chat-completions'] } } }
  const proxy = makeBuyerProxyWithPeers([peer], [peer])
  ;(proxy as any)._node.sendRequestStream = streamingSellerStub([body, ''])
  const results = spyOnDispatch(t, proxy)
  const finish = t.mock.method(SseStreamTracker.prototype, 'finish')
  try {
    const res = await invokeProxy(proxy, makeProxyRequest({
      path: '/v1/messages',
      headers: { accept: 'text/event-stream', 'x-antseed-pin-peer': peer.peerId },
      body: { model: 'example-model', max_tokens: 4096, messages: [{ role: 'user', content: 'hello' }] },
    }))
    return { res, results, summaries: finish.mock.calls.map((call) => call.result as SseStreamSummary) }
  } finally {
    finish.mock.restore()
  }
}

test('an adapted stream longer than 4 MiB is read whole on both sides', async (t) => {
  const text = repeatSseFrameBeyondInspectionLimit(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'x'.repeat(1000) }, finish_reason: null }] })}\n\n`)
  const whole = await adaptedLongStream(t, ROLE_FRAME + text + FINISH_FRAME + 'data: [DONE]\n\n')
  assert.equal(whole.res.statusCode, 200)
  assert.ok(whole.res.body.length > 4 * 1024 * 1024, 'the client got all of it, rewritten')
  assert.match(whole.res.body.slice(-200), /event: message_stop/)
  assert.deepEqual(whole.results, [{ done: true, outcome: 'completed' }])
  // The seller's stream, then what the client got: each read to its end.
  assert.equal(whole.summaries.length, 2)
  assert.deepEqual(whole.summaries.map((summary) => [summary.streamState, summary.finishReason]), [['answered', 'stop'], ['answered', 'stop']])

  const cut = await adaptedLongStream(t, ROLE_FRAME + text)
  assert.deepEqual(cut.results, [{ done: true, outcome: 'seller-interrupted', reason: 'missing-end-signal' }])
  assert.equal(cut.summaries[0]!.streamState, 'unfinished')
})

/**
 * A chat request whose spend the buyer signs while it still runs, once
 * `whileInFlight` has run: that spend must reach the request's chat.
 */
async function assertInFlightSpendRetained(whileInFlight: (proxy: any) => void) {
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), undefined, priceAndTrustPreferences) as any
  const session = randomUUID()
  proxy._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    whileInFlight(proxy)
    proxy._attributeSpend({ sellerPeerId: peer.peerId, requestId: request.requestId, amountUsdc: '1000',
      inputTokens: '10', cachedInputTokens: '0', outputTokens: '5', outputImages: '0' })
    return jsonResponse(request.requestId, 200, answer())
  }
  const response = await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-vpr-session-id': session },
    body: { model: 'gpt-5', messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(proxy._conversations.get(`vpr:${session}`)?.spentUsdc, '1000', 'the in-flight request\'s spend reaches its chat')
}

test('a request still in flight keeps its chat spend past 512 newer requests', async () => {
  await assertInFlightSpendRetained((proxy) => {
    // A busy buyer starts 512 other requests in ten other chats (fewer than
    // the chats the buyer keeps, so this one stays).
    for (let i = 0; i < 512; i += 1) {
      const other = proxy._conversations.touch({ tool: 'vpr', sessionKey: `other-${i % 10}`, lastModel: null })
      proxy._trackRequestConversation(randomUUID(), other.id, [])
    }
  })
})

test('a request still running keeps its chat spend past the retention', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  await assertInFlightSpendRetained((proxy) => {
    // A stream longer than the retention, with another request started near its end.
    t.mock.timers.tick(90 * 60_000)
    proxy._trackRequestConversation(randomUUID(), 'vpr:other', [])
  })
})

test('a finished request is forgotten an hour after it ended', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), undefined, priceAndTrustPreferences) as any
  let finished = ''
  proxy._node.sendRequest = async (_peer: PeerInfo, request: SerializedHttpRequest) => {
    finished = request.requestId
    t.mock.timers.tick(20 * 60_000)
    return jsonResponse(request.requestId, 200, answer())
  }
  const response = await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-vpr-session-id': randomUUID() },
    body: { model: 'gpt-5', messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(response.statusCode, 200, response.body)
  // Counted from the end of the request, not from its start 20 minutes before.
  t.mock.timers.tick(59 * 60_000)
  proxy._trackRequestConversation(randomUUID(), 'vpr:other', [])
  assert.ok(proxy._requestConversations.has(finished), 'kept within the hour after it ended')
  t.mock.timers.tick(2 * 60_000)
  proxy._trackRequestConversation(randomUUID(), 'vpr:other', [])
  assert.ok(!proxy._requestConversations.has(finished), 'forgotten after the hour')
})

test('a request ID can be used again once its entry has expired', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const proxy = makeBuyerProxyWithPeers([]) as any
  const requestId = randomUUID()
  proxy._trackRequestConversation(requestId, 'chat', [])
  assert.throws(() => proxy._trackRequestConversation(requestId, 'chat', []), /already tracked/, 'refused while its request runs')
  proxy._endRequestConversations([requestId])
  t.mock.timers.tick(61 * 60_000)
  proxy._trackRequestConversation(requestId, 'chat', [])
  assert.ok(proxy._requestConversations.has(requestId) && !proxy._endedRequestConversations.has(requestId), 'tracked again as a new request')
})

test('a router request\'s purchase and attempts end with it and still count as one turn', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const { proxy, spend } = makeRoutingSpendFixture({ inferenceStatuses: [503, 200] })
  const session = randomUUID()
  const response = await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-vpr-session-id': session },
    body: { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }] } }))
  assert.equal(response.statusCode, 200, response.body)
  const entries = [...(proxy as any)._requestConversations.entries()] as Array<[string, { purpose?: string }]>
  assert.equal(entries.length, 4, 'the chat request, the ranking purchase and two attempts')
  const ended = (proxy as any)._endedRequestConversations as Map<string, number>
  assert.ok(entries.every(([requestId]) => ended.get(requestId) === 1_000_000), 'each ends when the client request does')
  // Late spend on every inference entry, the refused attempt's too, adds no turn.
  for (const [requestId, entry] of entries) if (!entry.purpose) spend(requestId, '1', '0')
  assert.equal((proxy as any)._conversations.get(`vpr:${session}`).requestCount, 1)
})

test('an expired entry goes even behind one still running', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const proxy = makeBuyerProxyWithPeers([]) as any
  proxy._trackRequestConversation('long', 'chat', [])
  proxy._trackRequestConversation('short', 'chat', [])
  proxy._endRequestConversations(['short'])
  t.mock.timers.tick(61 * 60_000)
  proxy._trackRequestConversation('next', 'chat', [])
  assert.ok(proxy._requestConversations.has('long'), 'the running request stays')
  assert.ok(!proxy._requestConversations.has('short'), 'the one that ended behind it goes')
})

test('past the ceiling the oldest-ended entries go early, never a running one', (t) => {
  const MAX_REQUEST_CONVERSATIONS = 100_000 // the buyer's ceiling
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const proxy = makeBuyerProxyWithPeers([]) as any
  proxy._trackRequestConversation('running', 'chat', [])
  for (let i = 0; i < MAX_REQUEST_CONVERSATIONS - 1; i += 1) {
    proxy._trackRequestConversation(`ended-${i}`, 'chat', [])
    proxy._endRequestConversations([`ended-${i}`])
  }
  assert.equal(proxy._requestConversations.size, MAX_REQUEST_CONVERSATIONS)
  proxy._trackRequestConversation('new', 'chat', [])
  assert.equal(proxy._requestConversations.size, MAX_REQUEST_CONVERSATIONS, 'one ended entry made room')
  assert.ok(!proxy._requestConversations.has('ended-0'), 'the oldest-ended went')
  assert.ok(proxy._requestConversations.has('ended-1'))
  assert.ok(proxy._requestConversations.has('running'), 'the running one stays, though older')
  assert.ok(proxy._requestConversations.has('new'))
})

test('a map over the ceiling drops as many ended entries as it must', (t) => {
  const MAX_REQUEST_CONVERSATIONS = 100_000 // the buyer's ceiling
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const proxy = makeBuyerProxyWithPeers([]) as any
  // Over the ceiling: more requests ran at once than it allows, then ended.
  const ids = Array.from({ length: MAX_REQUEST_CONVERSATIONS + 2 }, (_, i) => `ended-${i}`)
  for (const id of ids) proxy._trackRequestConversation(id, 'chat', [])
  assert.equal(proxy._requestConversations.size, MAX_REQUEST_CONVERSATIONS + 2, 'running entries are never dropped')
  proxy._endRequestConversations(ids)
  proxy._trackRequestConversation('new', 'chat', [])
  assert.equal(proxy._requestConversations.size, MAX_REQUEST_CONVERSATIONS)
  assert.deepEqual(['ended-0', 'ended-1', 'ended-2', 'ended-3'].map((id) => proxy._requestConversations.has(id)), [false, false, false, true])
  assert.ok(proxy._requestConversations.has('new'))
})

test('a duplicate request ID at the ceiling drops no other chat\'s entry', (t) => {
  const MAX_REQUEST_CONVERSATIONS = 100_000 // the buyer's ceiling
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const proxy = makeBuyerProxyWithPeers([]) as any
  proxy._trackRequestConversation('running', 'chat', [])
  for (let i = 0; i < MAX_REQUEST_CONVERSATIONS - 1; i += 1) {
    proxy._trackRequestConversation(`ended-${i}`, 'chat', [])
    proxy._endRequestConversations([`ended-${i}`])
  }
  assert.throws(() => proxy._trackRequestConversation('running', 'chat', []), /already tracked/)
  assert.equal(proxy._requestConversations.size, MAX_REQUEST_CONVERSATIONS, 'the refused ID adds nothing and drops nothing')
  assert.ok(proxy._requestConversations.has('ended-0'), 'the oldest-ended entry, still within its hour, stays')
})

// Prompt cache breakpoints an Anthropic Messages client declares, toward a Chat Completions seller.

const EPHEMERAL = { type: 'ephemeral' }

/** A seller that speaks only Chat Completions for `example-model`, and says nothing about cache markers. */
function chatOnlySeller(seed: string): PeerInfo {
  const peer = makePeer(seed, ['openai'])
  peer.providerServiceApiProtocols = {
    openai: { services: { 'example-model': ['openai-chat-completions'] } },
  }
  return peer
}

/** An Anthropic Messages body that declares breakpoints on its system prompt and its last user turn. */
function cachedMessagesBody(): Record<string, unknown> {
  return {
    model: 'example-model',
    max_tokens: 256,
    system: [{ type: 'text', text: 'You are a careful assistant.', cache_control: EPHEMERAL }],
    messages: [
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'noted' },
      { role: 'user', content: [{ type: 'text', text: 'the long shared context', cache_control: EPHEMERAL }] },
    ],
  }
}

function messagesRequest(body: Record<string, unknown>) {
  return makeProxyRequest({ path: '/v1/messages', body })
}

function chatAnswer(requestId: string) {
  return jsonResponse(requestId, 200, {
    id: 'chatcmpl-1',
    object: 'chat.completion',
    model: 'example-model',
    choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 12, completion_tokens: 3 },
  })
}

const TOOL_IMAGE_BODY = JSON.stringify({
  model: 'example-model',
  max_tokens: 256,
  messages: [
    { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'snap', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: [
      { type: 'text', text: 'Captured.' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } },
    ] }] },
  ],
})

test('a translated tool-result image follows the routed service, not one whose id differs only by case', async () => {
  for (const [routed, other] of [[['text', 'image'], ['text']], [undefined, ['text', 'image']]] as const) {
    const peer = makePeer('c', ['openai'])
    peer.providerServiceApiProtocols = {
      openai: { services: { 'Example-Model': ['openai-images'], 'example-model': ['openai-responses'] } },
    }
    peer.providerServiceCapabilities = { openai: { services: {
      'Example-Model': { inputs: [...other] },
      ...(routed ? { 'example-model': { inputs: [...routed] } } : {}),
    } } }
    const sent = await bytesSentToPeer(peer, TOOL_IMAGE_BODY, '/v1/messages')
    assert.equal(sent.includes('aW1hZ2U='), routed !== undefined, `routed ${JSON.stringify(routed)}: ${sent}`)
  }
})

test('a translated tool-result image follows the routed service under provider names that differ only by case', async () => {
  const peer = makePeer('c', ['OpenAI', 'openai'])
  peer.providerServiceApiProtocols = {
    OpenAI: { services: { 'other-model': ['openai-responses'] } },
    openai: { services: { 'example-model': ['openai-responses'] } },
  }
  peer.providerServiceCapabilities = {
    OpenAI: { services: { 'other-model': { inputs: ['text'] } } },
    openai: { services: { 'example-model': { inputs: ['text', 'image'] } } },
  }
  assert.ok((await bytesSentToPeer(peer, TOOL_IMAGE_BODY, '/v1/messages')).includes('aW1hZ2U='))
})

test('a translated tool-result image reaches only a seller that announces image input', async () => {
  // The last one is what a malformed peer cache can hold.
  for (const [inputs, imageSent] of [[['text', 'image'], true], [['text'], false], [undefined, false], [{ image: true }, false]] as const) {
    const peer = makePeer('c', ['openai'])
    peer.providerServiceApiProtocols = { openai: { services: { 'example-model': ['openai-responses'] } } }
    if (inputs) peer.providerServiceCapabilities = { openai: { services: { 'example-model': { inputs: inputs as unknown as 'image'[] } } } }
    const sent = await bytesSentToPeer(peer, TOOL_IMAGE_BODY, '/v1/messages')
    assert.ok(sent.includes('Captured.'), sent)
    assert.equal(sent.includes('aW1hZ2U='), imageSent, `inputs ${JSON.stringify(inputs)}: ${sent}`)
  }
})

test('chat cache_control: an Anthropic request keeps its breakpoints toward a Chat Completions seller with no metadata or config for them', async () => {
  const peer = chatOnlySeller('c')
  const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
  const sent: SerializedHttpRequest[] = []
  ;(proxy as any)._node.sendRequest = async (_peer: PeerInfo, request: SerializedHttpRequest) => {
    sent.push(request)
    return chatAnswer(request.requestId)
  }
  ;(proxy as any)._node.sendRequestStream = async () => { throw new Error('not streamed') }

  const res = await invokeProxy(proxy, messagesRequest(cachedMessagesBody()))

  assert.equal(res.statusCode, 200, res.body)
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.path, '/v1/chat/completions')
  const messages = parseJsonBody(sent[0]!.body).messages as Array<Record<string, unknown>>
  assert.deepEqual(messages[0], { role: 'system', content: [{ type: 'text', text: 'You are a careful assistant.', cache_control: EPHEMERAL }] })
  assert.deepEqual(messages.at(-1), { role: 'user', content: [{ type: 'text', text: 'the long shared context', cache_control: EPHEMERAL }] })
  assert.equal(JSON.parse(res.body).type, 'message')
})

test('chat cache_control: a streamed Anthropic request keeps the same breakpoints toward a Chat Completions seller', async () => {
  const peer = chatOnlySeller('c')
  const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
  const sent: SerializedHttpRequest[] = []
  ;(proxy as any)._node.sendRequest = async () => { throw new Error('not buffered') }
  const frame = (delta: Record<string, unknown>, finish: string | null = null) => `data: ${JSON.stringify({
    id: 'chatcmpl-1', object: 'chat.completion.chunk', model: 'example-model', choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`
  const stream = streamingSellerStub([frame({ role: 'assistant', content: 'hello' }), frame({}, 'stop'), 'data: [DONE]\n\n'])
  const captureStream: typeof stream = (...args) => {
    sent.push(args[1])
    return stream(...args)
  }
  ;(proxy as any)._node.sendRequestStream = captureStream

  const res = await invokeProxy(proxy, messagesRequest({ ...cachedMessagesBody(), stream: true }))

  assert.equal(res.statusCode, 200, res.body)
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.path, '/v1/chat/completions')
  const body = parseJsonBody(sent[0]!.body)
  assert.equal(body.stream, true)
  const messages = body.messages as Array<Record<string, unknown>>
  assert.deepEqual(messages[0], { role: 'system', content: [{ type: 'text', text: 'You are a careful assistant.', cache_control: EPHEMERAL }] })
  assert.deepEqual(messages.at(-1), { role: 'user', content: [{ type: 'text', text: 'the long shared context', cache_control: EPHEMERAL }] })
  assert.match(res.body, /message_start/)
})

test('chat cache_control: a Responses request translated for a Chat Completions seller gets no cache_control', async () => {
  const raw = JSON.stringify({
    model: 'example-model',
    instructions: 'You are a careful assistant.',
    input: [{ role: 'user', content: [{ type: 'input_text', text: 'the long shared context', cache_control: EPHEMERAL }] }],
  })
  const sent = await bytesSentToPeer(chatOnlySeller('c'), raw, '/v1/responses')
  const body = JSON.parse(sent) as Record<string, unknown>
  assert.ok(Array.isArray(body.messages), 'the request was translated to Chat Completions')
  assert.ok(!sent.includes('cache_control'), sent)
})

test('chat cache_control: an Anthropic request to an Anthropic seller passes as sent, markers and all', async () => {
  const peer = makePeer('a', ['anthropic'])
  peer.providerServiceApiProtocols = { anthropic: { services: { 'example-model': ['anthropic-messages'] } } }
  // The spacing is not what a re-serialized body would have, so equal bytes mean no translation ran.
  const raw = JSON.stringify(cachedMessagesBody(), null, 1)
  assert.equal(await bytesSentToPeer(peer, raw, '/v1/messages'), raw)
})

function streamLimitFault(requestId: string): never {
  throw buyerFault(`Stream ${requestId} exceeded max buffered size (128 bytes)`, 'buyer-stream-limit')
}

test('mid-stream buyer-stream-limit aborts native HTTP streams instead of ending with a clean 200 EOF', async () => {
  const peer = chatOnlySeller('b')
  const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
  let releaseOverflow!: () => void
  const overflowGate = new Promise<void>((resolve) => { releaseOverflow = resolve })
  ;(proxy as any)._node.sendRequestStream = streamingSellerStub(
    ['data: {"id":"chatcmpl-1","choices":[{"delta":{"content":"partial"}}]}\n\n'],
    { 'content-type': 'text/event-stream' },
    {
      failAfterChunks: async (requestId) => {
        await overflowGate
        return streamLimitFault(requestId)
      },
    },
  )

  const serverErrors: Error[] = []
  const server = createServer((req, res) => {
    res.on('error', (err) => { serverErrors.push(err) })
    void (proxy as any)._handleRequest(req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port

  try {
    // Wait until the client actually receives the partial SSE chunk before overflowing.
    const outcome = await postStreamingChat(port, { onData: () => releaseOverflow() })

    assert.equal(outcome.timedOut, false, 'streaming HTTP request must not time out before receiving the partial chunk')
    assert.equal(outcome.statusCode, 200)
    assert.match(outcome.body, /partial/)
    assert.equal(outcome.endedCleanly, false, 'HTTP client must not receive a clean chunked EOF after buyer-stream-limit')
    assert.equal(outcome.complete, false, 'HTTP response must be marked incomplete on abrupt stream termination')
    assert.equal(outcome.failed, true, 'HTTP client must observe an aborted/error transfer')
    assert.deepEqual(serverErrors, [], 'destroying the server response without an error argument must not emit server-side errors')
  } finally {
    releaseOverflow()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('mid-stream buyer-stream-limit reports the local buffer limit on translated streams and aborts if already ended', async () => {
  const peer = chatOnlySeller('d')
  const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter())
  ;(proxy as any)._node.sendRequestStream = streamingSellerStub(
    ['data: {"id":"chatcmpl-1","object":"chat.completion.chunk","model":"example-model","choices":[{"index":0,"delta":{"role":"assistant","content":"partial"},"finish_reason":null}]}\n\n'],
    { 'content-type': 'text/event-stream' },
    { failAfterChunks: streamLimitFault },
  )

  const res = await invokeProxy(proxy, messagesRequest({ ...cachedMessagesBody(), stream: true }))
  assert.equal(res.statusCode, 200)
  assert.equal(res.destroyed, false)
  assert.equal(res.writableEnded, true)
  assert.match(res.body, /partial/)
  assert.match(res.body, /event: error/)
  assert.match(res.body, /local stream buffer limit/)
  assert.doesNotMatch(res.body, /upstream ended the stream/i)
  assert.doesNotMatch(res.body, /event: message_stop/)

  // If the adapter already ended cleanly (e.g. Anthropic message_stop) before trailing bytes hit buyer-stream-limit, abort instead of res.end().
  const anthropicPeer = makePeer('e', ['anthropic'])
  anthropicPeer.providerServiceApiProtocols = {
    anthropic: { services: { 'example-model': ['anthropic-messages'] } },
  }
  const anthropicProxy = makeBuyerProxyWithPeers([anthropicPeer], [anthropicPeer], permissiveRouter())
  ;(anthropicProxy as any)._node.sendRequestStream = streamingSellerStub(
    [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_2","model":"example-model","usage":{"input_tokens":5,"output_tokens":0}}}\n\n'
      + 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"done"}}\n\n'
      + 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n'
      + 'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ],
    { 'content-type': 'text/event-stream' },
    { failAfterChunks: streamLimitFault },
  )
  const trailingOverflow = await invokeProxy(anthropicProxy, makeProxyRequest({
    path: '/v1/chat/completions',
    headers: { accept: 'text/event-stream' },
    body: { model: 'example-model', stream: true, messages: [{ role: 'user', content: 'hi' }] },
  }))
  assert.equal(trailingOverflow.statusCode, 200)
  assert.equal(trailingOverflow.destroyed, true)
  assert.equal(trailingOverflow.writableEnded, false)
})

test('sealed Responses stream holds event-name-only response.completed so later buyer-stream-limit delivers translated error', async () => {
  const responsesPeer = makePeer('f', ['openai'])
  responsesPeer.providerServiceApiProtocols = {
    openai: { services: { 'example-model': ['openai-responses'] } },
  }
  const proxy = makeBuyerProxyWithPeers([responsesPeer], [responsesPeer], permissiveRouter())
  ;(proxy as any)._node.sendRequestStream = async (_peer: PeerInfo, sent: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
    const start = { requestId: sent.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array() }
    callbacks.onResponseStart?.(start, { streaming: true })
    const hold = new WorkerStreamEndHold()
    const frames = [
      'event: response.output_text.delta\ndata: {"delta":"partial"}\n\n',
      'event: response.completed\ndata: {"response":{"id":"resp_1","status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"partial"}]}]}}\n\n',
    ]
    for (const frame of frames) {
      const forward = hold.push(Buffer.from(frame))
      if (forward.length > 0) {
        await callbacks.onResponseChunk?.({ requestId: sent.requestId, data: forward, done: false })
      }
    }
    return streamLimitFault(sent.requestId)
  }

  const res = await invokeProxy(proxy, messagesRequest({ ...cachedMessagesBody(), stream: true }))
  assert.equal(res.statusCode, 200)
  assert.equal(res.destroyed, false)
  assert.equal(res.writableEnded, true)
  assert.match(res.body, /partial/)
  assert.match(res.body, /event: error/)
  assert.match(res.body, /local stream buffer limit/)
  assert.doesNotMatch(res.body, /event: message_stop/)
})

test('mid-stream buyer-stream-limit on a translated HTTP stream records BuyerTelemetry as failed/local_error', async () => {
  const makeProxy = (telemetry: BuyerTelemetry) => {
    const peer = chatOnlySeller('g')
    const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter(), undefined, undefined, undefined, { telemetry })
    ;(proxy as any)._node.sendRequestStream = streamingSellerStub(
      ['data: {"id":"chatcmpl-1","object":"chat.completion.chunk","model":"example-model","choices":[{"index":0,"delta":{"role":"assistant","content":"partial"},"finish_reason":null}]}\n\n'],
      { 'content-type': 'text/event-stream' },
      { failAfterChunks: streamLimitFault },
    )
    return proxy
  }

  // 1) Real http.createServer + ServerResponse end-to-end check.
  const httpRun = makeTelemetry()
  const httpProxy = makeProxy(httpRun.telemetry)
  const server = createServer((req, res) => {
    void (httpProxy as any)._handleRequest(req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port

  try {
    const response = await collectStreamingHttpOutcome(
      (onResponse) => httpRequest(
        {
          hostname: '127.0.0.1',
          port,
          path: '/v1/messages',
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
        },
        onResponse,
      ),
      { body: JSON.stringify({ ...cachedMessagesBody(), stream: true }) },
    )

    assert.equal(response.statusCode, 200)
    assert.equal(response.endedCleanly, true)
    assert.equal(response.headers['trailer'], STREAM_ERROR_TRAILER_HEADER)
    assert.equal(response.trailers[STREAM_ERROR_CODE_TRAILER], 'buyer_stream_limit')
    assert.equal(response.trailers[STREAM_ERROR_MESSAGE_TRAILER], 'Response exceeded local stream buffer limit')
    assert.match(response.body, /partial/)
    assert.match(response.body, /event: error/)
    assert.match(response.body, /local stream buffer limit/)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await httpRun.telemetry.close()
  }

  const httpFinished = httpRun.events.filter((event) => event.event === 'buyer_request_finished').map((event) => event.properties)
  assert.equal(httpFinished.length, 1)
  assert.equal(httpFinished[0]!['outcome'], 'failed')
  assert.equal(httpFinished[0]!['failure_reason'], 'local_error')

  // 2) Close firing immediately on res.end() before the outer await resumes must still see trace.interrupted = 'buyer'.
  const earlyCloseRun = makeTelemetry()
  const earlyCloseProxy = makeProxy(earlyCloseRun.telemetry)
  const emitter = new EventEmitter()
  const baseRes = makeProxyResponse()
  const origEnd = baseRes.end.bind(baseRes)
  const res = Object.assign(baseRes, {
    once: emitter.once.bind(emitter),
    on: emitter.on.bind(emitter),
    end(chunk?: string | Buffer | Uint8Array) {
      origEnd(chunk)
      queueMicrotask(() => emitter.emit('close'))
      return res
    },
  })
  await (earlyCloseProxy as any)._handleRequest(messagesRequest({ ...cachedMessagesBody(), stream: true }), res)
  await earlyCloseRun.telemetry.close()

  const earlyFinished = earlyCloseRun.events.filter((event) => event.event === 'buyer_request_finished').map((event) => event.properties)
  assert.equal(earlyFinished.length, 1)
  assert.equal(earlyFinished[0]!['outcome'], 'failed')
  assert.equal(earlyFinished[0]!['failure_reason'], 'local_error')
})

test('buyer-stream-limit before first payload byte on a native stream returns a structured HTTP error instead of resetting the socket', async () => {
  const events: PostHogEvent[] = []
  const telemetry = new BuyerTelemetry({
    configPath: null,
    getDistinctId: () => '0x1111111111111111111111111111111111111111',
    env: { POSTHOG_HOST: 'https://posthog.example.com', POSTHOG_PROJECT_API_KEY: 'phc_test' },
    sender: async (batch) => { events.push(...batch) },
    forceEnabled: true,
  })
  const peer = chatOnlySeller('9')
  const proxy = makeBuyerProxyWithPeers([peer], [peer], permissiveRouter(), undefined, undefined, undefined, { telemetry })
  // Stream opens with an empty start frame and an empty plaintext chunk (e.g., sealed wire events),
  // then trips buyer-stream-limit before any non-empty payload bytes reach the HTTP client.
  ;(proxy as any)._node.sendRequestStream = streamingSellerStub(
    [''],
    { 'content-type': 'text/event-stream' },
    { failAfterChunks: streamLimitFault },
  )

  const serverErrors: Error[] = []
  const server = createServer((req, res) => {
    res.on('error', (err) => { serverErrors.push(err) })
    void (proxy as any)._handleRequest(req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port

  try {
    const limitOutcome = await postStreamingChat(port)
    assert.equal(limitOutcome.failed, false, 'client must receive a structured HTTP error response, not a socket reset')
    assert.equal(limitOutcome.endedCleanly, true)
    assert.equal(limitOutcome.complete, true)
    assert.equal(limitOutcome.statusCode, 503)
    assert.match(String(limitOutcome.headers['content-type'] ?? ''), /application\/json/)
    assert.equal(limitOutcome.headers['x-antseed-fault-attribution'], 'buyer')
    const parsed = JSON.parse(limitOutcome.body) as { error?: { code?: string; param?: string; message?: string } }
    assert.equal(parsed.error?.code, 'antseed_buyer_fault')
    assert.equal(parsed.error?.param, 'buyer-stream-limit')
    assert.match(parsed.error?.message ?? '', /exceeded max buffered size/i)

    // Clean empty native stream still flushes HTTP 200 SSE headers and completes cleanly.
    ;(proxy as any)._node.sendRequestStream = streamingSellerStub([], { 'content-type': 'text/event-stream' })
    const emptyOutcome = await postStreamingChat(port)
    assert.equal(emptyOutcome.failed, false)
    assert.equal(emptyOutcome.endedCleanly, true)
    assert.equal(emptyOutcome.complete, true)
    assert.equal(emptyOutcome.statusCode, 200)
    assert.match(String(emptyOutcome.headers['content-type'] ?? ''), /text\/event-stream/)
    assert.equal(emptyOutcome.body, '')
    assert.deepEqual(serverErrors, [])
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await telemetry.close()
  }

  const finished = events.filter((event) => event.event === 'buyer_request_finished').map((event) => event.properties)
  assert.equal(finished.length, 2)
  assert.equal(finished[0]!['outcome'], 'failed')
  assert.equal(finished[0]!['failure_reason'], 'local_error')
  assert.equal(finished[1]!['outcome'], 'success')

  const attempts = events.filter((event) => event.event === 'buyer_seller_attempt').map((event) => event.properties)
  assert.equal(attempts.length, 2)
  assert.equal(attempts[0]!['outcome'], 'failed')
  assert.equal(attempts[0]!['failure_reason'], 'local_error')
})

test('disconnect after an empty native stream start frame does not retry another seller', async () => {
  const events: PostHogEvent[] = []
  const telemetry = new BuyerTelemetry({
    configPath: null,
    getDistinctId: () => '0x1111111111111111111111111111111111111111',
    env: { POSTHOG_HOST: 'https://posthog.example.com', POSTHOG_PROJECT_API_KEY: 'phc_test' },
    sender: async (batch) => { events.push(...batch) },
    forceEnabled: true,
  })
  const seller1 = chatOnlySeller('a')
  const seller2 = chatOnlySeller('b')
  seller1.reputationScore = 95
  seller2.reputationScore = 80
  const proxy = makeBuyerProxyWithPeers([seller1, seller2], [seller1, seller2], permissiveRouter(), undefined, undefined, undefined, { telemetry })
  const calledPeers: string[] = []
  ;(proxy as any)._node.sendRequestStream = async (peer: PeerInfo, sent: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
    calledPeers.push(peer.peerId)
    if (peer.peerId === seller1.peerId) {
      const start = { requestId: sent.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array() }
      callbacks.onResponseStart?.(start, { streaming: true })
      throw new Error(`Connection to ${peer.peerId} closed during request ${sent.requestId}`)
    }
    const start = { requestId: sent.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array() }
    callbacks.onResponseStart?.(start, { streaming: true })
    const chunk = 'data: {"id":"chatcmpl-2","choices":[{"delta":{"content":"from-seller-2"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
    await callbacks.onResponseChunk?.({ requestId: sent.requestId, data: Buffer.from(chunk), done: true })
    return { ...start, body: Buffer.from(chunk) }
  }

  const server = createServer((req, res) => {
    void (proxy as any)._handleRequest(req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port

  try {
    const outcome = await postStreamingChat(port)
    assert.deepEqual(calledPeers, [seller1.peerId], 'must not dispatch a second seller after seller 1 started streaming')
    assert.equal(outcome.failed, false, 'client must receive a clean HTTP error response instead of hanging or resetting')
    assert.equal(outcome.endedCleanly, true)
    assert.equal(outcome.complete, true)
    assert.equal(outcome.statusCode, 502)
    assert.doesNotMatch(outcome.body, /from-seller-2/)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await telemetry.close()
  }

  const finished = events.filter((event) => event.event === 'buyer_request_finished').map((event) => event.properties)
  assert.equal(finished.length, 1)
  assert.equal(finished[0]!['outcome'], 'failed')
  assert.equal(finished[0]!['failure_reason'], 'seller_dropped_before_output')
  assert.equal(finished[0]!['fell_back'], false)
  assert.equal(finished[0]!['sellers_tried'], '1')

  const attempts = events.filter((event) => event.event === 'buyer_seller_attempt').map((event) => event.properties)
  assert.equal(attempts.length, 1)
  assert.equal(attempts[0]!['outcome'], 'failed')
  assert.equal(attempts[0]!['failure_reason'], 'seller_dropped_before_output')
})
