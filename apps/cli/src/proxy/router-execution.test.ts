import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_MODEL_ROUTING_PREFERENCES, type PeerInfo, type SerializedHttpRequest } from '@antseed/node'
import type { ModelRoutingClientApi } from '@antseed/router-core'
import { RouterCannotRankError } from '@antseed/router-core'
import { eligibleRouterCandidates, executeRouterSelection, requestForRecommendation, resolveRouterRecommendations, RoutingModelsCache } from './router-execution.js'

const peer = {
  peerId: 'a'.repeat(40) as PeerInfo['peerId'], providers: ['openai'], lastSeen: Date.now(), reputationScore: 90,
  providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'model-a': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } },
  providerServiceApiProtocols: { openai: { services: { 'model-a': ['openai-chat-completions'] } } },
} as PeerInfo
const request: SerializedHttpRequest = {
  requestId: 'original', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' },
  body: Buffer.from(JSON.stringify({ model: 'antseed', messages: [{ role: 'user', content: 'Hello' }], stream: true })),
}
const candidates = () => eligibleRouterCandidates(request, [peer], [], null, () => true)

const listAll = async () => [{ id: 'model-a' }, { id: 'model-b' }]
const routingService = { peerId: peer.peerId, provider: 'routing-vendor', serviceId: 'route' }
const routerSelection = { kind: 'router' as const, service: routingService }
const unusedNode = { sendRequest: async () => { throw new Error('unused') } }

test('recommendations keep allowed destinations in router order, each naming its provider', () => {
  const first = candidates()[0]!
  const available = [first, { ...first, serviceId: 'model-b' }, { ...first, peerId: 'b'.repeat(40), provider: 'other' }]
  assert.deepEqual(resolveRouterRecommendations([{ serviceId: 'model-a', peerId: 'c'.repeat(40) }], available), [])
  assert.deepEqual(resolveRouterRecommendations([{ serviceId: 'model-a', peerId: first.peerId, provider: 'other' }], available), [])
  assert.deepEqual(resolveRouterRecommendations([
    { serviceId: 'missing' },
    { serviceId: 'model-b', peerId: first.peerId, provider: 'openai' },
    { serviceId: 'model-a' },
    { serviceId: 'model-a', provider: 'openai' },
  ], available), [
    { serviceId: 'model-b', peerId: first.peerId, provider: 'openai' },
    { serviceId: 'model-a', provider: 'openai' },
    { serviceId: 'model-a', provider: 'other' },
  ])
})

test('a recommendation becomes an ordinary inference request with its own ID', () => {
  const pinned = { ...request, headers: { ...request.headers, 'x-antseed-pin-peer': 'c'.repeat(40), 'x-antseed-prefer-peer': 'd'.repeat(40), 'x-antseed-provider': 'openai' } }
  const exact = requestForRecommendation(pinned, { serviceId: 'model-a', peerId: peer.peerId, provider: 'anthropic' }, 'attempt-1')
  assert.equal(exact.requestId, 'attempt-1')
  assert.equal(exact.headers['x-antseed-pin-peer'], peer.peerId)
  assert.equal(exact.headers['x-antseed-provider'], 'anthropic')
  assert.equal(exact.headers['x-antseed-prefer-peer'], undefined)
  assert.deepEqual(JSON.parse(Buffer.from(exact.body).toString()), { model: 'model-a', messages: [{ role: 'user', content: 'Hello' }], stream: true })
  const modelOnly = requestForRecommendation(pinned, { serviceId: 'model-a' }, 'attempt-2')
  assert.equal(modelOnly.headers['x-antseed-pin-peer'], undefined)
  assert.equal(modelOnly.headers['x-antseed-provider'], 'openai')
  assert.equal(JSON.parse(Buffer.from(request.body).toString()).model, 'antseed')
})

test('a recommendation of the name the request already uses is kept as sent, and a body that names no service is refused', () => {
  const named = (fields: Record<string, unknown>, headers = request.headers) => ({ ...request, headers, body: Buffer.from(JSON.stringify({ ...fields, messages: [] })) })
  const route = { serviceId: 'antseed', peerId: peer.peerId, provider: 'openai' }
  for (const fields of [{ service: 'antseed' }, { model: 'antseed' }, { service: 'antseed', model: 'antseed' }]) {
    const sent = requestForRecommendation(named(fields), route, 'attempt')
    assert.deepEqual(JSON.parse(Buffer.from(sent.body).toString()), { ...fields, messages: [] })
    assert.deepEqual([sent.requestId, sent.headers['x-antseed-pin-peer'], sent.headers['x-antseed-provider']], ['attempt', peer.peerId, 'openai'])
  }
  const refused = /Could not apply router recommendation/
  assert.throws(() => requestForRecommendation(named({}), route, 'attempt'), refused)
  assert.throws(() => requestForRecommendation(named({ service: 'antseed' }, { 'content-type': 'text/plain' }), { ...route, serviceId: 'model-a' }, 'attempt'), refused)
  assert.throws(() => requestForRecommendation({ ...request, body: Buffer.from('not json') }, route, 'attempt'), refused)
})

test('router model lists restrict candidates, are cached, and refresh once after a 422', async () => {
  let models = ['model-a']
  let listCalls = 0
  let unrankableOnce = false
  const seen: string[][] = []
  const client: ModelRoutingClientApi = {
    async listModels() { listCalls++; return models.map(id => ({ id })) },
    async selectRoute(_request, _peers, context) {
      seen.push(context.candidates.map(candidate => candidate.serviceId))
      if (unrankableOnce) { unrankableOnce = false; throw new RouterCannotRankError('cannot rank') }
      return [{ serviceId: 'model-a' }]
    },
  }
  const modelsCache = new RoutingModelsCache()
  const args = { node: unusedNode, client, request, modelsCache, peers: [peer],
    candidates: [candidates()[0]!, { ...candidates()[0]!, serviceId: 'model-b' }], conversationKey: null,
    signal: new AbortController().signal, selection: routerSelection }
  assert.deepEqual(await executeRouterSelection(args), [{ serviceId: 'model-a', provider: 'openai' }])
  await executeRouterSelection(args)
  assert.equal(listCalls, 1)
  assert.deepEqual(seen, [['model-a'], ['model-a']])
  unrankableOnce = true
  assert.deepEqual(await executeRouterSelection(args), [{ serviceId: 'model-a', provider: 'openai' }])
  assert.equal(listCalls, 2)
  models = ['model-z']
  const fresh = new RoutingModelsCache()
  await assert.rejects(executeRouterSelection({ ...args, modelsCache: fresh }), /can be ranked by this router/)
  // Nothing to rank is not the model list's fault: the cached list is kept, not refetched.
  const callsBefore = listCalls
  await assert.rejects(executeRouterSelection({ ...args, modelsCache: fresh }), /can be ranked by this router/)
  assert.equal(listCalls, callsBefore)
})

test('a * entry with maxPricing sends only candidates within the limit', async () => {
  const sent: string[] = []
  const client: ModelRoutingClientApi = {
    listModels: async () => [{ id: '*', maxPricing: { inputUsdPerMillion: 0, cachedInputUsdPerMillion: 0, outputUsdPerMillion: 0 } }],
    async selectRoute(_request, _peers, context) {
      sent.push(...context.candidates.map(candidate => candidate.serviceId))
      return [{ serviceId: 'free-model' }]
    },
  }
  const base = candidates()[0]!
  const free = { ...base, serviceId: 'free-model', inputUsdPerMillion: 0, outputUsdPerMillion: 0 }
  const paidCache = { ...free, serviceId: 'paid-cache', cachedInputUsdPerMillion: 0.1 }
  const args = { node: unusedNode, client, request, peers: [peer], conversationKey: null, signal: new AbortController().signal, selection: routerSelection }
  await executeRouterSelection({ ...args, candidates: [base, free, paidCache] })
  assert.deepEqual(sent, ['free-model'])
  await assert.rejects(executeRouterSelection({ ...args, candidates: [base] }), /can be ranked by this router/)
})

test('seller model names are sent under the router\'s own name for that model', async () => {
  const sent: Array<[string, string | undefined]> = []
  const client: ModelRoutingClientApi = {
    listModels: async () => [{ id: 'anthropic/claude-opus-5' }, { id: 'openai/gpt-5' }],
    async selectRoute(_request, _peers, context) {
      for (const candidate of context.candidates) sent.push([candidate.serviceId, candidate.routerModel])
      return [{ serviceId: 'claude-opus-5' }]
    },
  }
  const base = candidates()[0]!
  const available = [{ ...base, serviceId: 'claude-opus-5' }, { ...base, serviceId: 'openai/gpt-5' }, { ...base, serviceId: 'mistral-large' }]
  assert.deepEqual(await executeRouterSelection({ node: unusedNode, client, request, peers: [peer], candidates: available,
    conversationKey: null, signal: new AbortController().signal, selection: routerSelection }), [{ serviceId: 'claude-opus-5', provider: 'openai' }])
  assert.deepEqual(sent, [['claude-opus-5', 'anthropic/claude-opus-5'], ['openai/gpt-5', 'openai/gpt-5']])
})

test('concurrent model lists share one request and refresh after invalidation or expiry', async () => {
  let calls = 0
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const client: Pick<ModelRoutingClientApi, 'listModels'> = { async listModels() { calls++; await gate; return [{ id: 'model-a' }] } }
  const modelsCache = new RoutingModelsCache()
  const pending = Promise.all([1, 2, 3].map(() => modelsCache.get(client, routingService, [peer], unusedNode)))
  release()
  const results = await pending
  assert.equal(calls, 1)
  results[0]!.push({ id: 'mutated' })
  assert.deepEqual(await modelsCache.get(client, routingService, [peer], unusedNode), [{ id: 'model-a' }])
  assert.equal(calls, 1)
  modelsCache.invalidate(routingService)
  await modelsCache.get(client, routingService, [peer], unusedNode)
  assert.equal(calls, 2)
  const uncached = new RoutingModelsCache(0)
  await uncached.get(client, routingService, [peer], unusedNode)
  await uncached.get(client, routingService, [peer], unusedNode)
  assert.equal(calls, 4)
})

test('model-list requests are free control-plane calls to the selected routing peer', async () => {
  const sent: Array<{ peerId: string; options: unknown }> = []
  const client: ModelRoutingClientApi = {
    async listModels(target, peers, context) {
      await context.sendRequest(peers.find(entry => entry.peerId === target.peerId)!, { ...request, requestId: 'models', method: 'GET', path: '/v1/routing/models' })
      return [{ id: 'model-a' }]
    },
    async selectRoute() { return [{ serviceId: 'model-a' }] },
  }
  const node = { sendRequest: async (target: PeerInfo, serviceRequest: SerializedHttpRequest, options?: unknown) => {
    sent.push({ peerId: target.peerId, options })
    return { requestId: serviceRequest.requestId, statusCode: 200, headers: {}, body: new Uint8Array() }
  } }
  await executeRouterSelection({ node, client, request, peers: [peer], candidates: candidates(), conversationKey: null,
    signal: new AbortController().signal, selection: routerSelection })
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.peerId, peer.peerId)
  assert.equal((sent[0]!.options as { controlPlane?: boolean }).controlPlane, true)
})

test('model allowlists restrict routing candidates and returned recommendations', async () => {
  const first = candidates()[0]!
  const available = [first, { ...first, serviceId: 'model-b' }, { ...first, provider: 'other' }]
  const allowedModels = [{ provider: 'openai', serviceId: 'model-a' }]
  let calls = 0
  let forbiddenOnly = false
  const client: ModelRoutingClientApi = { listModels: listAll,
    async selectRoute(_request, _peers, context) {
      calls++
      assert.deepEqual(context.candidates.map(({ provider, serviceId }) => ({ provider, serviceId })), allowedModels)
      assert.equal(context.acceptRecommendations([{ serviceId: 'model-b' }]), false)
      assert.equal(context.acceptRecommendations([{ serviceId: 'model-a' }]), true)
      return forbiddenOnly ? [{ serviceId: 'model-b' }] : [{ serviceId: 'model-b' }, { serviceId: 'model-a' }]
    },
  }
  const args = { node: unusedNode, client, request, peers: [peer], candidates: available, conversationKey: null, signal: new AbortController().signal }
  assert.deepEqual(await executeRouterSelection({ ...args, selection: { ...routerSelection, allowedModels } }), [{ serviceId: 'model-a', provider: 'openai' }])
  forbiddenOnly = true
  await assert.rejects(executeRouterSelection({ ...args, selection: { ...routerSelection, allowedModels } }), /no eligible recommendation/)
  const before = calls
  for (const blocked of [[], [{ provider: 'missing', serviceId: 'model-a' }]]) {
    await assert.rejects(executeRouterSelection({ ...args, selection: { ...routerSelection, allowedModels: blocked } }), /model allow list/)
  }
  assert.equal(calls, before)
})

test('the selection router options are passed to the routing client, and omitted when unset', async () => {
  const seen: unknown[] = []
  const client: ModelRoutingClientApi = {
    listModels: async () => [{ id: 'model-a' }],
    async selectRoute(_request, _peers, context) {
      seen.push(context.options?.cost_quality_tradeoff)
      assert.equal('options' in context, context.options !== undefined)
      return [{ serviceId: 'model-a' }]
    },
  }
  const args = { node: unusedNode, client, request, peers: [peer], candidates: candidates(), conversationKey: null, signal: new AbortController().signal }
  await executeRouterSelection({ ...args, selection: { ...routerSelection, options: { cost_quality_tradeoff: 0 } } })
  await executeRouterSelection({ ...args, selection: routerSelection })
  assert.deepEqual(seen, [0, undefined])
})

test('a declined recommendation fails closed and cancellation applies even if the client ignores it', async () => {
  const client: ModelRoutingClientApi = { listModels: listAll, selectRoute: async () => null }
  const args = { node: unusedNode, client, request, peers: [peer], candidates: candidates(), conversationKey: null, signal: new AbortController().signal, selection: routerSelection }
  await assert.rejects(executeRouterSelection(args), /no eligible/)
  const abort = new AbortController()
  client.selectRoute = () => new Promise(() => {})
  const pending = executeRouterSelection({ ...args, signal: abort.signal })
  abort.abort(new Error('client disconnected'))
  await assert.rejects(pending, /client disconnected/)
})

test('routing purchases cannot substitute a different routing-service peer', async () => {
  let sent = false
  const client: ModelRoutingClientApi = {
    listModels: listAll,
    async selectRoute(_request, _peers, context) {
      await context.sendRequest(peer, { ...request, requestId: 'routing-request' }, {})
      return [{ serviceId: 'model-a' }]
    },
  }
  await assert.rejects(executeRouterSelection({
    node: { sendRequest: async () => { sent = true; throw new Error('must not send') } }, client, request,
    peers: [peer], candidates: candidates(), conversationKey: null, signal: new AbortController().signal,
    selection: { kind: 'router', service: { ...routingService, peerId: 'b'.repeat(40) } },
  }), /selected routing-service peer/)
  assert.equal(sent, false)
})

test('candidate construction enforces buyer restrictions and required parameters', () => {
  assert.equal(eligibleRouterCandidates(request, [peer], [], null, () => false).length, 0)
  assert.equal(eligibleRouterCandidates(request, [peer], ['tools'], null, () => true).length, 0)
})

test('candidate construction applies buyer routing preferences like automatic routing', () => {
  // The default preferences (min trust 60) keep a reputable seller: its reputation is read from the peer.
  assert.equal(eligibleRouterCandidates(request, [peer], [], DEFAULT_MODEL_ROUTING_PREFERENCES, () => true).length, 1)
  // Trust below the minimum, a block list and an allow list exclude.
  assert.equal(eligibleRouterCandidates(request, [peer], [], { ...DEFAULT_MODEL_ROUTING_PREFERENCES, minTrustScore: 95 }, () => true).length, 0)
  assert.equal(eligibleRouterCandidates(request, [{ ...peer, reputationScore: undefined } as PeerInfo], [], DEFAULT_MODEL_ROUTING_PREFERENCES, () => true).length, 0)
  assert.equal(eligibleRouterCandidates(request, [peer], [], { ...DEFAULT_MODEL_ROUTING_PREFERENCES, blockedPeerIds: [peer.peerId] }, () => true).length, 0)
  assert.equal(eligibleRouterCandidates(request, [peer], [], { ...DEFAULT_MODEL_ROUTING_PREFERENCES, allowedPeerIds: ['b'.repeat(40)] }, () => true).length, 0)
  // The soft input-price limit only ranks automatic routing; it never excludes a router candidate.
  assert.equal(eligibleRouterCandidates(request, [peer], [], { ...DEFAULT_MODEL_ROUTING_PREFERENCES, maxInputUsdPerMillion: 0.5 }, () => true).length, 1)
})

test('a live DIFF verdict drops a router candidate below the trust minimum, per service', () => {
  const diffPeer = {
    ...peer,
    onChainDiffServices: ['model-a'],
    onChainVerificationFetchedAt: Date.now(),
    providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: {
      'model-a': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
      'model-b': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
    } } },
    providerServiceApiProtocols: { openai: { services: { 'model-a': ['openai-chat-completions'], 'model-b': ['openai-chat-completions'] } } },
  } as PeerInfo
  const kept = eligibleRouterCandidates(request, [diffPeer], [], DEFAULT_MODEL_ROUTING_PREFERENCES, () => true)
  assert.deepEqual(kept.map(candidate => candidate.serviceId), ['model-b'])
  // Without preferences there is no trust minimum, so the DIFF service stays listed.
  assert.equal(eligibleRouterCandidates(request, [diffPeer], [], null, () => true).length, 2)
})

test('a router candidate is judged by the DIFF verdict of the service it resolves to, not its alias', () => {
  const services = ['glm-5.3', 'glm-5-3', 'z-ai-glm-5-3']
  const aliased = {
    ...peer,
    // Only the resolved destination is flagged; the other advertised names resolve to it.
    onChainDiffServices: ['glm-5-3'],
    onChainVerificationFetchedAt: Date.now(),
    providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: Object.fromEntries(services.map(id => [id, { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }])) } },
    providerServiceApiProtocols: { openai: { services: Object.fromEntries(services.map(id => [id, ['openai-chat-completions']])) } },
  } as PeerInfo
  assert.deepEqual(eligibleRouterCandidates(request, [aliased], [], DEFAULT_MODEL_ROUTING_PREFERENCES, () => true), [])
})

test('routing purchases are registered before dispatch with their own request ID', async () => {
  const tracked: string[] = []
  const client: ModelRoutingClientApi = {
    listModels: listAll,
    async selectRoute(_request, _peers, context) {
      await context.sendRequest(peer, { ...request, requestId: 'routing-purchase' }, {})
      return [{ serviceId: 'model-a' }]
    },
  }
  await executeRouterSelection({
    node: { sendRequest: async (_peer, serviceRequest) => {
      assert.deepEqual(tracked, ['routing-purchase'])
      assert.equal(serviceRequest.requestId, 'routing-purchase')
      return { requestId: serviceRequest.requestId, statusCode: 200, headers: {}, body: new Uint8Array() }
    } }, client, request, peers: [peer], candidates: candidates(), conversationKey: 'chat',
    signal: new AbortController().signal, onRoutingRequest: requestId => tracked.push(requestId), selection: routerSelection,
  })
})

test('routing purchases cannot reuse the parent inference request ID', async () => {
  const client: ModelRoutingClientApi = {
    listModels: listAll,
    async selectRoute(_request, _peers, context) {
      await context.sendRequest(peer, request, {})
      return [{ serviceId: 'model-a' }]
    },
  }
  await assert.rejects(executeRouterSelection({
    node: { sendRequest: async () => { throw new Error('must not dispatch') } }, client, request,
    peers: [peer], candidates: candidates(), conversationKey: null, signal: new AbortController().signal, selection: routerSelection,
  }), /distinct request ID/)
})

test('one seller advertising a model under several names is sent to the router once, at its cheapest price', async () => {
  const aliased = {
    ...peer,
    providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: {
      'glm-5.3': { inputUsdPerMillion: 1.5, outputUsdPerMillion: 2 },
      'glm-5-3': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
      'z-ai-glm-5-3': { inputUsdPerMillion: 2, outputUsdPerMillion: 2 },
    } } },
    providerServiceApiProtocols: { openai: { services: Object.fromEntries(['glm-5.3', 'glm-5-3', 'z-ai-glm-5-3'].map(id => [id, ['openai-chat-completions']])) } },
  } as PeerInfo
  const other = { ...aliased, peerId: 'b'.repeat(40) as PeerInfo['peerId'] } as PeerInfo
  const found = eligibleRouterCandidates(request, [aliased, other], [], null, () => true)
  assert.deepEqual(found.map(candidate => [candidate.peerId, candidate.provider, candidate.serviceId, candidate.inputUsdPerMillion]), [
    [aliased.peerId, 'openai', 'glm-5-3', 1],
    [other.peerId, 'openai', 'glm-5-3', 1],
  ])

  for (const tradeoff of [0, 10]) {
    let sent: Array<{ serviceId: string; peerId: string }> = []
    const client: ModelRoutingClientApi = {
      listModels: listAll,
      selectRoute: async (_request, _peers, context) => {
        assert.deepEqual(context.options, { cost_quality_tradeoff: tradeoff })
        sent = context.candidates.map(({ serviceId, peerId }) => ({ serviceId, peerId }))
        return [{ serviceId: 'glm-5-3', peerId: aliased.peerId, provider: 'openai' }]
      },
    }
    const routes = await executeRouterSelection({
      node: unusedNode, client, request, peers: [aliased, other], candidates: found, conversationKey: null,
      selection: { ...routerSelection, options: { cost_quality_tradeoff: tradeoff } }, signal: new AbortController().signal,
      modelsCache: { get: async () => [{ id: '*' }], invalidate: () => {} } as unknown as RoutingModelsCache,
    })
    assert.deepEqual(sent, [{ serviceId: 'glm-5-3', peerId: aliased.peerId }, { serviceId: 'glm-5-3', peerId: other.peerId }])
    assert.deepEqual(routes, [{ serviceId: 'glm-5-3', peerId: aliased.peerId, provider: 'openai' }])
  }
})

test('a cached input price costs the other sellers trust only when its own seller may take the request', async () => {
  const secret = { ...peer, reputationScore: 80 }
  const cached = { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.5 }
  const rival = { ...peer, peerId: 'b'.repeat(40) as PeerInfo['peerId'], providerPricing: { openai: { defaults: cached } } } as PeerInfo
  const other = { ...rival, providerServiceApiProtocols: { openai: { services: { 'model-b': ['openai-chat-completions'] } } } } as PeerInfo
  const costly = { ...rival, providerPricing: { openai: { defaults: { ...cached, outputUsdPerMillion: 12 } } } } as PeerInfo
  const preferences = { ...DEFAULT_MODEL_ROUTING_PREFERENCES, minTrustScore: 60 }
  /** The sellers the router is asked to rank. */
  const ids = async (peers: PeerInfo[], { preferring = preferences, allows = () => true, models = [{ id: 'model-a' }], allowedModels }: {
    preferring?: typeof preferences; allows?: (request: SerializedHttpRequest, peer: PeerInfo) => boolean
    models?: Awaited<ReturnType<ModelRoutingClientApi['listModels']>>; allowedModels?: Array<{ provider: string; serviceId: string }>
  } = {}) => {
    let sent: string[] = []
    await executeRouterSelection({
      node: unusedNode, request, peers, conversationKey: null, signal: new AbortController().signal, preferences: preferring,
      candidates: eligibleRouterCandidates(request, peers, [], preferring, allows), selection: { ...routerSelection, ...(allowedModels ? { allowedModels } : {}) },
      client: {
        listModels: async () => models,
        selectRoute: async (_request, _peers, context) => {
          sent = context.candidates.map(({ peerId }) => peerId!)
          return [{ serviceId: context.candidates[0]!.serviceId }]
        },
      },
    }).catch((error: unknown) => { sent = [String(error)] })
    return sent
  }
  assert.deepEqual(await ids([secret]), [secret.peerId])
  assert.deepEqual(await ids([secret, rival]), [rival.peerId])
  const found = {
    'ruled out by the buyer\'s policy': await ids([secret, rival], { allows: (_request, { peerId }) => peerId !== rival.peerId }),
    'below the trust minimum itself': await ids([secret, { ...rival, reputationScore: 50 }]),
    'on the block list': await ids([secret, rival], { preferring: { ...preferences, blockedPeerIds: [rival.peerId] } }),
    'over the router\'s price limit': await ids([secret, costly], { models: [{ id: 'model-a', maxPricing: { outputUsdPerMillion: 9 } }] }),
    'with a model the router does not list': await ids([secret, other]),
    'outside the router\'s allowed models': await ids([secret, other], { models: [{ id: '*' }], allowedModels: [{ provider: 'openai', serviceId: 'model-a' }] }),
  }
  assert.deepEqual(found, Object.fromEntries(Object.keys(found).map((why) => [why, [secret.peerId]])))
})
