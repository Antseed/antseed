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
  CONNECTION_CAPABILITY_COOPERATIVE_CLOSE_V1,
  CONNECTION_CAPABILITY_RELAYS_SWEEPS_V1,
  adaptPeerFaultErrorResponse,
  CHANNEL_RESERVE_IN_FLIGHT_CODE,
  buyerFault,
  computeTrustScore,
  estimateTokensFromBytes,
  requestBodyService,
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
  advertised.lastReachedAt = Date.now() - 1000
  const proxy = makeBuyerProxyWithPeers([])
  ;(proxy as any)._replacePeers([advertised])
  const unadvertised = makePeer('a', [])
  ;(proxy as any)._replacePeers([unadvertised])
  const cached = (proxy as any)._cachedPeers as PeerInfo[]
  assert.equal(cached.length, 1)
  assert.deepEqual(cached[0]!.providers, [])
  assert.equal(cached[0]!.providerPricing, undefined)
  assert.equal(cached[0]!.providerServiceApiProtocols, undefined)
  assert.equal(cached[0]!.lastReachedAt, advertised.lastReachedAt)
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
/** A paid seller is tried early only for a request that limits its output. */
const outputLimit = (path: string) => ({ [path === '/v1/responses' ? 'max_output_tokens' : 'max_tokens']: 400 })
const modelRequest = () => makeProxyRequest({ body: { model: 'gpt-5', max_tokens: 400, messages: [] } })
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
/** `cheap` leads until it goes down; `pricier` always answers. Both answer with `body`. */
function makeRestartingSeller(protocol?: Parameters<typeof makeModelSellers>[0], body: unknown = answer()) {
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers(protocol)
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
  ;(proxy as any)._node.getActiveBuyerChannels = () => [cheap, pricier].map(({ peerId }) => ({ peerId, live: true, reserveCeiling: '1000000', cumulativeSigned: '0', unsignedSpend: '0' }))
  const attempts: string[] = []
  const state = { down: false, whileFailing: () => {} }
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    attempts.push(peer.peerId)
    if (peer.peerId === cheap.peerId && state.down) {
      state.whileFailing()
      throw new Error('connect ECONNREFUSED')
    }
    return jsonResponse(request.requestId, 200, body)
  }
  const send = async (request = modelRequest()): Promise<string[]> => {
    attempts.length = 0
    assert.equal((await invokeProxy(proxy, request)).statusCode, 200, 'the client never sees the outage')
    return [...attempts]
  }
  /** A request to one seller by name, so it is asked wherever routing ranks it. */
  const ask = (peer: PeerInfo) => invokeProxy(proxy, makeProxyRequest({ headers: { 'x-antseed-pin-peer': peer.peerId }, body: { model: 'gpt-5', messages: [] } }))
  /** Three failures five seconds apart set `cheap` aside, after both sellers gave `answers` more answers. */
  const goDown = async (answers = 5): Promise<void> => {
    await send()
    ;(proxy as any)._rememberSuccessfulPeer(pricier.peerId)
    for (let i = 0; i < answers; i += 1) {
      await ask(pricier)
      await ask(cheap)
    }
    state.down = true
    for (let i = 0; i < 3; i += 1) {
      clock.advance(5_000)
      await ask(cheap)
    }
    assert.ok(healthOf(proxy, cheap)?.cooldownUntil > clock.now())
  }
  return { clock, proxy, cheap, pricier, state, attempts, send, ask, goDown }
}

test('a restarted seller is noticed by one early request and gets its place back at once', async () => {
  const { clock, proxy, cheap, pricier, state, send, goDown } = makeRestartingSeller()
  await goDown()
  assert.deepEqual(await send(), [pricier.peerId], 'not tried right after it failed')

  clock.advance(10_000)
  assert.deepEqual(await send(), [cheap.peerId, pricier.peerId], 'still down: the request moves on')
  assert.deepEqual(await send(), [pricier.peerId])
  clock.advance(19_999)
  assert.deepEqual(await send(), [pricier.peerId], 'each failure doubles the wait')

  state.down = false
  clock.advance(1)
  assert.deepEqual(await send(), [cheap.peerId])
  assert.equal(healthOf(proxy, cheap)?.cooldownUntil, 0)
  assert.equal(sellerHealthOf(proxy, cheap, clock.now()).failures < 0.01, true, 'the outage is forgiven')
  const next: string[] = []
  for (let i = 0; i < 40; i += 1) next.push(...await send(makeProxyRequest({ body: { model: 'gpt-5', max_tokens: 400, messages: [{ role: 'user', content: `question ${i}` }] } })))
  assert.ok(next.includes(cheap.peerId), 'it shares the traffic again')
})

test('no error of a seller tried early reaches the client', async () => {
  const failed = { id: 'resp_1', status: 'failed', error: { code: 'server_error', message: 'backend failed' }, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'partial' }] }] }
  const cases: Array<[string, number, unknown, boolean]> = [
    ['501', 501, { error: { message: 'not implemented' } }, false],
    ['505', 505, { error: { message: 'no' } }, false],
    ['a 200 that says it failed', 200, failed, true],
  ]
  for (const [name, status, body, mayBeCharged] of cases) {
    // `0`: the usual seller answers 200 with an empty answer, which the error of the first must not replace either.
    for (const usualStatus of [200, 409, 503, ...(mayBeCharged ? [0] : [])]) {
      const { clock, proxy, cheap, pricier, attempts, goDown } = mayBeCharged ? makeRestartingSeller('openai-responses', wholeResponses) : makeRestartingSeller()
      ;(proxy as any)._node.sendRequestStream = undefined
      await goDown()
      clock.advance(10_000)
      const answers = (proxy as any)._node.sendRequest
      attempts.length = 0
      ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
        if (peer.peerId === cheap.peerId) {
          attempts.push(peer.peerId)
          return jsonResponse(request.requestId, status, body)
        }
        const answered = await answers(peer, request)
        if (usualStatus === 0) return jsonResponse(request.requestId, 200, { id: 'resp_2', status: 'completed', error: null, output: [] })
        return usualStatus === 200 ? answered : jsonResponse(request.requestId, usualStatus, { error: { message: 'busy' } })
      }
      const res = await invokeProxy(proxy, modelRequest())
      assert.deepEqual(attempts, [cheap.peerId, pricier.peerId], name)
      assert.equal(res.statusCode, usualStatus || 200, name)
      assert.doesNotMatch(res.body, /backend failed/, name)
      assert.equal(res.headers['x-should-retry'], mayBeCharged && usualStatus >= 400 ? 'false' : undefined, name)
    }
  }
})

test('an error stream of a seller tried early does not reach the client', async () => {
  const { clock, proxy, cheap, pricier, attempts, goDown } = makeRestartingSeller()
  await goDown()
  clock.advance(10_000)
  attempts.length = 0
  const event = Buffer.from('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  ;(proxy as any)._node.sendRequestStream = async (peer: PeerInfo, request: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
    attempts.push(peer.peerId)
    const early = peer.peerId === cheap.peerId
    const start = { requestId: request.requestId, statusCode: early ? 501 : 200, headers: { 'content-type': 'text/event-stream' }, body: Buffer.alloc(0) }
    const data = early ? Buffer.from('data: {"error":{"message":"not implemented"}}\n\n') : event
    callbacks.onResponseStart?.(start, { streaming: true })
    callbacks.onResponseChunk?.({ requestId: request.requestId, data, done: false })
    callbacks.onResponseChunk?.({ requestId: request.requestId, data: Buffer.alloc(0), done: true })
    return { ...start, body: data }
  }
  const res = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-5', max_tokens: 400, stream: true, messages: [] } }))
  assert.deepEqual(attempts, [cheap.peerId, pricier.peerId])
  assert.equal(res.statusCode, 200)
  assert.equal(res.body, event.toString())
})

test('a seller tried early that answers 200 with no body leaves the request to the usual one, and keeps its failures', async () => {
  const { clock, proxy, cheap, pricier, attempts, goDown } = makeRestartingSeller()
  await goDown()
  clock.advance(10_000)
  const answers = (proxy as any)._node.sendRequest
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    if (peer.peerId !== cheap.peerId) return answers(peer, request)
    attempts.push(peer.peerId)
    return { ...jsonResponse(request.requestId, 200, {}), body: Buffer.alloc(0) }
  }
  attempts.length = 0
  const res = await invokeProxy(proxy, modelRequest())
  assert.deepEqual(attempts, [cheap.peerId, pricier.peerId])
  assert.match(res.body, /"ok"/)
  assert.ok(sellerHealthOf(proxy, cheap, clock.now()).failures > 3.9, 'the outage is not forgiven, and the empty answer counts')
  // Asked by name, it is passed on as before.
  assert.equal((await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-antseed-pin-peer': cheap.peerId }, body: { model: 'gpt-5', messages: [] } }))).body, '')
})

const wholeResponses = { id: 'resp_0', status: 'completed', error: null, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }] }
for (const protocol of ['openai-chat-completions', 'openai-responses'] as const) {
  const translated = protocol === 'openai-responses'
  // Each sends its headers first. `invisible`: some of its answer follows, of which a translation shows the client nothing.
  for (const ending of ['stalls', 'drops', 'ends', ...(translated ? ['drops after an invisible event', 'says at once that it failed'] : [])]) {
    test(`a request moves on when a seller tried early starts a ${translated ? 'translated' : 'native'} stream and ${ending}`, async (t) => {
      const { clock, proxy, cheap, pricier, attempts, goDown } = makeRestartingSeller(protocol, translated ? wholeResponses : undefined)
      await goDown()
      clock.advance(10_000)
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
      const events = translated
        ? [{ type: 'response.output_text.delta', delta: 'ok' }, { type: 'response.completed', response: wholeResponses }]
        : [{ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }]
      const data = Buffer.from(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + (translated ? '' : 'data: [DONE]\n\n'))
      const invisible = Buffer.from('data: {"type":"response.in_progress","response":{}}\n\n')
      const failed = Buffer.from(`data: ${JSON.stringify({ type: 'response.failed', response: { id: 'resp_1', status: 'failed', error: { code: 'server_error', message: 'backend failed' }, output: [] } })}\n\n`)
      ;(proxy as any)._node.sendRequestStream = async (peer: PeerInfo, request: SerializedHttpRequest, callbacks: RequestStreamCallbacks, options: DeadlineSendOptions) => {
        attempts.push(peer.peerId)
        const { requestId } = request
        const start = { requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: Buffer.alloc(0) }
        callbacks.onResponseStart?.(start, { streaming: true })
        if (peer.peerId === cheap.peerId) {
          if (ending.includes('invisible')) callbacks.onResponseChunk?.({ requestId, data: invisible, done: false })
          if (ending === 'stalls') await abortableSleep(5 * 60_000, options.signal)
          if (ending.includes('failed')) callbacks.onResponseChunk?.({ requestId, data: failed, done: false })
          else if (ending !== 'ends') throw new Error('socket hang up')
          // As the node ends every stream.
          callbacks.onResponseChunk?.({ requestId, data: Buffer.alloc(0), done: true })
          return start
        }
        callbacks.onResponseChunk?.({ requestId, data, done: false })
        callbacks.onResponseChunk?.({ requestId, data: Buffer.alloc(0), done: true })
        return { ...start, body: data }
      }
      attempts.length = 0
      const res = await invokeOnSellerDeadlineClock(t, proxy, makeProxyRequest({ body: { model: 'gpt-5', max_tokens: 400, stream: true, messages: [] } }))
      assert.deepEqual(attempts, [cheap.peerId, pricier.peerId])
      assert.equal(res.statusCode, 200)
      assert.match(res.body, /"content":"ok"/)
      assert.ok(Date.now() - 1_000_000 < 60_000, 'within the deadline of the early request')
      assert.ok(sellerHealthOf(proxy, cheap, clock.now()).failures > 3.4, 'it answered nothing: the outage is not forgiven, and this counts')
      ;(proxy as any)._recordPeerFailure(cheap.peerId, 'request-failed', 'unknown', 50)
      assert.equal((proxy as any)._outages.isProbeDue(cheap.peerId, clock.now() + 24 * 60 * 60_000), false, 'it broke a stream')
    })
  }
}

test('the client never sees a native stream of a seller tried early that fails before its answer begins', async () => {
  const sse = (...events: unknown[]) => events.map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join('')
  const chat = (delta: object, finish_reason: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason }] })
  const failed = { error: { message: 'early failed' } }
  const opening = chat({ role: 'assistant', content: '', refusal: null, tool_calls: [] })
  const usual = sse(opening, chat({ content: 'usual' }, 'stop'), '[DONE]')
  const messageStart = { type: 'message_start', message: { role: 'assistant', content: [], usage: { input_tokens: 9, output_tokens: 1 } } }
  const textStart = { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }
  const anthropicError = `event: error\n${sse({ type: 'error', error: { type: 'overloaded_error', message: 'early failed' } })}`
  const created = { type: 'response.created', response: { id: 'r', output: [] } }
  const namedPing = 'event: ping\r\ndata: {}\r\n\r\n'
  const responseFailed = { type: 'response.failed', response: { id: 'r', status: 'failed', error: { code: 'server_error', message: 'early failed' }, output: [] } }
  type Protocol = 'openai-chat-completions' | 'anthropic-messages' | 'openai-responses'
  // `passes`: the client gets this stream as it came, from the seller tried early.
  const cases: Array<{ name: string; protocol?: Protocol; chunks: string[]; opened?: string; passes: boolean }> = [
    { name: 'an error event', chunks: ['event: error\ndata: early failed\n\n'], passes: false },
    { name: 'an error chunk', chunks: [sse(failed)], passes: false },
    { name: 'an error in the opening frame', opened: sse(failed), chunks: [], passes: false },
    { name: 'an error split over chunks', chunks: ['event: er', 'ror\ndata: early', ' failed\n\n'], passes: false },
    { name: 'an error after the opening events', chunks: [': ping\n\n', sse(opening), sse(failed), sse('[DONE]')], passes: false },
    { name: 'a cut after the opening events', chunks: [sse(opening)], passes: false },
    { name: 'an empty answer', chunks: [sse(opening, chat({}, 'stop'), '[DONE]')], passes: false },
    { name: 'an Anthropic error', protocol: 'anthropic-messages', chunks: [sse(messageStart), sse({ type: 'ping' }), sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }), `event: error\n${sse({ type: 'error', error: { type: 'overloaded_error', message: 'early failed' } })}`], passes: false },
    { name: 'a Responses error', protocol: 'openai-responses', chunks: [sse({ type: 'response.created', response: { id: 'r', output: [] } }, { type: 'response.in_progress', response: { id: 'r', output: [] } }, { type: 'response.output_item.added', item: { type: 'message', content: [] } }, { type: 'response.content_part.added', part: { type: 'output_text', text: '' } }), sse({ type: 'response.failed', response: { id: 'r', status: 'failed', error: { code: 'server_error', message: 'early failed' }, output: wholeResponses.output } })], passes: false },
    { name: 'an Anthropic answer without content', protocol: 'anthropic-messages', chunks: [sse(messageStart, { type: 'message_delta', delta: { stop_reason: 'end_turn' } }, { type: 'message_stop' })], passes: false },
    { name: 'text after an error', chunks: [sse(failed), sse(chat({ content: 'par' }))], passes: false },
    { name: 'text after an error, with no blank line between them', chunks: [`${sse(failed).trim()}\n${sse(chat({ content: 'par' })).trim()}\n`, '\n'], passes: false },
    { name: 'an Anthropic error after an empty text delta', protocol: 'anthropic-messages', chunks: [sse(messageStart, textStart), sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '' } }), anthropicError], passes: false },
    { name: 'an Anthropic error after an empty text block', protocol: 'anthropic-messages', chunks: [sse(messageStart, textStart), sse({ type: 'content_block_stop', index: 0 }), sse({ type: 'message_delta', delta: { stop_reason: null }, usage: { output_tokens: 1 } }), anthropicError], passes: false },
    { name: 'a Responses error after an empty text delta', protocol: 'openai-responses', chunks: [sse(created), sse({ type: 'response.output_text.delta', delta: '' }), sse(responseFailed)], passes: false },
    { name: 'a Responses error after an empty refusal', protocol: 'openai-responses', chunks: [sse(created), sse({ type: 'response.refusal.delta', delta: '' }), sse({ type: 'response.refusal.done', refusal: '' }, { type: 'response.content_part.done', part: { type: 'refusal', refusal: '' } }), sse(responseFailed)], passes: false },
    { name: 'an empty Responses answer with its items', protocol: 'openai-responses', chunks: [
      sse(created, { type: 'response.output_item.added', item: { type: 'message', content: [] } }),
      sse({ type: 'response.output_text.done', text: '' }), sse({ type: 'response.content_part.done', part: { type: 'output_text', text: '' } }),
      sse({ type: 'response.output_item.done', item: { type: 'message', content: [{ type: 'output_text', text: '' }] } }),
      sse({ type: 'response.completed', response: { id: 'r', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '' }] }] } }),
    ], passes: false },
    { name: 'an error after empty chat deltas', chunks: [sse(chat({ content: '' })), sse(chat({})), sse(failed)], passes: false },
    { name: 'an error event over 4 MiB', chunks: [`event: error\ndata: ${'x'.repeat(4 * 1024 * 1024 + 1)}\n\n`], passes: false },
    { name: 'an error event over 4 MiB in parts', chunks: ['event: error\ndata: ', ...Array.from({ length: 5 }, () => 'x'.repeat(1024 * 1024)), '\n\n', sse(chat({ content: 'par' }))], passes: false },
    { name: 'an error and then more than is held back', chunks: [sse(failed), `: ${'x'.repeat(1024 * 1024)}\n\n`, sse(chat({ content: 'par' }))], passes: false },
    { name: 'an error in one of several lines and then more than is held back', chunks: [`${sse(failed).trim()}\ndata: {}\n`, `: ${'x'.repeat(1024 * 1024)}\n`, '\n', sse(chat({ content: 'par' }))], passes: false },
    { name: 'an answer of which one line reads as an error', chunks: ['data: {"choices":[{"index":0,"delta":{"content":"early","x":[\ndata: {"error":{"message":"quoted"}}\n', 'data: ]},"finish_reason":"stop"}]}\n\n', sse('[DONE]')], passes: true },
    { name: 'the same, longer than is held back: never a part of it', chunks: ['data: {"choices":[{"index":0,"delta":{"content":"early","x":[\ndata: {"error":{"message":"quoted"}}\n', `: ${'x'.repeat(1024 * 1024)}\n`, 'data: ]},"finish_reason":"stop"}]}\n\n', sse('[DONE]')], passes: false },
    ...([['openai-chat-completions', opening, sse(failed)], ['anthropic-messages', messageStart, anthropicError], ['openai-responses', created, sse(responseFailed)]] as Array<[Protocol, object, string]>).flatMap(([protocol, first, error]) => [
      { name: `${protocol}: an error after a ping named by its event line`, protocol, chunks: [sse(first), namedPing, error], passes: false },
      { name: `${protocol}: the same in one piece longer than is held back`, protocol, chunks: [sse(first), `${namedPing}${error}: ${'x'.repeat(1024 * 1024)}\n\n`], passes: false },
      { name: `${protocol}: only a ping`, protocol, chunks: [sse({ type: 'ping' })], passes: false },
      { name: `${protocol}: only a ping named by its event line`, protocol, chunks: [namedPing], passes: false },
      { name: `${protocol}: only a ping and an end`, protocol, chunks: [sse({ type: 'ping' }, '[DONE]')], passes: false },
    ]),
    { name: 'only an empty Responses text', protocol: 'openai-responses', chunks: [sse({ type: 'response.output_text.done', text: '' })], passes: false },
    { name: 'an error after a named ping and some text', chunks: [namedPing, sse(chat({ content: 'par' })), sse(failed)], passes: true },
    { name: 'a last event that does not say what the answer was', protocol: 'openai-responses', chunks: [sse({ type: 'ping' }, { type: 'response.completed', response: { status: 'completed' } })], passes: true },
    { name: 'an Anthropic answer cut at its limit before any text', protocol: 'anthropic-messages', chunks: [sse(messageStart, { type: 'message_delta', delta: { stop_reason: 'max_tokens' } }, { type: 'message_stop' })], passes: true },
    { name: 'a Responses answer cut at its limit before any text', protocol: 'openai-responses', chunks: [sse(created, { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] } })], passes: true },
    { name: 'an Anthropic error after some text', protocol: 'anthropic-messages', chunks: [sse(messageStart, textStart), sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'par' } }), anthropicError], passes: true },
    { name: 'an Anthropic error after some thinking', protocol: 'anthropic-messages', chunks: [sse(messageStart), sse({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hm' } }), anthropicError], passes: true },
    { name: 'an Anthropic error after a tool call began', protocol: 'anthropic-messages', chunks: [sse(messageStart), sse({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't', name: 'f', input: {} } }), anthropicError], passes: true },
    { name: 'an Anthropic error after some of a tool call', protocol: 'anthropic-messages', chunks: [sse(messageStart), sse({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '' } }), anthropicError], passes: true },
    { name: 'a chat error after a tool call began', chunks: [sse(chat({ tool_calls: [{ index: 0, id: 'c', type: 'function', function: { name: 'f', arguments: '' } }] })), sse(failed)], passes: true },
    ...[
      { type: 'response.output_text.delta', delta: 'par' },
      { type: 'response.output_text.done', text: 'par' },
      { type: 'response.refusal.delta', delta: 'no' },
      { type: 'response.refusal.done', refusal: 'no' },
      { type: 'response.content_part.done', part: { type: 'output_text', text: 'par' } },
      { type: 'response.content_part.done', part: { type: 'refusal', refusal: 'no' } },
      { type: 'response.output_item.done', item: { type: 'message', content: [{ type: 'output_text', text: '' }, { type: 'output_text', text: 'par' }] } },
      { type: 'response.output_item.added', item: { type: 'reasoning', summary: [] } },
      { type: 'response.output_item.added', item: { type: 'function_call', name: 'f', arguments: '' } },
      { type: 'response.reasoning_summary_text.delta', delta: 'hm' },
      { type: 'response.function_call_arguments.delta', delta: '' },
      { type: 'vendor.custom' },
    ].map((event) => ({ name: `a Responses error after ${JSON.stringify(event)}`, protocol: 'openai-responses' as const, chunks: [sse(created), sse(event), sse(responseFailed)], passes: true })),
    { name: 'an error after a block of thinking began', protocol: 'anthropic-messages', chunks: [sse({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }), sse(failed)], passes: true },
    { name: 'an answer all in a last event without a blank line', protocol: 'openai-responses', chunks: [sse({ type: 'response.completed', response: wholeResponses }).trim()], passes: false },
    { name: 'text in a last event without a blank line', chunks: [sse(chat({ content: 'early' })).trim()], passes: false },
    { name: 'the same after its line has ended', chunks: [`${sse(chat({ content: 'early' }, 'stop')).trim()}\n`], passes: false },
    { name: 'the same after a comment', chunks: [': keep-alive\n\n', `${sse(chat({ content: 'early' }, 'stop')).trim()}\n`], passes: false },
    { name: 'an error after some text', chunks: [sse(opening), sse(chat({ content: 'par' })), sse(failed)], passes: true },
    { name: 'an error after some thinking', chunks: [sse(chat({ reasoning_content: 'hm' })), sse(failed)], passes: true },
    { name: 'a whole answer', chunks: [sse(opening), sse(chat({ content: 'early' })), sse(chat({}, 'stop'), '[DONE]')], passes: true },
    { name: 'an answer cut at its limit before any text', chunks: [sse(opening, chat({}, 'length'), '[DONE]')], passes: true },
    { name: 'an answer all in the last event', protocol: 'openai-responses', chunks: [sse({ type: 'response.completed', response: wholeResponses })], passes: true },
    { name: 'more than is held back', chunks: [`: ${'x'.repeat(1024 * 1024)}\n\n`, sse(failed)], passes: true },
    { name: 'lines without a blank one between them', chunks: [`${sse(opening).trim()}\n${sse(chat({ content: 'early' })).trim()}\n`, `${sse(failed).trim()}\n\n`], passes: true },
  ]
  const requests: Record<Protocol, [string, object]> = {
    'openai-chat-completions': ['/v1/chat/completions', { messages: [] }],
    'anthropic-messages': ['/v1/messages', { messages: [{ role: 'user', content: 'Hi' }], max_tokens: 10 }],
    'openai-responses': ['/v1/responses', { input: 'Hi' }],
  }
  const usualOf: Record<Protocol, string> = {
    'openai-chat-completions': usual,
    'anthropic-messages': sse(messageStart, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'usual' } }, { type: 'message_delta', delta: { stop_reason: 'end_turn' } }, { type: 'message_stop' }),
    'openai-responses': sse({ type: 'response.output_text.delta', delta: 'usual' }, { type: 'response.completed', response: wholeResponses }),
  }
  const wrong: string[] = []
  for (const { name, protocol = 'openai-chat-completions', chunks, opened = '', passes } of cases) {
    // Asked by name, a seller's stream is passed on as it comes.
    for (const pinned of [false, true]) {
      const { clock, proxy, cheap, pricier, attempts, goDown } = makeRestartingSeller()
      await goDown()
      clock.advance(10_000)
      for (const peer of [cheap, pricier]) peer.providerServiceApiProtocols = { openai: { services: { 'gpt-5': [protocol] } } }
      ;(proxy as any)._node.sendRequestStream = async (peer: PeerInfo, { requestId }: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
        attempts.push(peer.peerId)
        const early = peer.peerId === cheap.peerId
        const start = { requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: Buffer.from(early ? opened : '') }
        const sent = early ? chunks : [usualOf[protocol]]
        callbacks.onResponseStart?.(start, { streaming: true })
        for (const data of sent) callbacks.onResponseChunk?.({ requestId, data: Buffer.from(data), done: false })
        callbacks.onResponseChunk?.({ requestId, data: Buffer.alloc(0), done: true })
        return { ...start, body: Buffer.from(sent.join('')) }
      }
      attempts.length = 0
      const [path, body] = requests[protocol]
      const res = await invokeProxy(proxy, makeProxyRequest({
        path, ...(pinned ? { headers: { 'x-antseed-pin-peer': cheap.peerId } } : {}), body: { model: 'gpt-5', stream: true, ...outputLimit(path), ...body },
      }))
      const own = passes || pinned
      const got = [res.statusCode, res.body, attempts.map((peerId) => (peerId === cheap.peerId ? 'early' : 'usual')).join()]
      const expected = [200, own ? opened + chunks.join('') : usualOf[protocol], own ? 'early' : 'early,usual']
      if (JSON.stringify(got) !== JSON.stringify(expected)) wrong.push(`${name}${pinned ? ', by name' : ''}: ${JSON.stringify(got).slice(0, 200)}`)
    }
  }
  assert.deepEqual(wrong, [])
})

test('the client never sees a translated stream of a seller tried early that fails before its answer begins', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  const sse = (...events: unknown[]) => events.map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join('')
  const chat = (delta: object, finish_reason: string | null = null) => ({ id: 'c', choices: [{ index: 0, delta, finish_reason }] })
  const created = sse({ type: 'response.created', response: { id: 'r', model: 'gpt-5', status: 'in_progress', output: [] } })
  const role = sse(chat({ role: 'assistant', content: '' }))
  const responseFailed = sse({ type: 'response.failed', response: { id: 'r', status: 'failed', error: { code: 'server_error', message: 'early failed' }, output: [] } })
  const cutAtLimit = sse({ type: 'response.incomplete', response: { id: 'r', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] } })
  const text = sse({ type: 'response.output_text.delta', delta: 'early' })
  const completed = sse({ type: 'response.completed', response: wholeResponses })
  const clients = {
    messages: ['/v1/messages', { messages: [{ role: 'user', content: 'Hi' }], max_tokens: 10 }],
    chat: ['/v1/chat/completions', { messages: [] }],
    responses: ['/v1/responses', { input: 'Hi' }],
  } as const
  const openings = { messages: 'event: message_start', chat: '"role":"assistant"', responses: 'event: response.created' }
  type Then = 'ends' | 'stalls' | 'drops'
  // Each of `chunks` comes on its own. `passes`: the client gets it all, from the seller tried early.
  const cases: Array<{ client: keyof typeof clients; seller: ServiceApiProtocol; opened?: string; chunks: string[]; then: Then; passes: boolean }> = [
    ...(['messages', 'chat'] as const).flatMap((client) => [
      { client, chunks: [created], then: 'stalls' as const, passes: false },
      { client, chunks: [created], then: 'drops' as const, passes: false },
      { client, chunks: [created], then: 'ends' as const, passes: false },
      { client, chunks: [created, responseFailed], then: 'ends' as const, passes: false },
      { client, chunks: [], opened: created, then: 'stalls' as const, passes: false },
      { client, chunks: [created, sse({ type: 'response.output_text.delta', delta: '' })], then: 'stalls' as const, passes: false },
      { client, chunks: [created, completed.replace('"ok"', '""')], then: 'ends' as const, passes: false },
      { client, chunks: [created, text, completed], then: 'ends' as const, passes: true },
      { client, chunks: [created, text, responseFailed], then: 'ends' as const, passes: true },
      { client, chunks: [created, cutAtLimit], then: 'ends' as const, passes: true },
      { client, chunks: [created, cutAtLimit], then: 'drops' as const, passes: true },
    ].map((stream) => ({ seller: 'openai-responses' as const, ...stream }))),
    { client: 'responses', seller: 'openai-chat-completions', chunks: [role], then: 'stalls', passes: false },
    { client: 'responses', seller: 'openai-chat-completions', chunks: [role, sse({ error: { message: 'early failed' } })], then: 'ends', passes: false },
    { client: 'responses', seller: 'openai-chat-completions', chunks: [role, sse(chat({ content: 'early' })), sse(chat({}, 'stop'), '[DONE]')], then: 'ends', passes: true },
  ]
  const wrong: string[] = []
  for (const { client, seller, opened = '', chunks, then, passes } of cases) {
    const bodies: string[] = []
    // Asked by name, the seller's stream is passed on as it comes: what the client would get of it.
    for (const pinned of [false, true]) {
      if (pinned && !passes) continue
      const { clock, proxy, cheap, attempts, goDown } = makeRestartingSeller(seller, seller === 'openai-responses' ? wholeResponses : undefined)
      await goDown()
      clock.advance(10_000)
      const startedAt = Date.now()
      let usualAskedAt = startedAt
      ;(proxy as any)._node.sendRequestStream = async (peer: PeerInfo, { requestId }: SerializedHttpRequest, callbacks: RequestStreamCallbacks, options: DeadlineSendOptions) => {
        attempts.push(peer.peerId)
        const early = peer.peerId === cheap.peerId
        if (!early) usualAskedAt = Date.now()
        const sent = early ? chunks : seller === 'openai-responses' ? [created, text.replace('early', 'usual'), completed] : [role, sse(chat({ content: 'usual' }, 'stop'), '[DONE]')]
        const start = { requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: Buffer.from(early ? opened : '') }
        callbacks.onResponseStart?.(start, { streaming: true })
        for (const data of sent) callbacks.onResponseChunk?.({ requestId, data: Buffer.from(data), done: false })
        if (early && then === 'stalls') await abortableSleep(5 * 60_000, options.signal)
        if (early && then === 'drops') throw new Error('socket hang up')
        callbacks.onResponseChunk?.({ requestId, data: Buffer.alloc(0), done: true })
        return { ...start, body: Buffer.from(sent.join('')) }
      }
      attempts.length = 0
      const failures = sellerHealthOf(proxy, cheap, clock.now()).failures
      const [path, body] = clients[client]
      const request = makeProxyRequest({ path, ...(pinned ? { headers: { 'x-antseed-pin-peer': cheap.peerId } } : {}), body: { model: 'gpt-5', stream: true, ...outputLimit(path), ...body } })
      const name = `${client}, ${JSON.stringify([opened, ...chunks]).slice(0, 160)}, ${then}${pinned ? ', by name' : ''}`
      const res = await invokeOnSellerDeadlineClock(t, proxy, request).catch((error: Error) => { wrong.push(`${name}: ${error.message}`) })
      if (!res) continue
      bodies.push(res.body.replaceAll(/"created(_at)?":\d+/g, ''))
      const asked = attempts.map((peerId) => (peerId === cheap.peerId ? 'early' : 'usual')).join()
      if (res.statusCode !== 200 || asked !== (passes ? 'early' : 'early,usual')) wrong.push(`${name}: ${res.statusCode} from ${asked}: ${res.body.slice(0, 200)}`)
      if (passes) continue
      if (!res.body.includes('usual') || /early/.test(res.body) || res.body.split(openings[client]).length !== 2) wrong.push(`${name}: ${res.body.slice(0, 300)}`)
      if (usualAskedAt - startedAt >= 60_000) wrong.push(`${name}: moved on after ${usualAskedAt - startedAt}ms`)
      if (!(sellerHealthOf(proxy, cheap, clock.now()).failures > failures)) wrong.push(`${name}: not counted against it`)
    }
    if (passes && bodies[0] !== bodies[1]) wrong.push(`${client}, ${JSON.stringify(chunks).slice(0, 160)}, ${then}: ${bodies[0]} is not ${bodies[1]}`)
  }
  assert.deepEqual(wrong, [])
})

test('after a ping, output of an unknown format is an answer; pings alone, and familiar lines that are unfinished or empty, are not', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-ping-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const typed = 'data: {"type":"ping"}\n\n'
  const named = 'event: ping\ndata: {}\n\n'
  const end = 'data: [DONE]\n\n'
  const lines = 'data: {"choices":[{"index":0,"delta":{"content":"hello"},"finish_reason":null}]}\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n'
  const data = (...events: unknown[]) => events.map((event) => `data: ${JSON.stringify(event)}\n`).join('')
  const chunk = (delta: object, finish_reason: string | null = null, index = 0) => ({ choices: [{ index, delta, finish_reason }] })
  const [role, partial] = [chunk({ role: 'assistant', content: '' }), chunk({ content: 'partial' })]
  const started = { type: 'message_start', message: { role: 'assistant', content: [] } }
  const stopped = (stop_reason: string) => ({ type: 'message_delta', delta: { stop_reason } })
  // `failures`: what an ordinary request adds to the seller's record. `begins`: the client got its first text before it broke off.
  const cases: Array<{ chunks: string[]; answers: boolean; begins?: boolean; failures: number; protocols?: ServiceApiProtocol[] }> = [
    ...[typed, named].flatMap((ping) => [
      ...['event: token\ndata: hello\n\n', 'event: token\ndata: "hello"\n\n', 'event: token\ndata: ["hello"]\n\n'].flatMap((token) => [
        { chunks: [ping, token], answers: true, failures: 0 },
        { chunks: [ping, token, end], answers: true, failures: 0 },
      ]),
      { chunks: [ping], answers: false, failures: 1 },
      { chunks: [ping, end], answers: false, failures: 0 },
      { chunks: [ping, 'event: token\ndata: hel'], answers: false, failures: 1 },
      ...[data(role, partial), data(role, partial, chunk({ content: 'other' }, null, 1), chunk({}, 'stop'))].map((batch) => (
        { chunks: [`${ping}${batch}\n`], answers: false, begins: true, failures: 1, protocols: ['openai-chat-completions' as const] })),
      { chunks: [`${ping}${data(role, role)}\n`], answers: false, failures: 1, protocols: ['openai-chat-completions' as const] },
      ...[data(started, stopped('end_turn'), { type: 'message_stop' }), data(started, stopped('end_turn'))].map((batch) => (
        { chunks: [`${ping}${batch}\n`], answers: false, failures: 0, protocols: ['anthropic-messages' as const] })),
      { chunks: [`${ping}${data(started, stopped('max_tokens'), { type: 'message_stop' })}\n`], answers: true, failures: 0, protocols: ['anthropic-messages'] },
    ]),
    { chunks: [`${typed}${lines}\n`], answers: true, failures: 0, protocols: ['openai-chat-completions'] },
    { chunks: [`${typed}${lines}`, '\n'], answers: true, failures: 0, protocols: ['openai-chat-completions'] },
  ]
  const requests: Array<[ServiceApiProtocol, string, object]> = [
    ['openai-chat-completions', '/v1/chat/completions', { messages: [] }],
    ['anthropic-messages', '/v1/messages', { messages: [{ role: 'user', content: 'Hi' }], max_tokens: 10 }],
    ['openai-responses', '/v1/responses', { input: 'Hi' }],
  ]
  const wrong: string[] = []
  for (const [protocol, path, body] of requests) {
    for (const { chunks, answers, begins, failures, protocols } of cases) {
      if (protocols && !protocols.includes(protocol)) continue
      for (const early of [true, false]) {
        const { clock, proxy, cheap, pricier, attempts, goDown } = makeRestartingSeller()
        if (early) {
          await goDown()
          clock.advance(10_000)
        }
        for (const peer of [cheap, pricier]) peer.providerServiceApiProtocols = { openai: { services: { 'gpt-5': [protocol] } } }
        ;(proxy as any)._node.sendRequestStream = async (peer: PeerInfo, { requestId }: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
          attempts.push(peer.peerId)
          const sent = peer.peerId === cheap.peerId ? chunks : [typed, 'data: usual\n\n']
          const start = { requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: Buffer.alloc(0) }
          callbacks.onResponseStart?.(start, { streaming: true })
          for (const data of sent) callbacks.onResponseChunk?.({ requestId, data: Buffer.from(data), done: false })
          callbacks.onResponseChunk?.({ requestId, data: Buffer.alloc(0), done: true })
          return { ...start, body: Buffer.from(sent.join('')) }
        }
        attempts.length = 0
        const before = sellerHealthOf(proxy, cheap, clock.now())?.failures ?? 0
        const request = () => makeProxyRequest({ path, body: { model: 'gpt-5', stream: true, ...outputLimit(path), ...body } })
        const res = await invokeProxy(proxy, request())
        const own = answers || begins || !early
        const got: unknown[] = [res.statusCode, res.body, attempts.map((peerId) => (peerId === cheap.peerId ? 'first' : 'usual')).join()]
        const expected: unknown[] = [200, own ? chunks.join('') : `${typed}data: usual\n\n`, own ? 'first' : 'first,usual']
        if (!early) {
          got.push(sellerHealthOf(proxy, cheap, clock.now())?.failures ?? 0)
          expected.push(failures)
        } else {
          // Its record, as a restarted buyer reads it.
          Object.assign(proxy as any, { _stateDir: dir, _stateFile: join(dir, 'buyer.state.json') })
          ;(proxy as any)._queuePeerStateWrite()
          await (proxy as any)._flushPeerState()
          const restarted = new BuyerProxy({ port: 0, dataDir: dir, node: { router: null } as any, now: clock.now })
          await (restarted as any)._hydratePeersFromStateFile()
          got.push((healthOf(restarted, cheap)?.cooldownUntil ?? 0) > clock.now(), sellerHealthOf(restarted, cheap, clock.now()).failures > before)
          // An empty answer that ends as it should shows that the seller is up, so it only counts against it for the model.
          expected.push(failures > 0, !answers)
          attempts.length = 0
          await invokeProxy(proxy, request())
          got.push(attempts[0] === cheap.peerId ? 'first' : 'usual')
          expected.push(answers ? 'first' : 'usual')
        }
        if (JSON.stringify(got) !== JSON.stringify(expected)) wrong.push(`${protocol}, ${early ? 'early' : 'ordinary'}, ${JSON.stringify(chunks)}: ${JSON.stringify(got)}`)
      }
    }
  }
  assert.deepEqual(wrong, [])
})

test('a seller tried early that breaks its stream is blamed for it, also when the usual one fails too', async () => {
  const failed = `data: ${JSON.stringify({ type: 'response.failed', response: { id: 'resp_1', status: 'failed', error: { code: 'server_error', message: 'backend failed' }, output: [] } })}\n\n`
  const cut = 'data: {"type":"response.in_progress","response":{}}\n\n'
  const empty = `data: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [] } })}\n\n`
  const nativeFailed = 'data: {"error":{"message":"backend failed"}}\n\n'
  const cases: Array<[string, string, ServiceApiProtocol, boolean]> = [
    ['an error', failed, 'openai-responses', true],
    ['a cut', cut, 'openai-responses', true],
    ['a native error', nativeFailed, 'openai-chat-completions', true],
    ['a native error longer than is held back', `${nativeFailed}: ${'x'.repeat(1024 * 1024)}\n\n`, 'openai-chat-completions', true],
    ['an empty answer, which may be the request\'s doing', empty, 'openai-responses', false],
  ]
  for (const [name, stream, protocol, blamed] of cases) {
    const { clock, proxy, cheap, pricier, attempts, goDown } = makeRestartingSeller(protocol, protocol === 'openai-responses' ? wholeResponses : undefined)
    await goDown()
    clock.advance(10_000)
    ;(proxy as any)._node.sendRequestStream = async (peer: PeerInfo, { requestId }: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
      attempts.push(peer.peerId)
      if (peer.peerId !== cheap.peerId) return jsonResponse(requestId, 503, { error: { message: 'usual busy' } })
      const start = { requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: Buffer.alloc(0) }
      callbacks.onResponseStart?.(start, { streaming: true })
      callbacks.onResponseChunk?.({ requestId, data: Buffer.from(stream), done: false })
      callbacks.onResponseChunk?.({ requestId, data: Buffer.alloc(0), done: true })
      return { ...start, body: Buffer.from(stream) }
    }
    const model = (proxy as any)._healthServiceKey('gpt-5')
    const forgivable = () => (proxy as any)._outages.forgivable(cheap.peerId, model, clock.now())
    const [failures, outage] = [sellerHealthOf(proxy, cheap, clock.now()).failures, forgivable()]
    attempts.length = 0
    const res = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-5', max_tokens: 400, stream: true, messages: [] } }))
    assert.deepEqual(attempts, [cheap.peerId, pricier.peerId], name)
    assert.deepEqual([res.statusCode, res.headers['x-should-retry']], [503, blamed ? 'false' : undefined], name)
    const added = sellerHealthOf(proxy, cheap, clock.now()).failures - failures
    assert.ok(Math.abs(added - (blamed ? 1 : 0)) < 1e-9, `${name}: ${added} counted`)
    assert.ok(Math.abs(forgivable() - outage) < 1e-9, `${name}: no answer takes it back`)
    if (blamed) assert.match(sellerHealthOf(proxy, cheap, clock.now()).lastFailureReason, /stream (interrupted|ended unfinished)/, name)
  }
})

test('a seller tried early may take its time once the client got the first of its answer', async (t) => {
  const { clock, proxy, cheap, attempts, goDown } = makeRestartingSeller()
  await goDown()
  clock.advance(10_000)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  const event = (delta: object, finish_reason: string | null) => Buffer.from(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
  const [first, rest] = [event({ content: 'slow' }, null), Buffer.concat([event({ content: 'ly' }, 'stop'), Buffer.from('data: [DONE]\n\n')])]
  ;(proxy as any)._node.sendRequestStream = async (peer: PeerInfo, { requestId }: SerializedHttpRequest, callbacks: RequestStreamCallbacks, options: DeadlineSendOptions) => {
    attempts.push(peer.peerId)
    const start = { requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: Buffer.alloc(0) }
    callbacks.onResponseStart?.(start, { streaming: true })
    callbacks.onResponseChunk?.({ requestId, data: first, done: false })
    await abortableSleep(55_000, options.signal)
    callbacks.onResponseChunk?.({ requestId, data: rest, done: true })
    return { ...start, body: Buffer.concat([first, rest]) }
  }
  attempts.length = 0
  const res = await invokeOnSellerDeadlineClock(t, proxy, makeProxyRequest({ body: { model: 'gpt-5', max_tokens: 400, stream: true, messages: [] } }))
  assert.deepEqual(attempts, [cheap.peerId])
  assert.equal(res.body, Buffer.concat([first, rest]).toString())
})

test('a seller tried early whose answer begins in lines closed by a blank line may take its time too', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  const group = (...events: unknown[]) => `${events.map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n`).join('')}\n`
  const chat = (delta: object, finish_reason: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason }] })
  const [role, text, failed] = [chat({ role: 'assistant', content: '' }), chat({ content: 'slow' }), { error: { message: 'early failed' } }]
  const rest = `${group(chat({ content: 'ly' }, 'stop'))}${group('[DONE]')}`
  // Each arrives in one callback, and the next event long after the time to start answering.
  for (const [name, first, begins] of [
    ['text', group(role, text), true],
    ['an unknown format', group({ type: 'vendor.delta', text: 'slow' }, { type: 'vendor.delta', text: 'er' }), true],
    ['only opening lines', group(role, role), false],
    ['an error before text', group(failed, text), false],
    ['text after an error event', `${group(failed)}${group(role, text)}`, false],
  ] as const) {
    const { clock, proxy, cheap, pricier, attempts, goDown } = makeRestartingSeller()
    await goDown()
    clock.advance(10_000)
    ;(proxy as any)._node.sendRequestStream = async (peer: PeerInfo, { requestId }: SerializedHttpRequest, callbacks: RequestStreamCallbacks, options: DeadlineSendOptions) => {
      attempts.push(peer.peerId)
      const early = peer.peerId === cheap.peerId
      const start = { requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: Buffer.alloc(0) }
      callbacks.onResponseStart?.(start, { streaming: true })
      if (early) {
        callbacks.onResponseChunk?.({ requestId, data: Buffer.from(first), done: false })
        await abortableSleep(55_000, options.signal)
      }
      callbacks.onResponseChunk?.({ requestId, data: Buffer.from(rest), done: true })
      return { ...start, body: Buffer.from(`${early ? first : ''}${rest}`) }
    }
    attempts.length = 0
    const res = await invokeOnSellerDeadlineClock(t, proxy, makeProxyRequest({ body: { model: 'gpt-5', max_tokens: 400, stream: true, messages: [] } }))
    assert.deepEqual(attempts, begins ? [cheap.peerId] : [cheap.peerId, pricier.peerId], name)
    assert.equal(res.body, begins ? `${first}${rest}` : rest, name)
  }
})

test('a seller tried early that sends only opening events and the end in one group leaves the request to the usual one', async () => {
  const ping = 'data: {"type":"ping"}\n\n'
  const role = 'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}\n'
  const finish = (choice: object) => `data: ${JSON.stringify({ choices: [{ index: 0, finish_reason: 'stop', ...choice }] })}\n`
  const stop = 'event: message_stop\ndata: {}\ndata: {}\n\n'
  const clients = {
    'openai-chat-completions': ['/v1/chat/completions', { messages: [] }, 'data: {"choices":[{"index":0,"delta":{"content":"usual"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'],
    'anthropic-messages': ['/v1/messages', { messages: [{ role: 'user', content: 'Hi' }], max_tokens: 10 }, 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"usual"}}\n\ndata: {"type":"message_stop"}\n\n'],
    'openai-responses': ['/v1/responses', { input: 'Hi' }, 'data: {"type":"response.output_text.delta","delta":"usual"}\n\ndata: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n'],
  } as const
  const created = 'data: {"type":"response.created","response":{"output":[]}}\n\n'
  const end = '{"response":{"status":"completed","output":[]}}'
  const dir = await mkdtemp(join(tmpdir(), 'antseed-end-'))
  try {
    for (const [protocol, stream] of [
      ...[{}, { delta: null }, { delta: {} }].flatMap((choice) => [ping, ''].map((first) => ['openai-chat-completions', `${first}${role}${finish(choice)}data: [DONE]\n\n`] as const)),
      ['openai-chat-completions', `${ping}${finish({})}data: [DONE]\n\n`],
      ['openai-chat-completions', `${role}\n${finish({})}\ndata: [DONE]\n\n`],
      ['anthropic-messages', stop],
      ['anthropic-messages', `${ping}${stop}`],
      ['anthropic-messages', `${ping}data: {}\ndata: {}\nevent: message_stop\n\n`],
      ['anthropic-messages', `${ping}event: token\ndata: {}\nevent: message_stop\n\n`],
      ...['{"type":"response.output_text.done","text":"   "}', '{"type":"response.output_text.delta","delta":"   "}'].flatMap((blank) => [
        ['openai-responses', `${created}event: response.completed\ndata: ${blank}\ndata: ${end}\n\n`] as const,
        ['openai-responses', `${created}data: ${blank}\n\nevent: response.completed\ndata: ${end}\n\n`] as const,
      ]),
      ['openai-chat-completions', `${role}\ndata: {"choices":[{"index":0,"delta":{"content":"  "},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`],
    ] as const) {
      const [path, body, usual] = clients[protocol]
      const { clock, proxy, cheap, pricier, attempts, goDown } = makeRestartingSeller()
      await goDown()
      clock.advance(10_000)
      for (const peer of [cheap, pricier]) peer.providerServiceApiProtocols = { openai: { services: { 'gpt-5': [protocol] } } }
      const routed: boolean[] = []
      ;(proxy as any)._node.router.onResult = (peer: PeerInfo, result: { success: boolean }) => { if (peer.peerId === cheap.peerId) routed.push(result.success) }
      ;(proxy as any)._node.sendRequestStream = streamingSellers(attempts, (peer: PeerInfo) => (peer.peerId === cheap.peerId ? stream : usual))
      attempts.length = 0
      const failures = sellerHealthOf(proxy, cheap, clock.now()).failures
      const res = await invokeProxy(proxy, makeProxyRequest({ path, body: { model: 'gpt-5', stream: true, ...outputLimit(path), ...body } }))
      assert.deepEqual(attempts, [cheap.peerId, pricier.peerId], stream)
      assert.deepEqual([res.statusCode, res.body, routed], [200, usual, [false]], stream)
      Object.assign(proxy as any, { _stateDir: dir, _stateFile: join(dir, 'buyer.state.json') })
      ;(proxy as any)._queuePeerStateWrite()
      await (proxy as any)._flushPeerState()
      const restarted = new BuyerProxy({ port: 0, dataDir: dir, node: { router: null } as any, now: clock.now })
      await (restarted as any)._hydratePeersFromStateFile()
      assert.ok(sellerHealthOf(restarted, cheap, clock.now()).failures > failures, `its failures stay and this one counts: ${stream}`)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an answer is kept from a seller tried early or in its turn, whichever line names its event or its group of lines', async () => {
  const created = 'data: {"type":"response.created","response":{"output":[]}}\n\n'
  const ok = 'data: {"response":{"output":[{"type":"message","content":[{"type":"output_text","text":"ok"}]}]}}\ndata: {}\n'
  const end = 'data: {"response":{"status":"completed","output":[],"usage":{"input_tokens":150,"output_tokens":10,"total_tokens":160}}}\n'
  const responses = ['openai-responses', '/v1/responses', { input: 'Hi' }] as const
  const messages = ['anthropic-messages', '/v1/messages', { messages: [{ role: 'user', content: 'Hi' }], max_tokens: 10 }] as const
  const dir = await mkdtemp(join(tmpdir(), 'antseed-lines-'))
  try {
    for (const [[protocol, path, body], stream, clean, early] of ([
      [responses, `${created}${ok}event: response.completed\n\n`, true],
      [responses, `${created}${ok}event: response.incomplete\n\n`, true],
      ...['{"type":"response.output_text.done","text":"hi"}', '{"type":"response.refusal.done","refusal":"No."}', '{"type":"response.content_part.done","part":{"type":"output_text","text":"hi"}}'].flatMap((done) => [
        [responses, `${created}event: response.completed\ndata: ${done}\n${end}\n`, true] as const,
        [responses, `${created}data: ${done}\n${end}event: response.completed\n\n`, true] as const,
        [responses, `${created}data: ${done}\n\nevent: response.completed\n${end}\n`, true] as const,
      ]),
      // Delivered, but of a type this does not know: whether it held text is not guessed for the seller's record.
      [responses, `${created}event: response.completed\ndata: {"type":"vendor.delta","text":"hi"}\n${end}\n`, false],
      [responses, `${created}event: response.in_progress\ndata: {"response":{"output":[{"type":"message","content":[{"type":"output_text","text":"ok"}]}]}}\nevent: response.completed\n\n`, true],
      [messages, 'event: ping\ndata: {"delta":{"type":"text_delta","text":"hi"}}\nevent: content_block_delta\n\nevent: message_stop\ndata: {}\n\n', true],
      [messages, 'event: ping\ndata: {"delta":\ndata: {"type":"text_delta","text":"hi"}}\nevent: content_block_delta\n\nevent: message_stop\ndata: {}\n\n', true],
      [messages, 'event: content_block_delta\ndata: {"delta":{"type":"text_delta","text":"hi"}}\nevent: message_stop\ndata: {}\n\n', true],
    ] as const).flatMap(([client, stream, clean]) => [true, false].map((early) => [client, stream, clean, early] as const))) {
      const { clock, proxy, cheap, pricier, attempts, goDown } = makeRestartingSeller()
      if (early) await goDown()
      clock.advance(10_000)
      for (const peer of [cheap, pricier]) peer.providerServiceApiProtocols = { openai: { services: { 'gpt-5': [protocol] } } }
      const routed: boolean[] = []
      ;(proxy as any)._node.router.onResult = (_peer: PeerInfo, result: { success: boolean }) => { routed.push(result.success) }
      const answering = streamingSellers(attempts, () => stream)
      ;(proxy as any)._node.sendRequestStream = async (peer: PeerInfo, request: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
        if (peer.peerId === cheap.peerId) return answering(peer, request, callbacks)
        attempts.push(peer.peerId)
        return jsonResponse(request.requestId, 503, { error: { message: 'busy' } })
      }
      attempts.length = 0
      const res = await invokeProxy(proxy, makeProxyRequest({ path, body: { model: 'gpt-5', stream: true, ...outputLimit(path), ...body } }))
      assert.deepEqual([res.statusCode, res.body, attempts], [200, stream, [cheap.peerId]], stream)
      if (!clean) continue
      assert.deepEqual(routed, [true], stream)
      Object.assign(proxy as any, { _stateDir: dir, _stateFile: join(dir, 'buyer.state.json') })
      ;(proxy as any)._queuePeerStateWrite()
      await (proxy as any)._flushPeerState()
      const restarted = new BuyerProxy({ port: 0, dataDir: dir, node: { router: null } as any, now: clock.now })
      await (restarted as any)._hydratePeersFromStateFile()
      assert.equal(sellerHealthOf(restarted, cheap, clock.now()).failures, 0, stream)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an answer only the translation of an early request leaves empty is no result for the router, and a failed one is a failure', async () => {
  const output = [{ type: 'web_search_call', id: 'ws_1', status: 'completed' }]
  const reply = (status: string) => ({ id: 'resp_1', object: 'response', model: 'gpt-5', status, output, usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 }, ...(status === 'failed' ? { error: { code: 'server_error', message: 'backend failed' } } : {}) })
  for (const how of ['buffered', 'buffered for a client that streams', 'streamed'] as const) {
    for (const status of ['completed', 'failed', 'cancelled'] as const) {
      if (how === 'streamed' && status === 'cancelled') continue
      const name = `${how}, ${status}`
      const { clock, proxy, cheap, pricier, attempts, goDown } = makeRestartingSeller('openai-responses', wholeResponses)
      await goDown()
      clock.advance(10_000)
      const router = await localPlugin.createRouter({})
      for (let i = 0; i < 3; i += 1) router.onResult(cheap, { success: false, latencyMs: 50, tokens: 0 })
      const metrics = () => (router as any)._metrics.getMetrics(cheap.peerId) as { failureStreak: number; totalAttempts: number; cooldownUntil?: number }
      ;(proxy as any)._node.router.onResult = (peer: PeerInfo, result: { success: boolean; latencyMs: number; tokens: number }) => router.onResult(peer, result)
      const respond = (peer: PeerInfo, requestId: string) => {
        attempts.push(peer.peerId)
        return jsonResponse(requestId, 200, peer.peerId === cheap.peerId ? reply(status) : wholeResponses)
      }
      const stream = Buffer.from([{ type: 'response.output_item.added', output_index: 0, item: output[0] }, { type: `response.${status}`, response: reply(status) }].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''))
      ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, { requestId }: SerializedHttpRequest) => respond(peer, requestId)
      ;(proxy as any)._node.sendRequestStream = async (peer: PeerInfo, { requestId }: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
        const whole = respond(peer, requestId)
        if (how !== 'streamed' || peer.peerId !== cheap.peerId) return whole
        const start = { requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: Buffer.alloc(0) }
        callbacks.onResponseStart?.(start, { streaming: true })
        callbacks.onResponseChunk?.({ requestId, data: stream, done: true })
        return { ...start, body: stream }
      }
      const [before, routerBefore] = [sellerHealthOf(proxy, cheap, clock.now()), metrics()]
      assert.ok(routerBefore.failureStreak === 3 && routerBefore.cooldownUntil)
      attempts.length = 0
      const res = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-5', max_tokens: 400, messages: [], ...(how === 'buffered' ? {} : { stream: true }) } }))
      assert.deepEqual([res.statusCode, attempts], [200, [cheap.peerId, pricier.peerId]], name)
      const after = sellerHealthOf(proxy, cheap, clock.now())
      assert.equal(after.successes, before.successes, name)
      if (status === 'completed') {
        assert.equal(after.failures, before.failures, name)
        assert.deepEqual(metrics(), routerBefore, name)
      } else {
        assert.ok(Math.abs(after.failures - before.failures - 1) < 1e-9, `${name}: ${after.failures - before.failures}`)
        assert.equal(metrics().failureStreak, 4, name)
        assert.ok(metrics().cooldownUntil! > routerBefore.cooldownUntil!, name)
      }
    }
  }
  // Asked in its usual turn, the seller has served the request, as before.
  for (const stream of [false, true]) {
    const { proxy, cheap, attempts } = makeRestartingSeller('openai-responses', reply('completed'))
    const routed: boolean[] = []
    ;(proxy as any)._node.router.onResult = (_peer: PeerInfo, result: { success: boolean }) => { routed.push(result.success) }
    ;(proxy as any)._node.sendRequestStream = (proxy as any)._node.sendRequest
    assert.equal((await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-5', max_tokens: 400, messages: [], ...(stream ? { stream } : {}) } }))).statusCode, 200)
    assert.deepEqual([attempts, routed], [[cheap.peerId], [true]])
  }
})

test('a request moves on when only a hosted tool call came from a seller tried early, which is neither forgiven nor blamed', async () => {
  const hosted = { id: 'resp_1', object: 'response', model: 'gpt-5', status: 'completed', output: [{ type: 'web_search_call', id: 'ws_1', status: 'completed' }], usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } }
  const stream = Buffer.from([
    { type: 'response.created', response: { ...hosted, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: hosted.output[0] },
    { type: 'response.completed', response: hosted },
  ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''))
  for (const streamed of [false, true]) {
    for (const [usualStatus, price, shouldRetry] of [[200, 1, undefined], [503, 1, 'false'], [503, 0, undefined]] as const) {
      const { clock, proxy, cheap, pricier, attempts, goDown } = makeRestartingSeller('openai-responses', wholeResponses)
      const pricing = { inputUsdPerMillion: price, outputUsdPerMillion: price }
      cheap.providerPricing = { openai: { defaults: pricing, services: { 'gpt-5': pricing } } }
      await goDown()
      clock.advance(10_000)
      const respond = (peer: PeerInfo, requestId: string) => {
        attempts.push(peer.peerId)
        if (peer.peerId === cheap.peerId) return jsonResponse(requestId, 200, hosted)
        return usualStatus === 200 ? jsonResponse(requestId, 200, wholeResponses) : jsonResponse(requestId, usualStatus, { error: { message: 'usual busy' } })
      }
      ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, { requestId }: SerializedHttpRequest) => respond(peer, requestId)
      ;(proxy as any)._node.sendRequestStream = async (peer: PeerInfo, { requestId }: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
        const whole = respond(peer, requestId)
        if (peer.peerId !== cheap.peerId) return whole
        const start = { requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: Buffer.alloc(0) }
        callbacks.onResponseStart?.(start, { streaming: true })
        callbacks.onResponseChunk?.({ requestId, data: stream, done: false })
        callbacks.onResponseChunk?.({ requestId, data: Buffer.alloc(0), done: true })
        return { ...start, body: stream }
      }
      const name = `${streamed ? 'streamed' : 'buffered'}, at price ${price}, then a ${usualStatus}`
      const before = sellerHealthOf(proxy, cheap, clock.now())
      const forgivable = (): number => (proxy as any)._outages.forgivable(cheap.peerId, (proxy as any)._healthServiceKey('gpt-5'), clock.now())
      const forgivableBefore = forgivable()
      assert.ok(forgivableBefore > 0, name)
      attempts.length = 0
      const res = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-5', max_tokens: 400, messages: [], ...(streamed ? { stream: true } : {}) } }))
      assert.deepEqual(attempts, [cheap.peerId, pricier.peerId], name)
      assert.deepEqual([res.statusCode, res.headers['x-should-retry']], [usualStatus, shouldRetry], name)
      assert.match(res.body, usualStatus === 200 ? /"ok"/ : /usual busy/, name)
      const after = sellerHealthOf(proxy, cheap, clock.now())
      assert.deepEqual([after.failures, after.successes, forgivable()], [before.failures, before.successes, forgivableBefore], name)
    }
  }
})

test('when only the seller tried early passes a required check, its failure does not hide that the others did not', async () => {
  const billed = Buffer.from(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 1 } }))
  for (const [name, statusCode, body, shouldRetry] of [
    ['a 502', 502, Buffer.from('{"error":{"message":"early failed"}}'), undefined],
    ['a 200 with no body', 200, Buffer.alloc(0), undefined],
    ['an empty answer that costs something', 200, billed, 'false'],
  ] as const) {
    const { clock, proxy, cheap, attempts, goDown } = makeRestartingSeller()
    await goDown()
    clock.advance(10_000)
    ;(proxy as any)._verifier = { require: true, prefer: ['antseed-verifier'] }
    ;(proxy as any)._verifyPeer = async (peer: PeerInfo) => (peer.peerId === cheap.peerId ? { ok: true, verified: true } : { ok: false, reason: 'no attestation' })
    ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, { requestId }: SerializedHttpRequest) => {
      attempts.push(peer.peerId)
      return { ...jsonResponse(requestId, statusCode, {}), body }
    }
    attempts.length = 0
    const res = await invokeProxy(proxy, modelRequest())
    assert.deepEqual(attempts, [cheap.peerId], name)
    assert.deepEqual([res.statusCode, res.headers['x-should-retry']], [502, shouldRetry], name)
    assert.match(res.body, /peer_verification_failed.*no attestation/, name)
  }
})

test('a request is not repeated by the client after a seller tried early sent some of its answer', async () => {
  for (const sent of ['data: {"type":"response.in_progress","response":{}}\n\n', '']) {
    const { clock, proxy, cheap, attempts, pricier, goDown } = makeRestartingSeller('openai-responses', wholeResponses)
    await goDown()
    clock.advance(10_000)
    ;(proxy as any)._node.sendRequestStream = async (peer: PeerInfo, { requestId }: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
      attempts.push(peer.peerId)
      if (peer.peerId !== cheap.peerId) return jsonResponse(requestId, 409, { error: { message: 'busy' } })
      callbacks.onResponseStart?.({ requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: Buffer.alloc(0) }, { streaming: true })
      callbacks.onResponseChunk?.({ requestId, data: Buffer.from(sent), done: false })
      throw new Error('socket hang up')
    }
    attempts.length = 0
    const res = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-5', max_tokens: 400, stream: true, messages: [] } }))
    assert.deepEqual(attempts, [cheap.peerId, pricier.peerId])
    assert.deepEqual([res.statusCode, res.headers['x-should-retry']], [409, sent ? 'false' : undefined])
  }
})

test('a request that brings its own payment does not try a cooling seller early', async () => {
  const { clock, pricier, send, goDown } = makeRestartingSeller()
  await goDown()
  clock.advance(10_000)
  assert.deepEqual(await send(makeProxyRequest({ headers: { 'x-antseed-spending-auth': 'signed' }, body: { model: 'gpt-5', messages: [] } })), [pricier.peerId])
})

test('a seller that hung before failing waits out its cooldown', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const { clock, cheap, pricier, state, send, goDown, proxy } = makeRestartingSeller()
  state.whileFailing = () => { t.mock.timers.setTime(Date.now() + 30_000) }
  await goDown()
  state.down = false
  clock.advance(29_000)
  assert.ok(healthOf(proxy, cheap)?.cooldownUntil > clock.now())
  assert.deepEqual(await send(), [pricier.peerId])
})

test('quick failures after a hang bring no early request, also when the hang did not set the seller aside', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const { clock, cheap, pricier, state, send, goDown, proxy } = makeRestartingSeller()
  let failures = 0
  state.whileFailing = () => { if (++failures === 1) t.mock.timers.setTime(Date.now() + 30_000) }
  await goDown()
  state.down = false
  clock.advance(29_000)
  assert.ok(healthOf(proxy, cheap)?.cooldownUntil > clock.now())
  assert.deepEqual(await send(), [pricier.peerId])
})

test('an answer after an outage takes back no failure of a request that hung', async () => {
  const { clock, proxy, cheap, send, ask } = makeRestartingSeller()
  await send()
  await ask(cheap)
  const dispatch = (proxy as any)._dispatchToPeer.bind(proxy)
  let hangs = true
  ;(proxy as any)._dispatchToPeer = async (...args: unknown[]) => hangs && (args[2] as PeerInfo).peerId === cheap.peerId
    ? { done: false, statusCode: 502, responseHeaders: {}, responseBody: Buffer.alloc(0), errorMessage: 'no answer within 60s', timedOut: true }
    : dispatch(...args)
  await send()
  assert.ok(sellerHealthOf(proxy, cheap, clock.now()).failures > 0.4, 'moved on to the other seller')
  await ask(cheap)
  assert.ok(sellerHealthOf(proxy, cheap, clock.now()).failures > 0.9, 'asked by name')
  hangs = false
  ;(proxy as any)._outages.setAside(cheap.peerId, 3, clock.now())
  await ask(cheap)
  assert.ok(sellerHealthOf(proxy, cheap, clock.now()).failures > 0.9)
})

test('a turn with a prompt cache to lose, or one that needs a new channel, does not try a cooling seller early', async () => {
  const { clock, proxy, cheap, pricier, send, goDown } = makeRestartingSeller()
  await goDown()
  clock.advance(10_000)
  const body = { model: 'gpt-5', max_tokens: 400, messages: [] }
  assert.deepEqual(await send(makeProxyRequest({ headers: { 'x-antseed-prefer-peer': pricier.peerId }, body })), [pricier.peerId])
  assert.deepEqual(await send(makeProxyRequest({ body: { ...body, prompt_cache_key: 'cache-1' } })), [pricier.peerId])
  const channels: Array<Record<string, unknown>> = [{ peerId: pricier.peerId }]
  const live = { peerId: cheap.peerId, channelKind: 'paid', live: true, reserveCeiling: '1000000', cumulativeSigned: '990000', unsignedSpend: '0' }
  ;(proxy as any)._node.getActiveBuyerChannels = () => channels
  assert.deepEqual(await send(), [pricier.peerId])
  channels.push({ peerId: cheap.peerId, channelKind: 'one_off' })
  assert.deepEqual(await send(), [pricier.peerId], 'a channel that pays for one request is not an open one')
  channels.push({ ...live, live: false, reserveCeiling: null })
  assert.deepEqual(await send(), [pricier.peerId], 'nor is an old one the buyer moved on from')
  channels.push({ ...live, cumulativeSigned: '1000000', unsignedSpend: '0' })
  assert.deepEqual(await send(), [pricier.peerId], 'nor one that is used up')
  channels.push({ ...live, reserveCeiling: '2000000', confirmedReserve: '1000000', cumulativeSigned: '1000000', unsignedSpend: '0' })
  assert.deepEqual(await send(), [pricier.peerId], 'nor one that is used up until its top-up arrives')
  channels.push(live)
  assert.deepEqual(await send(), [cheap.peerId, pricier.peerId])
})

test('a request that may cost more than is left on the open channel leaves it open for smaller ones', async () => {
  const { clock, proxy, cheap, pricier, attempts, goDown } = makeRestartingSeller()
  await goDown()
  clock.advance(10_000)
  // Like a seller with `reserveEstimateOverdraftUsdc`: it refuses a request that may cost more than is left, and closes the channel.
  const channel = { peerId: cheap.peerId, channelKind: 'paid', live: true, reserveCeiling: '10000', cumulativeSigned: '4000', unsignedSpend: '0' }
  let opened = 0
  ;(proxy as any)._node.getActiveBuyerChannels = () => [channel]
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    attempts.push(peer.peerId)
    const maxCost = estimateTokensFromBytes(request.body) + 2 * JSON.parse(Buffer.from(request.body).toString()).max_tokens
    if (peer.peerId === cheap.peerId && maxCost > Number(channel.reserveCeiling) - Number(channel.cumulativeSigned)) {
      channel.live = false
      return jsonResponse(request.requestId, 402, { error: 'payment_required', code: 'channel_exhausted' })
    }
    if (peer.peerId === cheap.peerId && !channel.live) opened += 1
    return jsonResponse(request.requestId, 200, answer())
  }
  const ask = async (body: Record<string, unknown>): Promise<string[]> => {
    attempts.length = 0
    assert.equal((await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-5', messages: [], ...body } }))).statusCode, 200)
    return [...attempts]
  }
  // $1 and $2 per million tokens, and 6,000 base units left.
  assert.deepEqual(await ask({ max_tokens: 4_000 }), [pricier.peerId], 'its output may cost 8,000')
  assert.deepEqual(await ask({ max_tokens: 10, messages: [{ role: 'user', content: 'word '.repeat(9_000) }] }), [pricier.peerId], 'its prompt costs about 9,000')
  assert.equal(channel.live, true)
  assert.deepEqual(await ask({ max_tokens: 1_000 }), [cheap.peerId])
  assert.deepEqual([channel.live, opened], [true, 0])
})

/** A seller's own request handling on an open channel with `left` base units, all it has served being signed for. */
async function makeAdmittingSeller(protocol: ServiceApiProtocol, answerBody: unknown): Promise<(request: SerializedHttpRequest, left: number) => Promise<{ statusCode: number; closed: boolean }>> {
  const load = (path: string): Promise<any> => import(new URL(path, import.meta.resolve('@antseed/node')).href)
  const [{ SellerRequestHandler }, { identityFromPrivateKeyHex }, { decodeFrame }, codec, { MessageType }, { VerificationMux }] = await Promise.all([
    './seller-request-handler.js', './p2p/identity.js', './p2p/message-protocol.js', './proxy/request-codec.js', './types/protocol.js', './verification/index.js',
  ].map(load))
  return async (request, left) => {
    const spent = 10_000n
    const reserve = spent + BigInt(left)
    let closed = false
    const handler = new SellerRequestHandler({
      identity: identityFromPrivateKeyHex('11'.repeat(32)),
      providers: [{
        name: 'openai',
        services: ['gpt-5'],
        serviceApiProtocols: { 'gpt-5': [protocol] },
        pricing: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } },
        maxConcurrency: 1,
        handleRequest: async ({ requestId }: { requestId: string }) => jsonResponse(requestId, 200, answerBody),
        getCapacity: () => ({ current: 0, max: 1 }),
      }],
      sellerPaymentManager: {
        hasSession: () => true, hasClosingChannel: () => false, getChannelByPeer: () => ({ sessionId: `0x${'ab'.repeat(32)}`, authMax: '0' }),
        waitForPendingAuths: async () => {}, getAcceptedCumulative: () => spent, getCumulativeSpend: () => spent,
        getEffectiveReserveMax: () => reserve, getReserveMax: () => reserve, refreshReserveMaxFromChain: async () => reserve,
        isChannelBlocked: () => false, beginBillableRequest: () => {}, endBillableRequest: () => {}, recordSpend: () => {},
        isTopUpRunning: () => false, isTopUpPendingFor: () => false, askAfterRestart: () => false, waitForTopUp: async () => false,
        getPaymentRequirements: () => ({ minBudgetPerRequest: '0', suggestedAmount: '0' }),
        closeSessionWhenIdle: async () => { closed = true },
      },
      sessionTracker: null, channelsClient: {}, announcer: null, emit: () => false, sellerBuyerLimiter: null, reserveEstimateOverdraftUsdc: 0n,
    })
    const sent: Uint8Array[] = []
    const conn = { send: (raw: Uint8Array) => { sent.push(raw) }, hasRemoteCapability: () => false }
    const { mux } = handler.handleConnection(conn, '22'.repeat(20), { sendNeedAuth: () => {}, sendPaymentRequired: () => {} }, new VerificationMux(conn))
    await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: codec.encodeHttpRequest(request) })
    const reply = sent.map((raw) => decodeFrame(raw).message).find((message: { type: number }) => message.type === MessageType.HttpResponse)
    return { statusCode: codec.decodeHttpResponse(reply.payload).statusCode, closed }
  }
}

for (const [protocol, body] of [
  ['openai-chat-completions', answer()],
  ['anthropic-messages', { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }],
  ['openai-responses', wholeResponses],
] as Array<[ServiceApiProtocol, unknown]>) {
  test(`a chat request goes early to a seller of ${protocol} only when that seller serves it from the open channel`, async () => {
    for (const limits of [{ max_tokens: 100 }, { max_tokens: 100, max_completion_tokens: 2_048 }]) {
      const { clock, proxy, cheap, attempts, goDown } = makeRestartingSeller(protocol, body)
      const usual = (proxy as any)._node.sendRequest
      await goDown()
      clock.advance(10_000)
      const admit = await makeAdmittingSeller(protocol, body)
      const channel = { peerId: cheap.peerId, live: true, reserveCeiling: '0', cumulativeSigned: '10000', unsignedSpend: '0' }
      ;(proxy as any)._node.getActiveBuyerChannels = () => [channel]
      let left = 0
      let admitted: { statusCode: number; closed: boolean } | null = null
      let early: SerializedHttpRequest | null = null
      ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
        if (peer.peerId !== cheap.peerId) return usual(peer, request)
        early = request
        admitted = await admit(request, left)
        return jsonResponse(request.requestId, admitted.statusCode, body)
      }
      // Below what it may cost, the early try is left to the next request.
      for (left = 100; left <= 6_000 && admitted === null; left += 10) {
        channel.reserveCeiling = String(10_000 + left)
        attempts.length = 0
        const res = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-5', messages: [{ role: 'user', content: 'Hi' }], ...limits } }))
        assert.equal(res.statusCode, 200)
      }
      assert.deepEqual(admitted, { statusCode: 200, closed: false }, `${JSON.stringify(limits)}, ${left} left`)
      // The seller does refuse one that does not fit, and closes the channel: the check above is a real one.
      assert.deepEqual(await admit(early!, 100), { statusCode: 402, closed: true })
    }
  })
}

test('a payment that uses up the open channel during the attestation check leaves the early try to a later request', async () => {
  // At the second price a request costs nothing once rounded, but the seller still closes a channel that is used up.
  for (const [price, signedMeanwhile] of [[1, '11900'], [0.001, '12000']] as const) {
    const { clock, proxy, cheap, pricier, send, goDown } = makeRestartingSeller()
    const pricing = { inputUsdPerMillion: price, outputUsdPerMillion: price }
    cheap.providerPricing = { openai: { defaults: pricing, services: { 'gpt-5': pricing } } }
    await goDown()
    clock.advance(10_000)
    const channel = { peerId: cheap.peerId, live: true, reserveCeiling: '12000', cumulativeSigned: '10000', unsignedSpend: '0' }
    ;(proxy as any)._node.getActiveBuyerChannels = () => [{ ...channel }]
    ;(proxy as any)._verifier = { require: false, prefer: ['antseed-verifier'] }
    let concurrent: string = signedMeanwhile
    ;(proxy as any)._verifyPeer = async (peer: PeerInfo) => {
      if (peer.peerId === cheap.peerId) channel.cumulativeSigned = concurrent
      return { ok: true, verified: false }
    }
    ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
      sentTo.push(peer.peerId)
      return jsonResponse(request.requestId, 200, answer())
    }
    const sentTo: string[] = []
    const request = () => makeProxyRequest({ body: { model: 'gpt-5', messages: [{ role: 'user', content: 'Hi' }], max_tokens: 100 } })
    await send(request())
    assert.deepEqual(sentTo.splice(0), [pricier.peerId], 'it may cost more than is left')
    concurrent = '10000'
    channel.cumulativeSigned = '10000'
    await send(request())
    assert.deepEqual(sentTo, [cheap.peerId])
  }
})

test('a seller is not tried early on a channel that its unsigned answers, or a request still running, may use up', async () => {
  const { clock, proxy, cheap, attempts, goDown } = makeRestartingSeller()
  const usual = (proxy as any)._node.sendRequest
  await goDown()
  clock.advance(10_000)
  const admit = await makeAdmittingSeller('openai-chat-completions', answer())
  // The seller has served 10,000 and has this much left.
  let left = 150
  let channel: { cumulativeSigned: string; unsignedSpend: string | null } = { cumulativeSigned: '9000', unsignedSpend: '1000' }
  ;(proxy as any)._node.getActiveBuyerChannels = () => [{ peerId: cheap.peerId, live: true, reserveCeiling: String(10_000 + left), ...channel }]
  const admitted: unknown[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    if (peer.peerId !== cheap.peerId) return usual(peer, request)
    const verdict = await admit(request, left)
    admitted.push(verdict)
    return jsonResponse(request.requestId, verdict.statusCode, answer())
  }
  const ask = async (): Promise<unknown[]> => {
    attempts.length = 0
    admitted.length = 0
    assert.equal((await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-5', messages: [{ role: 'user', content: 'Hi' }], max_tokens: 100 } }))).statusCode, 200)
    return [...admitted]
  }
  assert.deepEqual(await ask(), [], 'it would be refused, and the channel closed')
  left = 6_000
  channel = { cumulativeSigned: '10000', unsignedSpend: null }
  assert.deepEqual(await ask(), [], 'what the running request costs is not known')
  channel = { cumulativeSigned: '9000', unsignedSpend: '1000' }
  assert.deepEqual(await ask(), [{ statusCode: 200, closed: false }])
})

test('a client error that another seller does not give is a failure, but none of an outage', async () => {
  const { clock, proxy, cheap, pricier, attempts } = makeRestartingSeller()
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, { requestId }: SerializedHttpRequest) => {
    attempts.push(peer.peerId)
    return peer.peerId === cheap.peerId ? jsonResponse(requestId, 400, { error: { message: 'bad request' } }) : jsonResponse(requestId, 200, answer())
  }
  assert.equal((await invokeProxy(proxy, modelRequest())).statusCode, 200)
  assert.deepEqual(attempts, [cheap.peerId, pricier.peerId])
  assert.equal(sellerHealthOf(proxy, cheap, clock.now()).failures, 1)
  // Should the seller go down now, an answer takes back that outage's failures, not this one.
  ;(proxy as any)._outages.setAside(cheap.peerId, 3, clock.now())
  assert.equal((proxy as any)._outages.forgivable(cheap.peerId, (proxy as any)._healthServiceKey('gpt-5'), clock.now()), 0)
})

test('a seller is not tried early on a channel that is used up by answers an older seller bills higher', async () => {
  const { BuyerPaymentManager } = await import('@antseed/node')
  for (const [olderSellerCostUsdc, early] of [[undefined, true], [1_000n, false]] as const) {
    const { clock, proxy, cheap, pricier, attempts, goDown } = makeRestartingSeller()
    await goDown()
    clock.advance(10_000)
    const ledger = new Map([['answered', { costUsdc: 100n, ...(olderSellerCostUsdc ? { olderSellerCostUsdc } : {}) }]])
    const unsigned = (BuyerPaymentManager.prototype as any).getUnsignedSpend.call({
      _inFlightPaidRequests: new Map(), _requestLedgers: new Map([[cheap.peerId, ledger]]), getVerifiedCost: () => 0n, getCumulativeAmount: () => 0n,
    }, cheap.peerId)
    // 1,000 are left after the lower cost, 100 after the higher one; the request may cost a little over 200.
    ;(proxy as any)._node.getActiveBuyerChannels = () => [{ peerId: cheap.peerId, live: true, reserveCeiling: '1100', cumulativeSigned: '0', unsignedSpend: String(unsigned) }]
    attempts.length = 0
    assert.equal((await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-5', max_tokens: 100, messages: [] } }))).statusCode, 200)
    assert.equal(attempts[0], (early ? cheap : pricier).peerId)
  }
})

test('only an answer takes back the failures of an outage, also when the seller was asked by name or last', async () => {
  const sse = (...events: unknown[]) => events.map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join('')
  const ping = { type: 'ping' }
  const chat = (delta: object, finish_reason: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason }] })
  const empty = JSON.stringify({ choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'stop' }] })
  const search = { type: 'web_search_call', id: 'ws_1', status: 'completed' }
  const searched = { id: 'resp_1', object: 'response', model: 'gpt-5', status: 'completed', output: [search] }
  // `translated`: a Responses seller, for a client of chat completions.
  const cases: Array<{ name: string; type?: string; body: string; buffered?: boolean; translated?: boolean; forgives: boolean }> = [
    { name: 'a ping and the end', body: sse(ping, '[DONE]'), forgives: false },
    { name: 'an empty stream', body: sse(chat({ role: 'assistant' }), chat({}, 'stop'), '[DONE]'), forgives: false },
    { name: 'an empty answer that was not streamed', type: 'application/json', body: empty, forgives: false },
    { name: 'an empty answer', type: 'application/json', body: empty, buffered: true, forgives: false },
    { name: 'no body', type: 'application/json', body: '', buffered: true, forgives: false },
    { name: 'text', body: sse(ping, chat({ content: 'hi' }, 'stop'), '[DONE]'), forgives: true },
    { name: 'text in an event that is cut off', body: sse(chat({ content: 'hi' }, 'stop')).trim(), forgives: false },
    { name: 'text of an unknown format', body: 'event: token\ndata: hello\n\n', forgives: true },
    { name: 'an answer', type: 'application/json', body: JSON.stringify(answer()), buffered: true, forgives: true },
    { name: 'an answer that was not streamed, of no stated type', type: '', body: JSON.stringify(answer()), forgives: true },
    { name: 'a stream the client\'s format can\'t carry', body: sse({ type: 'response.output_item.added', output_index: 0, item: search }, { type: 'response.completed', response: searched }), translated: true, forgives: true },
    { name: 'an answer the client\'s format can\'t carry', type: 'application/json', body: JSON.stringify(searched), buffered: true, translated: true, forgives: true },
  ]
  for (const { name, type = 'text/event-stream', body, buffered = false, translated = false, forgives } of cases) {
    for (const pinned of [true, false]) {
      const label = `${name}, ${pinned ? 'by name' : 'last'}`
      const { clock, proxy, cheap, pricier, attempts, goDown } = translated ? makeRestartingSeller('openai-responses', wholeResponses) : makeRestartingSeller()
      await goDown()
      const respond = (peer: PeerInfo, requestId: string) => {
        attempts.push(peer.peerId)
        return peer.peerId === cheap.peerId
          ? { requestId, statusCode: 200, headers: type ? { 'content-type': type } : {} as Record<string, string>, body: Buffer.from(body) }
          : jsonResponse(requestId, 503, { error: { message: 'busy' } })
      }
      ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, { requestId }: SerializedHttpRequest) => respond(peer, requestId)
      ;(proxy as any)._node.sendRequestStream = async (peer: PeerInfo, { requestId }: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
        const whole = respond(peer, requestId)
        if (peer.peerId !== cheap.peerId) return whole
        callbacks.onResponseStart?.({ ...whole, body: Buffer.alloc(0) }, { streaming: true })
        callbacks.onResponseChunk?.({ requestId, data: whole.body, done: false })
        callbacks.onResponseChunk?.({ requestId, data: Buffer.alloc(0), done: true })
        return whole
      }
      const forgivable = (): number => (proxy as any)._outages.forgivable(cheap.peerId, (proxy as any)._healthServiceKey('gpt-5'), clock.now())
      const [failures, outage] = [sellerHealthOf(proxy, cheap, clock.now()).failures, forgivable()]
      assert.ok(outage > 2.9, label)
      attempts.length = 0
      const res = await invokeProxy(proxy, makeProxyRequest({
        ...(pinned ? { headers: { 'x-antseed-pin-peer': cheap.peerId } } : {}), body: { model: 'gpt-5', messages: [], ...(buffered ? {} : { stream: true }) },
      }))
      assert.equal(res.statusCode, 200, label)
      assert.deepEqual(attempts, pinned ? [cheap.peerId] : [pricier.peerId, cheap.peerId], label)
      const taken = failures - sellerHealthOf(proxy, cheap, clock.now()).failures
      if (forgives) assert.ok(Math.abs(taken - outage) < 1e-9 && forgivable() === 0, `${label}: ${taken} taken back`)
      else assert.ok(taken <= 0 && forgivable() === outage, `${label}: ${taken} taken back`)
    }
  }
})

test('a request is not repeated by the client after a seller tried early charged for an empty answer', async () => {
  const empty = Buffer.from(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 1 } }))
  for (const [name, body, shouldRetry] of [['billed', empty, 'false'], ['no body, so nothing to bill', Buffer.alloc(0), undefined]] as const) {
    const { clock, proxy, cheap, pricier, attempts, goDown } = makeRestartingSeller()
    await goDown()
    clock.advance(10_000)
    ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
      attempts.push(peer.peerId)
      return peer.peerId === cheap.peerId
        ? { ...jsonResponse(request.requestId, 200, {}), body }
        : jsonResponse(request.requestId, 503, { error: { message: 'busy' } })
    }
    attempts.length = 0
    const res = await invokeProxy(proxy, modelRequest())
    assert.deepEqual(attempts, [cheap.peerId, pricier.peerId], name)
    assert.deepEqual([res.statusCode, res.headers['x-should-retry']], [503, shouldRetry], name)
  }
})

test('a request is not repeated by the client after a seller asked in its turn charged for an empty answer', async () => {
  const empty = { choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 1 } }
  for (const [name, price, usualStatus, shouldRetry] of [['paid', 1, 503, 'false'], ['free', 0, 503, undefined], ['paid, then an answer', 1, 200, undefined]] as const) {
    const { proxy, cheap, pricier, attempts } = makeRestartingSeller()
    const pricing = { inputUsdPerMillion: price, outputUsdPerMillion: price }
    cheap.providerPricing = { openai: { defaults: pricing, services: { 'gpt-5': pricing } } }
    ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, { requestId }: SerializedHttpRequest) => {
      attempts.push(peer.peerId)
      if (peer.peerId === cheap.peerId) return jsonResponse(requestId, 200, empty)
      return usualStatus === 200 ? jsonResponse(requestId, 200, answer()) : jsonResponse(requestId, usualStatus, { error: { message: 'busy' } })
    }
    const res = await invokeProxy(proxy, modelRequest())
    assert.deepEqual(attempts, [cheap.peerId, pricier.peerId], name)
    assert.deepEqual([res.statusCode, res.headers['x-should-retry']], [usualStatus, shouldRetry], name)
  }
})

test('a request may be repeated by the client after a seller tried early streamed an empty answer that costs nothing', async () => {
  const event = (type: string, response: object) => Buffer.from(`data: ${JSON.stringify({ type, response: { id: 'resp_1', output: [], usage: { input_tokens: 20, output_tokens: 1, total_tokens: 21 }, ...response } })}\n\n`)
  const empty = event('response.completed', { status: 'completed' })
  const failed = event('response.failed', { status: 'failed', error: { code: 'server_error', message: 'backend failed' } })
  const covered = { 'x-antseed-free-tier': 'covered' }
  const none = Buffer.alloc(0)
  type Case = { name: string; opening?: Buffer; data: Buffer; headers?: Record<string, string>; price?: number; shouldRetry: string | undefined }
  const cases: Case[] = [
    { name: 'covered by a free allowance', data: empty, headers: covered, shouldRetry: undefined },
    { name: 'covered, all in the opening frame', opening: empty, data: none, headers: covered, shouldRetry: undefined },
    { name: 'free', data: empty, price: 0, shouldRetry: undefined },
    { name: 'a price that rounds to nothing', data: empty, price: 0.001, shouldRetry: undefined },
    { name: 'no bytes', data: none, shouldRetry: undefined },
    { name: 'paid', data: empty, shouldRetry: 'false' },
    { name: 'paid, all in the opening frame', opening: empty, data: none, shouldRetry: 'false' },
    { name: 'an error, whose cost is unknown', data: failed, headers: covered, shouldRetry: 'false' },
  ]
  for (const { name, opening = none, data, headers = {}, price, shouldRetry } of cases) {
    for (const streamedError of [false, true]) {
      const { clock, proxy, cheap, pricier, attempts, goDown } = makeRestartingSeller('openai-responses', wholeResponses)
      if (price !== undefined) {
        const pricing = { inputUsdPerMillion: price, outputUsdPerMillion: price }
        cheap.providerPricing = { openai: { defaults: pricing, services: { 'gpt-5': pricing } } }
      }
      await goDown()
      clock.advance(10_000)
      ;(proxy as any)._node.sendRequestStream = async (peer: PeerInfo, { requestId }: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
        attempts.push(peer.peerId)
        const early = peer.peerId === cheap.peerId
        const busy = jsonResponse(requestId, 503, { error: { message: 'usual busy' } })
        if (!early && !streamedError) return busy
        const start = { requestId, statusCode: early ? 200 : 503, headers: { 'content-type': 'text/event-stream', ...(early ? headers : {}) }, body: early ? opening : none }
        const rest = early ? data : Buffer.from(`data: ${busy.body.toString()}\n\n`)
        callbacks.onResponseStart?.(start, { streaming: true })
        if (rest.length > 0) callbacks.onResponseChunk?.({ requestId, data: rest, done: false })
        callbacks.onResponseChunk?.({ requestId, data: none, done: true })
        return { ...start, body: rest }
      }
      attempts.length = 0
      const res = await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-5', max_tokens: 400, stream: true, messages: [] } }))
      const label = `${name}, then a ${streamedError ? 'streamed' : 'buffered'} 503`
      assert.deepEqual(attempts, [cheap.peerId, pricier.peerId], label)
      assert.deepEqual([res.statusCode, res.headers['x-should-retry']], [503, shouldRetry], label)
      assert.match(res.body, /usual busy/, label)
    }
  }
})

test('what a request may cost counts the output limit its translation adds, and is unknown without prices or a limit', async () => {
  type Channel = { reserveCeiling: string | null; cumulativeSigned: string; unsignedSpend: string }
  for (const [name, protocol, change, early, price, limited = true] of [
    ['native', 'openai-chat-completions', () => {}, true],
    ['native, without a limit', 'openai-chat-completions', () => {}, false, undefined, false],
    ['native, without a limit, and its output is free', 'openai-chat-completions', () => {}, true, [1, 0], false],
    ['a used-up channel, at a price that rounds to nothing', 'openai-chat-completions', (channel) => { channel.cumulativeSigned = '10000' }, false, [0.001, 0.001]],
    ['translated for the Messages API, which needs a limit', 'anthropic-messages', () => {}, false, undefined, false],
    ['a channel that does not say what is locked', 'openai-chat-completions', (channel) => { channel.reserveCeiling = null }, false],
  ] as Array<[string, ServiceApiProtocol, (channel: Channel) => void, boolean, [number, number]?, boolean?]>) {
    const message = { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }
    const { clock, proxy, cheap, pricier, attempts, goDown } = makeRestartingSeller(protocol, protocol === 'anthropic-messages' ? message : undefined)
    if (price) {
      const pricing = { inputUsdPerMillion: price[0], outputUsdPerMillion: price[1] }
      cheap.providerPricing = { openai: { defaults: pricing, services: { 'gpt-5': pricing } } }
    }
    await goDown()
    clock.advance(10_000)
    const channel: Channel & { peerId: string; live: boolean } = { peerId: cheap.peerId, live: true, reserveCeiling: '10000', cumulativeSigned: '0', unsignedSpend: '0' }
    change(channel)
    ;(proxy as any)._node.getActiveBuyerChannels = () => [channel]
    attempts.length = 0
    const request = () => makeProxyRequest({ body: { model: 'gpt-5', ...(limited ? { max_tokens: 400 } : {}), messages: [] } })
    assert.equal((await invokeProxy(proxy, request())).statusCode, 200)
    assert.equal(attempts[0], (early ? cheap : pricier).peerId, name)
    if (limited || early || protocol !== 'openai-chat-completions') continue
    // Its turn is not used up: the next request that fits is the early one.
    assert.equal((await invokeProxy(proxy, modelRequest())).statusCode, 200)
    assert.deepEqual(attempts.slice(0, 2), [pricier.peerId, cheap.peerId], name)
  }
})

test('what a seller took to fail leaves out the payment before it, and a 408 is slow however soon it comes', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const wait = (ms: number): void => t.mock.timers.setTime(Date.now() + ms)
  type End = { name: string; paid?: number | null; tookMs: number; status: number | null; early: boolean; answers?: number }
  const ends: End[] = [
    { name: '503 at once, after a payment', paid: 4_000, tookMs: 50, status: 503, early: true },
    { name: '503, held for a payment for an unknown time', paid: null, tookMs: 4_000, status: 503, early: true },
    { name: 'dropped at once, after a payment', paid: 4_000, tookMs: 50, status: null, early: true },
    { name: '503 after 4 s, after a payment', paid: 4_000, tookMs: 4_000, status: 503, early: false },
    // So many answers before that its failures alone would not keep it from being tried.
    { name: '408 at once', tookMs: 50, status: 408, early: false, answers: 40 },
  ]
  for (const streamed of [false, true]) {
    for (const { name, paid, tookMs, status, early, answers: before = 5 } of ends) {
      const { clock, proxy, cheap, pricier, state, send, ask } = makeRestartingSeller()
      const node = (proxy as any)._node
      const answers = node.sendRequest
      const dispatch = async (peer: PeerInfo, request: { requestId: string }, options: DeadlineSendOptions) => {
        if (peer.peerId !== cheap.peerId || !state.down) return answers(peer, request)
        options.onSellerStart?.(Date.now())
        if (paid) {
          options.onPaymentWait?.()
          wait(paid)
        }
        options.onSellerStart?.(paid === null ? null : Date.now())
        wait(tookMs)
        if (status === null) throw new Error('socket hang up')
        return jsonResponse(request.requestId, status, { error: { message: 'down' } })
      }
      node.sendRequest = dispatch
      node.sendRequestStream = (peer: PeerInfo, request: SerializedHttpRequest, _callbacks: RequestStreamCallbacks, options: DeadlineSendOptions) => dispatch(peer, request, options)
      const label = `${name}${streamed ? ', streamed' : ''}`
      await send()
      ;(proxy as any)._rememberSuccessfulPeer(pricier.peerId)
      for (let i = 0; i < before; i += 1) {
        await ask(pricier)
        await ask(cheap)
      }
      state.down = true
      for (let i = 0; i < 3; i += 1) {
        clock.advance(5_000)
        await invokeProxy(proxy, makeProxyRequest({ headers: { 'x-antseed-pin-peer': cheap.peerId }, body: { model: 'gpt-5', stream: streamed, messages: [] } }))
      }
      assert.ok(healthOf(proxy, cheap)?.cooldownUntil > clock.now(), label)
      const forgivable = (proxy as any)._outages.forgivable(cheap.peerId, (proxy as any)._healthServiceKey('gpt-5'), clock.now())
      assert.equal(forgivable > 2.9, early, label)
      state.down = false
      clock.advance(10_000)
      assert.equal((proxy as any)._outages.isProbeDue(cheap.peerId, clock.now()), early, label)
      node.sendRequestStream = undefined
      const asked: string[] = []
      node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => { asked.push(peer.peerId); return answers(peer, request) }
      assert.equal((await invokeProxy(proxy, modelRequest())).statusCode, 200)
      assert.deepEqual(asked, [(early ? cheap : pricier).peerId], label)
    }
  }
})

test('a request without a deadline does not try a cooling seller early', async () => {
  const { clock, pricier, send, goDown } = makeRestartingSeller()
  // Too little data on `pricier` to time an answer without a stream: a seller that now hangs would hold the request.
  await goDown(0)
  clock.advance(10_000)
  assert.deepEqual(await send(), [pricier.peerId])
})

test('an answer takes back only the failures of its own model', async () => {
  const { clock, proxy, cheap, ask, goDown } = makeRestartingSeller()
  await goDown()
  const before = sellerHealthOf(proxy, cheap, clock.now()).failures
  assert.ok(before > 2.9)
  // The seller answers for another model; `gpt-5` may still be broken.
  ;(proxy as any)._recordSellerSuccess(cheap.peerId, 'gpt-5-mini', { firstTokenMs: 100, outputTokens: 10, streamed: false })
  assert.equal(sellerHealthOf(proxy, cheap, clock.now()).failures, before)
  await ask(cheap)
  assert.ok(sellerHealthOf(proxy, cheap, clock.now()).failures >= before)
})

test('an answer takes back no more of an outage than is left of it, and no other failure', async () => {
  const { clock, proxy, cheap, state, ask, goDown } = makeRestartingSeller()
  ;(proxy as any)._recordSellerFailure(cheap.peerId, 'gpt-5', 'response failed verification', 3)
  ;(proxy as any)._recordSellerFailure(cheap.peerId, 'gpt-5', 'streamed an answer with no text or tool call')
  const recordedAt = clock.now()
  await goDown()
  for (let i = 0; i < 45; i += 1) {
    clock.advance(60_000)
    await ask(cheap)
  }
  state.down = false
  await ask(cheap)
  const left = 4 * 0.5 ** ((clock.now() - recordedAt) / (15 * 60_000))
  assert.ok(Math.abs(sellerHealthOf(proxy, cheap, clock.now()).failures - left) < 1e-6)
})

test('a seller that breaks its streams after the headers gets one early request per cooldown', async () => {
  const text = (content: string) => Buffer.from(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`)
  const breaks: Array<[string, Buffer, boolean]> = [
    ['an error event', Buffer.concat([text('par'), Buffer.from('event: error\ndata: upstream failed\n\n')]), false],
    ['no end signal', text('par'), false],
    ['a dropped connection', text('par'), true],
    ['a dropped connection before any text', Buffer.alloc(0), true],
  ]
  for (const [name, broken, drops] of breaks) {
    const { clock, proxy, cheap, pricier, attempts, ask, goDown } = makeRestartingSeller()
    await goDown()
    for (let i = 0; i < 2; i += 1) {
      clock.advance(5_000)
      await ask(cheap)
    }
    assert.equal(healthOf(proxy, cheap)?.cooldownUntil, clock.now() + 120_000, name)
    ;(proxy as any)._node.sendRequestStream = async (peer: PeerInfo, request: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
      attempts.push(peer.peerId)
      const head = { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array() }
      const whole = Buffer.concat([text('ok'), Buffer.from('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')])
      const body = peer.peerId === cheap.peerId ? broken : whole
      callbacks.onResponseStart?.(head, { streaming: true })
      if (body.length > 0) callbacks.onResponseChunk?.({ requestId: request.requestId, data: body, done: false })
      if (peer.peerId === cheap.peerId && drops) throw new Error('connection reset')
      callbacks.onResponseChunk?.({ requestId: request.requestId, data: new Uint8Array(), done: true })
      return { ...head, body }
    }
    const forgivable = () => (proxy as any)._outages.forgivable(cheap.peerId, (proxy as any)._healthServiceKey('gpt-5'), clock.now())
    const outage = forgivable()
    assert.ok(outage > 4, name)
    const asked: string[][] = []
    for (const step of [40_000, 10_000, 20_000, 40_000]) {
      clock.advance(step)
      attempts.length = 0
      await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-5', max_tokens: 400, messages: [], stream: true } }))
      asked.push([...attempts])
    }
    // Before the client got anything, the request still moves on.
    const early = broken.length > 0 ? [cheap.peerId] : [cheap.peerId, pricier.peerId]
    assert.deepEqual(asked, [early, [pricier.peerId], [pricier.peerId], [pricier.peerId]], name)
    assert.ok(forgivable() <= outage, `${name}: a broken stream is no part of the outage`)
  }
})

test('a seller that broke streams keeps those failures and does not regain early retries after quick errors', async () => {
  const { clock, proxy, cheap, pricier, attempts } = makeRestartingSeller()
  let mode: 'ok' | 'broken-stream' | '500' = 'ok'
  const text = (content: string) => Buffer.from(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`)
  const okStream = Buffer.concat([text('ok'), Buffer.from('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":10}}\n\ndata: [DONE]\n\n')])
  const brokenStream = Buffer.concat([text('par'), Buffer.from('event: error\ndata: upstream failed\n\n')])
  ;(proxy as any)._node.sendRequestStream = async (peer: PeerInfo, request: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
    attempts.push(peer.peerId)
    if (peer.peerId === cheap.peerId && mode === '500') {
      return { requestId: request.requestId, statusCode: 500, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"error":"boom"}') }
    }
    const head = { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array() }
    const body = peer.peerId === cheap.peerId && mode === 'broken-stream' ? brokenStream : okStream
    callbacks.onResponseStart?.(head, { streaming: true })
    callbacks.onResponseChunk?.({ requestId: request.requestId, data: body, done: true })
    return { ...head, body }
  }
  const askStream = (peer: PeerInfo) => invokeProxy(proxy, makeProxyRequest({
    headers: { 'x-antseed-pin-peer': peer.peerId },
    body: { model: 'gpt-5', stream: true, messages: [{ role: 'user', content: 'hi' }] },
  }))
  for (let i = 0; i < 10; i += 1) {
    await askStream(pricier)
    await askStream(cheap)
  }
  mode = 'broken-stream'
  for (let i = 0; i < 9; i += 1) {
    clock.advance(1_000)
    await askStream(cheap)
  }
  mode = '500'
  for (let i = 0; i < 3; i += 1) {
    clock.advance(2_000)
    await askStream(cheap)
  }
  assert.ok(healthOf(proxy, cheap)?.cooldownUntil > clock.now())
  mode = 'ok'
  clock.advance(10_000)
  attempts.length = 0
  assert.equal((await invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-5', stream: true, messages: [{ role: 'user', content: 'probe' }] } }))).statusCode, 200)
  assert.deepEqual(attempts, [pricier.peerId], 'quick 500s after broken streams must not re-arm early retries')
  await askStream(cheap)
  assert.ok(sellerHealthOf(proxy, cheap, clock.now()).failures > 8, 'broken-stream failures must not be forgiven')
})

test('an answer after cooldown keeps failures of pinned timeouts and slow errors', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 })
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), () => Date.now(), priceAndTrustPreferences)
  ;(proxy as any)._node.getActiveBuyerChannels = () => [cheap, pricier].map(({ peerId }) => ({ peerId, live: true, reserveCeiling: '1000000', confirmedReserve: null, cumulativeSigned: '0', unsignedSpend: '0' }))
  let mode: 'ok' | 'pinned-timeout' | 'slow-500' = 'ok'
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    if (peer.peerId === cheap.peerId && mode === 'pinned-timeout') {
      t.mock.timers.setTime(Date.now() + 60_000)
      throw new Error(`Request ${request.requestId} timed out`)
    }
    if (peer.peerId === cheap.peerId && mode === 'slow-500') {
      t.mock.timers.setTime(Date.now() + 29_000)
      return jsonResponse(request.requestId, 500, { error: 'upstream slow error' })
    }
    return jsonResponse(request.requestId, 200, answer())
  }
  const ask = (peer: PeerInfo) => invokeProxy(proxy, makeProxyRequest({ headers: { 'x-antseed-pin-peer': peer.peerId }, body: { model: 'gpt-5', messages: [] } }))
  for (let i = 0; i < 5; i += 1) {
    await ask(pricier)
    await ask(cheap)
  }
  mode = 'pinned-timeout'
  for (let i = 0; i < 4; i += 1) {
    t.mock.timers.setTime(Date.now() + 2_000)
    await ask(cheap)
  }
  mode = 'slow-500'
  for (let i = 0; i < 4; i += 1) {
    t.mock.timers.setTime(Date.now() + 2_000)
    await ask(cheap)
  }
  assert.ok(healthOf(proxy, cheap)?.cooldownUntil > Date.now())
  const before = sellerHealthOf(proxy, cheap, Date.now()).failures
  assert.ok(before > 5)
  mode = 'ok'
  t.mock.timers.setTime(Date.now() + 481_000)
  assert.equal((await ask(cheap)).statusCode, 200)
  assert.ok(sellerHealthOf(proxy, cheap, Date.now()).failures > 2, 'slow failures and pinned timeouts must not be forgiven')
})

test('an answer keeps the failures of automatic requests that took long to fail, whatever they ended in', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 })
  const ends: Array<[string, (requestId: string) => unknown]> = [
    ['HTTP 500', (id) => jsonResponse(id, 500, { error: 'upstream' })],
    ['HTTP 504', (id) => jsonResponse(id, 504, { error: 'upstream' })],
    ['a dropped connection', () => { throw new Error('socket hang up') }],
  ]
  for (const [name, end] of ends) {
    const { clock, proxy, cheap, pricier, send, ask } = makeRestartingSeller()
    const node = (proxy as any)._node
    const whole = node.sendRequest
    let slow = true
    node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
      const response = await whole(peer, request)
      if (!slow || peer.peerId !== cheap.peerId) return response
      t.mock.timers.setTime(Date.now() + 4_000)
      return end(request.requestId)
    }
    assert.deepEqual(await send(), [cheap.peerId, pricier.peerId], name)
    slow = false
    ;(proxy as any)._outages.setAside(cheap.peerId, 3, clock.now())
    await ask(cheap)
    assert.ok(sellerHealthOf(proxy, cheap, clock.now()).failures > 0.9, name)
  }
})

test('a hang that another seller made up for stops early requests, also before the buyer knew any seller', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 })
  for (const suspected of [false, true]) {
    const { clock, proxy, cheap, pricier, ask, send, state } = makeRestartingSeller()
    state.down = true
    state.whileFailing = () => { t.mock.timers.setTime(Date.now() + 60_000) }
    if (suspected) {
      // The buyer's own connection is in doubt: the hang shows nothing about the seller.
      ;(proxy as any)._attribution._suppressedUntil = clock.now() + 1_000
      ;(proxy as any)._attribution._lastSuppressedBy = 'correlated-failure'
    }
    assert.deepEqual(await send(), [cheap.peerId, pricier.peerId])
    clock.advance(1_000)
    for (let i = 0; i < 5; i += 1) await ask(pricier)
    state.whileFailing = () => {}
    for (let i = 0; i < 3; i += 1) {
      clock.advance(2_000)
      await ask(cheap)
    }
    assert.ok(healthOf(proxy, cheap)?.cooldownUntil > clock.now())
    clock.advance(10_000)
    assert.equal((proxy as any)._outages.isProbeDue(cheap.peerId, clock.now()), suspected)
    const forgivable = (proxy as any)._outages.forgivable(cheap.peerId, (proxy as any)._healthServiceKey('gpt-5'), clock.now())
    assert.ok(suspected ? forgivable > 3.9 : forgivable < 3.1, 'the hang is taken back only when the buyer was in doubt')
  }
})

test('when the buyer loses its connection, a seller it could not reach is tried early after its next outage, one that answered late is not', async () => {
  for (const reached of [false, true]) {
    const { clock, proxy, cheap, pricier, ask } = makeRestartingSeller()
    await ask(pricier)
    await ask(cheap)
    clock.advance(1_000)
    if (reached) (proxy as any)._recordPeerFailure(cheap.peerId, 'seller-5xx', 'peer', 5_000)
    for (const peerId of [cheap.peerId, pricier.peerId, 'c'.repeat(40)]) {
      ;(proxy as any)._recordPeerFailure(peerId, 'request-failed', 'unknown', 5_000)
    }
    assert.equal((proxy as any)._attribution.snapshot(clock.now()).lastSuppressedBy, 'correlated-failure')
    ;(proxy as any)._outages.setAside(cheap.peerId, 3, clock.now())
    assert.equal((proxy as any)._outages.isProbeDue(cheap.peerId, clock.now() + 10_000), !reached)
  }
})

test('a busy seller or one that refuses a request is no hanging one, however long it takes', () => {
  const attempt = (statusCode: number, slow: boolean) =>
    classifyFailedAttempt({ done: false, statusCode, responseBody: Buffer.from('{"error":"x"}'), responseHeaders: {}, errorMessage: null, slow }).keep
  assert.deepEqual([429, 400, 500, 408].map((status) => attempt(status, true)), [undefined, undefined, 'seller', 'seller'])
  assert.deepEqual([500, 408].map((status) => attempt(status, false)), [undefined, 'seller'])
  const broke = (streamBegan: boolean, timedOut: boolean) =>
    classifyFailedAttempt({ done: false, statusCode: 502, responseBody: Buffer.alloc(0), responseHeaders: {}, errorMessage: 'x', streamBegan, timedOut }).keep
  assert.deepEqual([broke(true, true), broke(true, false), broke(false, true), broke(false, false)], ['seller', 'seller', 'connection', undefined])
})

test('a rolled-back buyer-side outage or sleep does not block early retries on a later quick outage', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 })
  const { cheap, pricier, extra } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier, extra], [cheap, pricier, extra], permissiveRouter(), () => Date.now(), priceAndTrustPreferences)
  ;(proxy as any)._node.getActiveBuyerChannels = () => [cheap, pricier, extra].map(({ peerId }) => ({ peerId, live: true, reserveCeiling: '1000000', confirmedReserve: null, cumulativeSigned: '0', unsignedSpend: '0' }))
  let mode: 'ok' | 'wake-timeout' | 'quick-500' = 'ok'
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }) => {
    attempts.push(peer.peerId)
    if (peer.peerId === cheap.peerId && mode === 'wake-timeout') {
      t.mock.timers.setTime(Date.now() + 45_000)
      throw new Error('socket hang up')
    }
    if (peer.peerId === cheap.peerId && mode === 'quick-500') {
      t.mock.timers.setTime(Date.now() + 20)
      return jsonResponse(request.requestId, 500, { error: 'restarting' })
    }
    return jsonResponse(request.requestId, 200, answer())
  }
  const ask = (peer: PeerInfo) => invokeProxy(proxy, makeProxyRequest({ headers: { 'x-antseed-pin-peer': peer.peerId }, body: { model: 'gpt-5', messages: [] } }))
  for (let i = 0; i < 5; i += 1) {
    await ask(pricier)
    await ask(cheap)
  }
  ;(proxy as any)._attribution.onHeartbeat(Date.now())
  mode = 'wake-timeout'
  await ask(cheap)
  mode = 'ok'
  t.mock.timers.setTime(Date.now() + 1_000)
  const hb = (proxy as any)._attribution.onHeartbeat(Date.now())
  assert.ok(hb?.rollbackPeerIds.includes(cheap.peerId))
  ;(proxy as any)._rollbackPeerHealth(hb.rollbackPeerIds, 'machine resumed from sleep')

  t.mock.timers.setTime(Date.now() + 65_000)
  await ask(pricier)
  mode = 'quick-500'
  for (let i = 0; i < 3; i += 1) {
    t.mock.timers.setTime(Date.now() + 2_000)
    await ask(cheap)
  }
  assert.ok(healthOf(proxy, cheap)?.cooldownUntil > Date.now())
  mode = 'ok'
  t.mock.timers.setTime(Date.now() + 10_000)
  attempts.length = 0
  assert.equal((await invokeProxy(proxy, modelRequest())).statusCode, 200)
  assert.deepEqual(attempts, [cheap.peerId], 'a later quick outage still gets its early retry')
})

test('a slow answer without a stream is waited for when the buyer has too little data on the seller', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 })
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), makeTestClock().now, priceAndTrustPreferences)
  const attempts: string[] = []
  ;(proxy as any)._node.sendRequest = (peer: PeerInfo, request: { requestId: string }, options: NodeRequestOptions) => {
    attempts.push(peer.peerId)
    return new Promise((resolve, reject) => {
      options.signal?.addEventListener('abort', () => reject(options.signal!.reason))
      setTimeout(() => resolve(jsonResponse(request.requestId, 200, answer())), 150_000)
    })
  }
  const settle = async (): Promise<void> => { for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve)) }
  const pending = invokeProxy(proxy, modelRequest())
  await settle()
  for (let i = 0; i < 31; i += 1) {
    t.mock.timers.tick(10_000)
    await settle()
  }
  assert.equal((await pending).statusCode, 200)
  assert.deepEqual(attempts, [cheap.peerId], 'nobody is asked, or paid, twice')
})

test('a stream from a hanging seller the buyer has no data on is given up after a minute, and the last seller is not', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 })
  const clock = makeTestClock()
  const { cheap, pricier } = makeModelSellers()
  const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), clock.now, priceAndTrustPreferences)
  const attempts: string[] = []
  let answerLast = (): void => {}
  ;(proxy as any)._node.sendRequestStream = (peer: PeerInfo, request: { requestId: string }, _callbacks: RequestStreamCallbacks, options: NodeRequestOptions) => {
    attempts.push(peer.peerId)
    return new Promise((resolve, reject) => {
      options.signal?.addEventListener('abort', () => reject(options.signal!.reason))
      if (peer.peerId === pricier.peerId) answerLast = () => resolve(jsonResponse(request.requestId, 200, answer()))
    })
  }
  const settle = async (): Promise<void> => { for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve)) }
  const pending = invokeProxy(proxy, makeProxyRequest({ body: { model: 'gpt-5', messages: [], stream: true } }))
  await settle()
  t.mock.timers.tick(59_999)
  await settle()
  assert.deepEqual(attempts, [cheap.peerId], 'a slow or busy seller keeps its minute')
  t.mock.timers.tick(100)
  await settle()
  assert.deepEqual(attempts, [cheap.peerId, pricier.peerId])
  t.mock.timers.tick(200_000)
  await settle()
  answerLast()
  assert.equal((await pending).statusCode, 200)
  // The deadline came from other sellers, so the reason claims nothing about this one.
  assert.match(sellerHealthOf(proxy, cheap, clock.now()).lastFailureReason, /no answer within 60s(?!.*usual)/)
})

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
async function invokeOnSellerDeadlineClock(t: TestContext, proxy: BuyerProxy, request = modelRequest()) {
  let done = false
  const pending = invokeProxy(proxy, request).finally(() => { done = true })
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

for (const [name, paymentMs] of [
  ['its payment is never acknowledged', 5 * 60_000],
  ['it is paid late and then hangs', 20_000],
] as const) {
  test(`a seller tried early gets one deadline for the whole attempt when ${name}`, async (t) => {
    const { clock, proxy, cheap, pricier, attempts, goDown } = makeRestartingSeller()
    await goDown()
    clock.advance(10_000)
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
    const deadlineMs = (proxy as any)._attemptTimeoutMs({ peerId: pricier.peerId, serviceId: 'gpt-5' }, { outputTokens: 400, streamed: false })
    assert.ok(deadlineMs > 20_000 && deadlineMs < 50_000)
    let usualAskedAt = 0
    ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }, options: DeadlineSendOptions) => {
      attempts.push(peer.peerId)
      if (peer.peerId === cheap.peerId) {
        options.onSellerStart?.(Date.now())
        await abortableSleep(100, options.signal)
        options.onPaymentWait?.()
        await abortableSleep(paymentMs, options.signal)
        options.onSellerStart?.(Date.now())
        await abortableSleep(5 * 60_000, options.signal)
      }
      usualAskedAt = Date.now()
      return jsonResponse(request.requestId, 200, answer())
    }
    attempts.length = 0
    assert.equal((await invokeOnSellerDeadlineClock(t, proxy)).statusCode, 200)
    assert.deepEqual(attempts, [cheap.peerId, pricier.peerId])
    assert.ok(usualAskedAt - 1_000_000 <= deadlineMs + 1_000, `moved on after ${usualAskedAt - 1_000_000}ms`)
  })
}

for (const [name, verifyMs, asked] of [
  ['never comes', 5 * 60_000, ['usual']],
  ['is late, and then its answer', 20_000, ['early', 'usual']],
] as const) {
  test(`an attestation counts towards the deadline of a seller tried early when it ${name}`, async (t) => {
    const { clock, proxy, cheap, pricier, attempts, goDown } = makeRestartingSeller()
    await goDown()
    clock.advance(10_000)
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
    const deadlineMs = (proxy as any)._attemptTimeoutMs({ peerId: pricier.peerId, serviceId: 'gpt-5' }, { outputTokens: 400, streamed: false })
    ;(proxy as any)._verifier = { require: false, prefer: ['antseed-verifier'] }
    let shared: AbortSignal | undefined
    ;(proxy as any)._verifyPeer = async (peer: PeerInfo, signal: AbortSignal) => {
      if (peer.peerId === cheap.peerId) {
        shared = signal
        await abortableSleep(verifyMs, signal)
      }
      return { ok: true, verified: false }
    }
    let usualAskedAt = 0
    ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }, options: DeadlineSendOptions) => {
      attempts.push(peer.peerId)
      if (peer.peerId === cheap.peerId) await abortableSleep(5 * 60_000, options.signal)
      usualAskedAt = Date.now()
      return jsonResponse(request.requestId, 200, answer())
    }
    const failures = sellerHealthOf(proxy, cheap, clock.now()).failures
    attempts.length = 0
    assert.equal((await invokeOnSellerDeadlineClock(t, proxy)).statusCode, 200)
    assert.deepEqual(attempts, asked.map((which) => (which === 'early' ? cheap : pricier).peerId))
    assert.ok(usualAskedAt - 1_000_000 <= deadlineMs + 1_000, `moved on after ${usualAskedAt - 1_000_000}ms`)
    // Another request may be waiting for the same check, and require it.
    assert.equal(shared?.aborted, false)
    if (asked.length === 1) {
      assert.equal(sellerHealthOf(proxy, cheap, clock.now()).failures, failures, 'not asked, so not to blame')
      ;(proxy as any)._recordPeerFailure(cheap.peerId, 'request-failed', 'unknown', 50)
      assert.equal((proxy as any)._outages.isProbeDue(cheap.peerId, clock.now() + 60_000), true)
    }
  })
}

test('a seller whose attestation came too late for an early request is tried early again soon, but not by every request', async (t) => {
  const { clock, proxy, cheap, pricier, attempts, state, send, goDown } = makeRestartingSeller()
  await goDown()
  state.down = false
  clock.advance(10_000)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  const deadlineMs = (proxy as any)._attemptTimeoutMs({ peerId: pricier.peerId, serviceId: 'gpt-5' }, { outputTokens: 400, streamed: false })
  ;(proxy as any)._verifier = { require: false, prefer: ['antseed-verifier'] }
  // One check for all requests, as the proxy shares it, that ends just after the first request gave up on it.
  let check: Promise<void> | undefined
  let checksAwaited = 0
  ;(proxy as any)._verifyPeer = async (peer: PeerInfo, signal: AbortSignal) => {
    if (peer.peerId === cheap.peerId) {
      checksAwaited += 1
      await (check ??= abortableSleep(deadlineMs + 2_000, signal))
    }
    return { ok: true, verified: false }
  }
  attempts.length = 0
  assert.equal((await invokeOnSellerDeadlineClock(t, proxy)).statusCode, 200)
  assert.deepEqual([attempts, checksAwaited], [[pricier.peerId], 1])
  attempts.length = 0
  assert.equal((await invokeOnSellerDeadlineClock(t, proxy)).statusCode, 200)
  assert.deepEqual([attempts, checksAwaited], [[pricier.peerId], 1], 'the next request does not wait for the check too')
  t.mock.timers.tick(5_000)
  clock.advance(9_999)
  assert.deepEqual(await send(), [pricier.peerId])
  clock.advance(1)
  assert.ok(healthOf(proxy, cheap)?.cooldownUntil > clock.now(), 'still cooling down')
  assert.deepEqual(await send(), [cheap.peerId])
  assert.equal(healthOf(proxy, cheap)?.cooldownUntil, 0)
})

for (const streamed of [false, true]) {
  test(`${streamed ? 'a streamed' : 'an'} early request does not outwait its deadline for a connection that never opens`, async (t) => {
    const { clock, proxy, cheap, pricier, goDown } = makeRestartingSeller()
    await goDown()
    clock.advance(10_000)
    const { BuyerRequestHandler } = await import(new URL('./buyer-request-handler.js', import.meta.resolve('@antseed/node')).href)
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
    const deadlineMs = (proxy as any)._attemptTimeoutMs({ peerId: pricier.peerId, serviceId: 'gpt-5' }, { outputTokens: 400, streamed })
    assert.ok(deadlineMs < 50_000)
    const dialled: string[] = []
    let usualAskedAt = 0
    let failDial!: (error: Error) => void
    const handler = new BuyerRequestHandler({}, {
      localPeerId: 'f'.repeat(40), negotiator: null, verificationStorage: null, verificationSampler: null,
      getConnection: (peer: PeerInfo) => {
        dialled.push(peer.peerId)
        if (peer.peerId === cheap.peerId) return new Promise((_resolve, reject) => { failDial = reject })
        usualAskedAt = Date.now()
        return Promise.resolve({ state: 'open', send: () => {}, on: () => {}, off: () => {}, channelBinding: null })
      },
      getMux: () => ({
        sendProxyRequest: ({ requestId }: { requestId: string }, onResponse: (...args: unknown[]) => void) => onResponse(jsonResponse(requestId, 200, answer()), { streamingStart: false }),
        cancelProxyRequest: () => {}, activeRequestCount: () => 1,
      }),
      getVerificationMux: () => ({}), registerPaymentMux: () => {},
    })
    ;(proxy as any)._node.sendRequest = (peer: PeerInfo, request: SerializedHttpRequest, options: NodeRequestOptions) => handler.sendRequest(peer, request, undefined, options)
    ;(proxy as any)._node.sendRequestStream = (peer: PeerInfo, request: SerializedHttpRequest, callbacks: RequestStreamCallbacks, options: NodeRequestOptions) => handler.sendRequest(peer, request, callbacks, options)
    const failures = sellerHealthOf(proxy, cheap, clock.now()).failures
    const res = await invokeOnSellerDeadlineClock(t, proxy, makeProxyRequest({ body: { model: 'gpt-5', max_tokens: 400, messages: [], ...(streamed ? { stream: true } : {}) } }))
    assert.equal(res.statusCode, 200)
    assert.deepEqual(dialled, [cheap.peerId, pricier.peerId])
    assert.ok(usualAskedAt - 1_000_000 <= deadlineMs + 1_000, `moved on after ${usualAskedAt - 1_000_000}ms`)
    const added = sellerHealthOf(proxy, cheap, clock.now()).failures - failures
    assert.ok(Math.abs(added - 0.5) < 1e-9, `counted as any missed deadline: ${added}`)
    // The dial fails later, unheard: the test runner fails a test that leaves a rejection unhandled.
    failDial(new Error('dial timed out'))
    await new Promise((resolve) => setImmediate(resolve))
  })
}

for (const streamed of [false, true]) {
  test(`${streamed ? 'a streamed' : 'a'} request is not repeated by the client when a seller that was given up on can still charge`, async (t) => {
    const { BuyerRequestHandler } = await import(new URL('./buyer-request-handler.js', import.meta.resolve('@antseed/node')).href)
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
    const never = () => new Promise<never>(() => {})
    for (const [name, price, does, shouldRetry, early] of [
      ['it hangs', 1, 'hangs', 'false', true],
      ['it hangs and is free', 0, 'hangs', undefined, true],
      ['its connection never opens', 1, 'never connects', undefined, true],
      ['it wants a payment it never acknowledges', 1, 'answers 402', undefined, true],
      ['its answer cannot be recorded', 1, 'answers', 'false', true],
      ['it hangs in its turn', 1, 'hangs', 'false', false],
      ['its answer cannot be recorded in its turn', 1, 'answers', 'false', false],
      ['it hangs in its turn and is free', 0, 'hangs', undefined, false],
      ['its connection never opens in its turn', 1, 'never connects', undefined, false],
    ] as const) {
      const { clock, proxy, cheap, pricier, goDown } = makeRestartingSeller()
      const pricing = { inputUsdPerMillion: price, outputUsdPerMillion: price }
      cheap.providerPricing = { openai: { defaults: pricing, services: { 'gpt-5': pricing } } }
      if (early) {
        await goDown()
        clock.advance(10_000)
      } else {
        // It usually starts in a second, so its own deadline is 30 s.
        for (let i = 0; i < 3; i += 1) (proxy as any)._recordSellerSuccess(cheap.peerId, 'gpt-5', { firstTokenMs: 1_000, streamMs: 1_000, outputTokens: 1_000_000, streamed: true })
      }
      const [asked, sent]: [string[], string[]] = [[], []]
      const handler = new BuyerRequestHandler({}, {
        localPeerId: 'f'.repeat(40), verificationStorage: null, verificationSampler: null,
        negotiator: {
          getOrCreatePaymentMux: () => ({}), trackRequestBillingContext: () => {}, trackFreeUsageRequestService: () => {}, prepareFreeUsageOpen: async () => {},
          estimateCostFromResponse: () => { if (does === 'answers' && sent.at(-1) === cheap.peerId) throw new Error('disk full') }, handle402: never,
          bpm: {
            holdTopUps: () => () => {}, refuseTopUp: () => {}, releaseRequestCoverage: () => {}, isRequestCovered: () => false, isWorkerSeller: () => false,
            isOpeningReservePending: () => false, beginPaidRequest: () => {}, endPaidRequest: () => {}, getActiveSession: () => null, getResponseAuthChannelId: () => null,
          },
        },
        getConnection: (peer: PeerInfo) => {
          asked.push(peer.peerId)
          return peer.peerId === cheap.peerId && does === 'never connects' ? never() : Promise.resolve({ state: 'open', send: () => {}, on: () => {}, off: () => {}, channelBinding: null })
        },
        getMux: (peerId: string) => ({
          sendProxyRequest: ({ requestId }: { requestId: string }, onResponse: (...args: unknown[]) => void) => {
            sent.push(peerId)
            if (peerId !== cheap.peerId) onResponse(jsonResponse(requestId, 503, { error: { message: 'usual busy' } }), { streamingStart: false })
            else if (does === 'answers') onResponse(jsonResponse(requestId, 200, answer()), { streamingStart: false })
            else if (does === 'answers 402') onResponse(jsonResponse(requestId, 402, { error: 'payment_required' }), { streamingStart: false })
          },
          cancelProxyRequest: () => {}, activeRequestCount: () => 1,
        }),
        getVerificationMux: () => ({ waitForResponseAuth: never }), registerPaymentMux: () => {},
      })
      ;(proxy as any)._node.sendRequest = (peer: PeerInfo, request: SerializedHttpRequest, options: NodeRequestOptions) => handler.sendRequest(peer, request, undefined, options)
      ;(proxy as any)._node.sendRequestStream = (peer: PeerInfo, request: SerializedHttpRequest, callbacks: RequestStreamCallbacks, options: NodeRequestOptions) => handler.sendRequest(peer, request, callbacks, options)
      const res = await invokeOnSellerDeadlineClock(t, proxy, makeProxyRequest({ body: { model: 'gpt-5', max_tokens: 400, messages: [], ...(streamed ? { stream: true } : {}) } }))
      assert.deepEqual(asked, [cheap.peerId, pricier.peerId], name)
      assert.deepEqual(sent, does === 'never connects' ? [pricier.peerId] : asked, name)
      assert.deepEqual([res.statusCode, res.headers['x-should-retry']], [503, shouldRetry], name)
      assert.match(res.body, /usual busy/, name)
    }
  })
}

test('a request a seller dropped but may still charge for is not repeated by the client, whichever error it gets', async () => {
  const dropped = (sent = true) => Object.assign(new Error('socket hang up'), sent ? { mayStillBeCharged: true } : {})
  const empty = { choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'stop' }] }
  for (const [name, first, second, expected, pinned] of [
    ['then a 503', dropped(), 503, [503, 'false'], false],
    ['before it was sent, then a 503', dropped(false), 503, [503, undefined], false],
    ['after a 503', 503, dropped(), [502, 'false'], false],
    ['then an empty answer', dropped(), 200, [200, undefined], false],
    ['after its stream began', 'began', 503, [502, 'false'], false],
    // Asked again, it goes to the same seller: as before, that is the client's choice.
    ['asked by name', dropped(), 503, [502, undefined], true],
  ] as const) {
    const { cheap, pricier } = makeModelSellers()
    const proxy = makeBuyerProxyWithPeers([cheap, pricier], [cheap, pricier], permissiveRouter(), makeTestClock().now, priceAndTrustPreferences)
    ;(proxy as any)._node.sendRequestStream = async (peer: PeerInfo, { requestId }: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
      const does = peer.peerId === cheap.peerId ? first : second
      if (does === 'began') {
        callbacks.onResponseStart?.({ requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: Buffer.alloc(0) }, { streaming: true })
        throw dropped()
      }
      if (typeof does !== 'number') throw does
      return jsonResponse(requestId, does, does === 200 ? empty : { error: { message: 'busy' } })
    }
    const res = await invokeProxy(proxy, makeProxyRequest({ ...(pinned ? { headers: { 'x-antseed-pin-peer': cheap.peerId } } : {}), body: { model: 'gpt-5', stream: true, messages: [] } }))
    assert.deepEqual([res.statusCode, res.headers['x-should-retry']], expected, name)
  }
})

test('output of an unknown format from a seller tried early reaches the client as it comes, and can end after the deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  const ping = 'data: {"type":"ping"}\n\n'
  const role = 'data: {"choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n'
  for (const [name, chunks, passes] of [
    ['text', [ping, 'event: token\ndata: hello\n\n'], true],
    ['text in an event without a name', [ping, 'data: hello\n\n'], true],
    ['text in several lines', [ping, 'event: token\ndata: hel\ndata: lo\n\n'], true],
    ['no whole event', [ping, 'event: token\ndata: hello\n'], false],
    ['a ping with text', [ping, 'event: ping\ndata: hello\n\n'], false],
    ['no text', [ping, 'event: token\ndata:  \n\n'], false],
    ['text after an error', ['event: error\ndata: failed\n\n', 'event: token\ndata: hello\n\n'], false],
    ['text in a stream of a known format', [role, 'data: upstream busy\n\n'], false],
  ] as const) {
    const { clock, proxy, cheap, pricier, attempts, goDown } = makeRestartingSeller()
    await goDown()
    clock.advance(10_000)
    const deadlineMs = (proxy as any)._attemptTimeoutMs({ peerId: pricier.peerId, serviceId: 'gpt-5' }, { outputTokens: 400, streamed: true })
    assert.ok(deadlineMs > 5_000 && deadlineMs < 45_000)
    const last = 'event: token\ndata: bye\n\n'
    ;(proxy as any)._node.sendRequestStream = async (peer: PeerInfo, { requestId }: SerializedHttpRequest, callbacks: RequestStreamCallbacks, options: NodeRequestOptions) => {
      attempts.push(peer.peerId)
      const early = peer.peerId === cheap.peerId
      const start = { requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: Buffer.alloc(0) }
      callbacks.onResponseStart?.(start, { streaming: true })
      const sent = early ? [...chunks, last] : [ping, 'data: usual\n\n']
      for (const [i, data] of sent.entries()) {
        if (early) await abortableSleep(data === last ? 45_000 : i * 5_000, options.signal!)
        callbacks.onResponseChunk?.({ requestId, data: Buffer.from(data), done: false })
      }
      callbacks.onResponseChunk?.({ requestId, data: Buffer.alloc(0), done: true })
      return { ...start, body: Buffer.from(sent.join('')) }
    }
    attempts.length = 0
    const res = await invokeOnSellerDeadlineClock(t, proxy, makeProxyRequest({ body: { model: 'gpt-5', max_tokens: 400, stream: true, messages: [] } }))
    assert.deepEqual(attempts, passes ? [cheap.peerId] : [cheap.peerId, pricier.peerId], name)
    assert.deepEqual([res.statusCode, res.body], [200, passes ? chunks.join('') + last : `${ping}data: usual\n\n`], name)
  }
})

test('a seller tried early is not to blame when the deadline passes while the buyer pays', async (t) => {
  const { clock, proxy, cheap, pricier, attempts, goDown } = makeRestartingSeller()
  await goDown()
  clock.advance(10_000)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: { requestId: string }, options: DeadlineSendOptions) => {
    attempts.push(peer.peerId)
    if (peer.peerId === cheap.peerId) {
      await abortableSleep(5 * 60_000, options.signal).catch(() => {
        throw buyerFault('aborted while it was being paid', 'payment-wait-timeout')
      })
    }
    return jsonResponse(request.requestId, 200, answer())
  }
  const before = [sellerHealthOf(proxy, cheap, clock.now()).failures, healthOf(proxy, cheap)?.failureStreak]
  attempts.length = 0
  assert.equal((await invokeOnSellerDeadlineClock(t, proxy)).statusCode, 200)
  assert.deepEqual(attempts, [cheap.peerId, pricier.peerId])
  assert.deepEqual([sellerHealthOf(proxy, cheap, clock.now()).failures, healthOf(proxy, cheap)?.failureStreak], before)
  ;(proxy as any)._recordPeerFailure(cheap.peerId, 'request-failed', 'unknown', 50)
  assert.equal((proxy as any)._outages.isProbeDue(cheap.peerId, clock.now() + 60_000), true)
})

test('a client that leaves while an early request is being paid ends the request', async () => {
  const { clock, proxy, cheap, attempts, goDown } = makeRestartingSeller()
  await goDown()
  clock.advance(10_000)
  let disconnect!: () => void
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, _request: unknown, options: DeadlineSendOptions) => {
    attempts.push(peer.peerId)
    setImmediate(disconnect)
    return new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(buyerFault('aborted while it was being paid', 'payment-wait-timeout')), { once: true })
    })
  }
  const response = makeProxyResponse()
  response.once = (...args: unknown[]) => {
    if (args[0] === 'close') disconnect = args[1] as () => void
    return response
  }
  attempts.length = 0
  await (proxy as any)._handleRequest(modelRequest(), response)
  assert.deepEqual(attempts, [cheap.peerId])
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
