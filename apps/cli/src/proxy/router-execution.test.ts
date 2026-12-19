import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_MODEL_ROUTING_PREFERENCES, type PeerInfo, type RouterModelEntry, type SerializedHttpRequest } from '@antseed/node'
import type { ModelRoutingClientApi } from '@antseed/router-core'
import { RouterCannotRankError } from '@antseed/router-core'
import { eligibleRouterCandidates, executeRouterSelection, NoEligibleCandidatesError, requestForRecommendation, resolveRouterRecommendations, RoutingModelsCache } from './router-execution.js'

const peer = {
  peerId: 'a'.repeat(40) as PeerInfo['peerId'], providers: ['openai'], lastSeen: Date.now(), reputationScore: 90,
  providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'model-a': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } },
  providerServiceApiProtocols: { openai: { services: { 'model-a': ['openai-chat-completions'] } } },
} as PeerInfo
const request: SerializedHttpRequest = {
  requestId: 'original', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' },
  body: Buffer.from(JSON.stringify({ model: 'antseed', messages: [{ role: 'user', content: 'Hello' }], stream: true })),
}
const candidates = () => eligibleRouterCandidates(request, [peer], [], null, () => true).candidates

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

test('an empty model allow list is refused before the router is asked for its models', async () => {
  let listed = 0
  let ranked = 0
  const client: ModelRoutingClientApi = {
    listModels: async () => { listed += 1; return [{ id: 'model-a' }] },
    selectRoute: async () => { ranked += 1; return [{ serviceId: 'model-a' }] },
  }
  const error = await executeRouterSelection({
    node: unusedNode, client, request, peers: [peer], candidates: candidates(), conversationKey: null,
    selection: { ...routerSelection, allowedModels: [] }, signal: new AbortController().signal,
  }).then(() => null, (failure: unknown) => failure)
  assert.ok(error instanceof NoEligibleCandidatesError)
  assert.match(error.message, /model allow list/)
  // No seller found later can pass an empty allow list, so there is nothing to wait for.
  assert.equal(error.canRank, undefined)
  assert.equal(error.refusal, null)
  assert.deepEqual([listed, ranked], [0, 0])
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

test('the router TEE check runs only with something to rank, binds the ranking, and its failure keeps the catalog', async () => {
  let listed = 0
  const verified: string[] = []
  const bindings: Array<string | undefined> = []
  let pass = true
  const client: ModelRoutingClientApi = {
    listModels: async () => { listed += 1; return [{ id: 'model-a' }] },
    async selectRoute(_request, peers, context) {
      const routingPeer = peers[0]
      assert.ok(routingPeer)
      await context.sendRequest(routingPeer, { ...request, requestId: 'rank-1' }, {})
      return [{ serviceId: 'model-a' }]
    },
  }
  const node = { sendRequest: async (_peer: PeerInfo, served: SerializedHttpRequest, options?: { channelBinding?: string }) => {
    bindings.push(options?.channelBinding)
    return { requestId: served.requestId, statusCode: 200, headers: {}, body: new Uint8Array() }
  } }
  const modelsCache = new RoutingModelsCache()
  const args = {
    node, client, request, peers: [peer], conversationKey: null, modelsCache, signal: new AbortController().signal, selection: routerSelection,
    verifyRouter: async () => { verified.push('check'); if (!pass) throw new Error('Routing service failed its TEE check'); return 'c'.repeat(64) },
  }
  const [listedCandidate] = candidates()
  assert.ok(listedCandidate)
  // Nothing the router lists: no check.
  await assert.rejects(executeRouterSelection({ ...args, candidates: [{ ...listedCandidate, serviceId: 'model-z' }] }), NoEligibleCandidatesError)
  assert.deepEqual([listed, verified.length], [1, 0])
  pass = false
  await assert.rejects(executeRouterSelection({ ...args, candidates: candidates() }), /TEE check/)
  pass = true
  assert.deepEqual(await executeRouterSelection({ ...args, candidates: candidates() }), [{ serviceId: 'model-a', provider: 'openai' }])
  // The failed check left the catalog cached, and the ranking went over the attested connection.
  assert.deepEqual([listed, verified.length], [1, 2])
  assert.deepEqual(bindings, ['c'.repeat(64)])
})

test('a retry after a stale catalog keeps the refreshed catalog when the router fails its TEE check or lists nothing', async () => {
  for (const failure of ['tee', 'unlisted'] as const) {
    let listed = 0
    let verified = 0
    const client: ModelRoutingClientApi = {
      listModels: async () => { listed += 1; return [{ id: failure === 'unlisted' && listed > 1 ? 'model-z' : 'model-a' }] },
      selectRoute: async () => { throw new RouterCannotRankError('cannot rank') },
    }
    const modelsCache = new RoutingModelsCache()
    await assert.rejects(executeRouterSelection({
      node: unusedNode, client, request, peers: [peer], candidates: candidates(), conversationKey: null, modelsCache,
      signal: new AbortController().signal, selection: routerSelection,
      verifyRouter: async () => {
        verified += 1
        if (failure === 'tee' && verified > 1) throw new Error('Routing service failed its TEE check')
        return 'c'.repeat(64)
      },
    }), failure === 'tee' ? /TEE check/ : NoEligibleCandidatesError)
    assert.equal(listed, 2, failure)
    await modelsCache.get(client, routingService, [peer], unusedNode)
    assert.equal(listed, 2, `${failure}: the refreshed catalog stays cached`)
  }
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
  assert.equal(eligibleRouterCandidates(request, [peer], [], null, () => false).candidates.length, 0)
  assert.equal(eligibleRouterCandidates(request, [peer], ['tools'], null, () => true).candidates.length, 0)
})

test('candidate construction applies buyer routing preferences like automatic routing', () => {
  // The default preferences (min trust 60) keep a reputable seller: its reputation is read from the peer.
  assert.equal(eligibleRouterCandidates(request, [peer], [], DEFAULT_MODEL_ROUTING_PREFERENCES, () => true).candidates.length, 1)
  // Trust below the minimum, a block list and an allow list exclude.
  assert.equal(eligibleRouterCandidates(request, [peer], [], { ...DEFAULT_MODEL_ROUTING_PREFERENCES, minTrustScore: 95 }, () => true).candidates.length, 0)
  assert.equal(eligibleRouterCandidates(request, [{ ...peer, reputationScore: undefined } as PeerInfo], [], DEFAULT_MODEL_ROUTING_PREFERENCES, () => true).candidates.length, 0)
  assert.equal(eligibleRouterCandidates(request, [peer], [], { ...DEFAULT_MODEL_ROUTING_PREFERENCES, blockedPeerIds: [peer.peerId] }, () => true).candidates.length, 0)
  assert.equal(eligibleRouterCandidates(request, [peer], [], { ...DEFAULT_MODEL_ROUTING_PREFERENCES, allowedPeerIds: ['b'.repeat(40)] }, () => true).candidates.length, 0)
  // The soft input-price limit only ranks automatic routing; it never excludes a router candidate.
  assert.equal(eligibleRouterCandidates(request, [peer], [], { ...DEFAULT_MODEL_ROUTING_PREFERENCES, maxInputUsdPerMillion: 0.5 }, () => true).candidates.length, 1)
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
  const { candidates: kept } = eligibleRouterCandidates(request, [diffPeer], [], DEFAULT_MODEL_ROUTING_PREFERENCES, () => true)
  assert.deepEqual(kept.map(candidate => candidate.serviceId), ['model-b'])
  // Without preferences there is no trust minimum, so the DIFF service stays listed.
  assert.equal(eligibleRouterCandidates(request, [diffPeer], [], null, () => true).candidates.length, 2)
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
  assert.deepEqual(eligibleRouterCandidates(request, [aliased], [], DEFAULT_MODEL_ROUTING_PREFERENCES, () => true).candidates, [])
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
  const { candidates: found } = eligibleRouterCandidates(request, [aliased, other], [], null, () => true)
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

const nativeOnly: SerializedHttpRequest = {
  requestId: 'native-only', method: 'POST', path: '/v1/responses', headers: { 'content-type': 'application/json' },
  body: Buffer.from(JSON.stringify({ model: 'antseed', input: 'continue', previous_response_id: 'resp_a' })),
}
const nativePeer = {
  ...peer, peerId: 'b'.repeat(40) as PeerInfo['peerId'],
  providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'model-n': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } },
  providerServiceApiProtocols: { openai: { services: { 'model-n': ['openai-responses'] } } },
} as PeerInfo
type CandidateArgs = Parameters<typeof eligibleRouterCandidates>
const diagnose = (
  peers: PeerInfo[],
  options: { requiredParameters?: string[]; preferences?: CandidateArgs[3]; allowsPeer?: CandidateArgs[4]; allowedModels?: NonNullable<CandidateArgs[5]>['allowedModels'] } = {},
) => eligibleRouterCandidates(nativeOnly, peers, options.requiredParameters ?? [], options.preferences ?? null, options.allowsPeer ?? (() => true), {
  allowedModels: options.allowedModels,
})
const refusedParams = (found: ReturnType<typeof diagnose>) => found.refused.map(candidate => [candidate.peerId, candidate.serviceId, candidate.refusal.param])
const nothing = { candidates: [], refused: [] }

test('a native-only request is refused only for a translated destination the buyer would otherwise rank', () => {
  const targets: Array<string | null> = []
  const refused = diagnose([peer], { allowsPeer: (_request, _peer, target) => { targets.push(target); return true } })
  assert.deepEqual(refused.candidates, [])
  assert.deepEqual(refusedParams(refused), [[peer.peerId, 'model-a', 'previous_response_id']])
  // Policy was judged on the API the request would have been translated to.
  assert.deepEqual(targets, ['openai-chat-completions'])
  // A seller the buyer excludes anyway (policy, block list, trust, required parameters) explains nothing.
  for (const options of [
    { allowsPeer: () => false },
    { preferences: { ...DEFAULT_MODEL_ROUTING_PREFERENCES, blockedPeerIds: [peer.peerId] } },
    { preferences: { ...DEFAULT_MODEL_ROUTING_PREFERENCES, minTrustScore: 95 } },
    { requiredParameters: ['tools'] },
  ]) assert.deepEqual(diagnose([peer], options), nothing)
})

test('a native seller the buyer excludes does not hide the refusal of an allowed translated seller', () => {
  for (const peers of [[nativePeer, peer], [peer, nativePeer]]) {
    for (const options of [
      { allowsPeer: (_request: SerializedHttpRequest, candidate: PeerInfo) => candidate.peerId !== nativePeer.peerId },
      { preferences: { ...DEFAULT_MODEL_ROUTING_PREFERENCES, blockedPeerIds: [nativePeer.peerId] } },
      { allowedModels: [{ provider: 'openai', serviceId: 'model-a' }] },
    ]) {
      const found = diagnose(peers, options)
      assert.deepEqual(found.candidates, [])
      assert.deepEqual(refusedParams(found), [[peer.peerId, 'model-a', 'previous_response_id']])
    }
    // So does a native seller below the buyer's minimum trust, which the translated seller meets.
    const untrusted = peers.map(candidate => candidate === nativePeer ? { ...nativePeer, reputationScore: 50 } : candidate)
    const trusted = diagnose(untrusted, { preferences: { ...DEFAULT_MODEL_ROUTING_PREFERENCES, minTrustScore: 80 } })
    assert.deepEqual(trusted.candidates, [])
    assert.deepEqual(refusedParams(trusted), [[peer.peerId, 'model-a', 'previous_response_id']])
    // An allowed native seller is ranked, in either order; the refused one stays for the router's catalog to judge.
    const found = diagnose(peers)
    assert.deepEqual(found.candidates.map(candidate => candidate.peerId), [nativePeer.peerId])
    assert.deepEqual(refusedParams(found), [[peer.peerId, 'model-a', 'previous_response_id']])
  }
})

test('only a translated seller inside the model allow list explains a refusal', () => {
  assert.deepEqual(diagnose([peer], { allowedModels: [{ provider: 'openai', serviceId: 'model-b' }] }), nothing)
  assert.deepEqual(refusedParams(diagnose([peer], { allowedModels: [{ provider: 'openai', serviceId: 'model-a' }] })), [[peer.peerId, 'model-a', 'previous_response_id']])
  // The allow list also restricts the candidates themselves.
  assert.deepEqual(eligibleRouterCandidates(request, [peer], [], null, () => true, { allowedModels: [{ provider: 'openai', serviceId: 'model-b' }] }).candidates, [])
})

/** The refusal `executeRouterSelection` reports, given the router's catalog; it never buys a ranking. */
async function catalogRefusal(peers: PeerInfo[], models: RouterModelEntry[]) {
  const { candidates, refused } = diagnose(peers)
  let ranked = 0
  const client: ModelRoutingClientApi = { listModels: async () => models, selectRoute: async () => { ranked += 1; return [] } }
  const error = await executeRouterSelection({
    node: unusedNode, client, request: nativeOnly, peers, candidates, refused, conversationKey: null,
    selection: routerSelection, signal: new AbortController().signal,
  }).then(() => null, (failure: unknown) => failure)
  assert.ok(error instanceof NoEligibleCandidatesError)
  assert.equal(ranked, 0)
  return error.refusal?.param ?? null
}

test('a router that lists only a refused destination reports the refusal, not an empty candidate set', async () => {
  const otherTranslated = {
    ...peer, peerId: 'c'.repeat(40) as PeerInfo['peerId'],
    providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'model-b': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } },
    providerServiceApiProtocols: { openai: { services: { 'model-b': ['openai-chat-completions'] } } },
  } as PeerInfo
  for (const peers of [[nativePeer, peer], [peer, nativePeer]]) {
    // The native model is unlisted; the translated one is listed.
    assert.equal(await catalogRefusal(peers, [{ id: 'model-a' }]), 'previous_response_id')
    // Neither is listed, or the listed one is over the router's price limit.
    assert.equal(await catalogRefusal(peers, [{ id: 'model-z' }]), null)
    assert.equal(await catalogRefusal(peers, [{ id: 'model-a', maxPricing: { inputUsdPerMillion: 0, cachedInputUsdPerMillion: 0, outputUsdPerMillion: 0 } }]), null)
  }
  for (const peers of [[peer, otherTranslated], [otherTranslated, peer]]) {
    // Every refused destination is judged, not only the first.
    assert.equal(await catalogRefusal(peers, [{ id: 'model-b' }]), 'previous_response_id')
    assert.equal(await catalogRefusal(peers, [{ id: 'model-z' }]), null)
  }
})

test('a catalog miss exposes rankability even when no refused destination is listed', async () => {
  const { candidates, refused } = diagnose([nativePeer, peer])
  let ranked = 0
  const client: ModelRoutingClientApi = { listModels: async () => [{ id: 'model-z' }], selectRoute: async () => { ranked += 1; return [] } }
  const error = await executeRouterSelection({
    node: unusedNode, client, request: nativeOnly, peers: [nativePeer, peer], candidates, refused, conversationKey: null,
    selection: routerSelection, signal: new AbortController().signal,
  }).then(() => null, (failure: unknown) => failure)
  assert.ok(error instanceof NoEligibleCandidatesError)
  assert.equal(error.refusal, null)
  assert.equal(typeof error.canRank, 'function')
  const [unlisted] = candidates
  assert.ok(unlisted)
  assert.equal(error.canRank?.(unlisted), false)
  assert.equal(error.canRank?.({ ...unlisted, serviceId: 'model-z' }), true)
  assert.equal(ranked, 0)
})

test('a model allow list keeps the refusal of an allowed destination the router lists', async () => {
  const allowedModels = [{ provider: 'openai', serviceId: 'model-a' }]
  for (const peers of [[peer], [nativePeer, peer]]) {
    const { candidates, refused } = diagnose(peers, { allowedModels })
    assert.deepEqual(candidates, [])
    let ranked = 0
    const client: ModelRoutingClientApi = { listModels: async () => [{ id: 'model-a' }], selectRoute: async () => { ranked += 1; return [] } }
    const error = await executeRouterSelection({
      node: unusedNode, client, request: nativeOnly, peers, candidates, refused, conversationKey: null,
      selection: { ...routerSelection, allowedModels }, signal: new AbortController().signal,
    }).then(() => null, (failure: unknown) => failure)
    assert.ok(error instanceof NoEligibleCandidatesError)
    assert.equal(error.refusal?.param, 'previous_response_id')
    assert.equal(ranked, 0)
    // An allowed destination the router lists can be waited for; one outside the allow list cannot.
    const [blocked] = refused
    assert.ok(blocked)
    assert.equal(error.canRank?.(blocked), true)
    assert.equal(error.canRank?.({ ...blocked, provider: 'other' }), false)
  }
})

/** One seller selling one model under two names: `glm-5.3` over Chat Completions, `glm-5-3` over Responses. */
const mixedAliases = (chatPrice: number, responsesPrice: number, chatProtocols = ['openai-chat-completions']) => ({
  ...peer,
  providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: {
    'glm-5.3': { inputUsdPerMillion: chatPrice, outputUsdPerMillion: chatPrice },
    'glm-5-3': { inputUsdPerMillion: responsesPrice, outputUsdPerMillion: responsesPrice },
  } } },
  providerServiceApiProtocols: { openai: { services: { 'glm-5.3': chatProtocols, 'glm-5-3': ['openai-responses'] } } },
}) as PeerInfo
const serviceIds = (found: ReturnType<typeof diagnose>) => [found.candidates.map(candidate => candidate.serviceId), refusedParams(found)]

test('a translated alias is refused even when the same seller\'s native alias is ranked', async () => {
  const seller = mixedAliases(1, 4)
  assert.deepEqual(serviceIds(diagnose([seller])), [['glm-5-3'], [[seller.peerId, 'glm-5.3', 'previous_response_id']]])
  // Over the router's price cap, only the cheaper translated alias is left: the refusal explains it, and nothing is ranked.
  const cap = { inputUsdPerMillion: 2, cachedInputUsdPerMillion: 2, outputUsdPerMillion: 2 }
  assert.equal(await catalogRefusal([seller], [{ id: '*', maxPricing: cap }]), 'previous_response_id')
  // An alias that also speaks Responses is native, so it is not refused.
  const native = mixedAliases(1, 4, ['openai-chat-completions', 'openai-responses'])
  assert.deepEqual(serviceIds(diagnose([native])), [['glm-5.3'], []])
})

test('a cheaper native alias the buyer excludes does not hide its seller\'s translated alias', () => {
  const seller = mixedAliases(2, 1)
  for (const options of [
    { allowedModels: [{ provider: 'openai', serviceId: 'glm-5.3' }] },
    { allowsPeer: (_request: SerializedHttpRequest, _peer: PeerInfo, target: string | null) => target !== 'openai-responses' },
  ]) assert.deepEqual(serviceIds(diagnose([seller], options)), [[], [[seller.peerId, 'glm-5.3', 'previous_response_id']]])
})

/** A seller of one model over one API, advertising a cached-input price when `cached` is set. */
const sellerOf = (id: string, serviceId: string, protocol: string, cached?: number) => ({
  ...peer, peerId: id.repeat(40) as PeerInfo['peerId'],
  providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: {
    [serviceId]: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, ...(cached === undefined ? {} : { cachedInputUsdPerMillion: cached }) },
  } } },
  providerServiceApiProtocols: { openai: { services: { [serviceId]: [protocol] } } },
}) as PeerInfo
const trusted = { preferences: DEFAULT_MODEL_ROUTING_PREFERENCES }

test('a cached price only a refused seller advertises does not lower a native seller\'s trust', () => {
  const cachedChat = sellerOf('c', 'model-c', 'openai-chat-completions', 0.1)
  for (const peers of [[nativePeer, cachedChat], [cachedChat, nativePeer]]) {
    const found = diagnose(peers, trusted)
    assert.deepEqual(found.candidates.map(candidate => candidate.peerId), [nativePeer.peerId])
    assert.deepEqual(refusedParams(found), [[cachedChat.peerId, 'model-c', 'previous_response_id']])
  }
})

test('a cached price of a seller the buyer excludes does not lower a native seller\'s trust', () => {
  const cachedNative = sellerOf('c', 'model-c', 'openai-responses', 0.1)
  for (const peers of [[nativePeer, cachedNative], [cachedNative, nativePeer]]) {
    for (const options of [
      { allowsPeer: (_request: SerializedHttpRequest, candidate: PeerInfo) => candidate.peerId !== cachedNative.peerId },
      { preferences: { ...DEFAULT_MODEL_ROUTING_PREFERENCES, blockedPeerIds: [cachedNative.peerId] } },
      { preferences: { ...DEFAULT_MODEL_ROUTING_PREFERENCES, allowedPeerIds: [nativePeer.peerId] } },
      { allowedModels: [{ provider: 'openai', serviceId: 'model-n' }] },
    ]) {
      const found = diagnose(peers, { ...trusted, ...options })
      assert.deepEqual(found.candidates.map(candidate => candidate.peerId), [nativePeer.peerId])
    }
    // A native seller the buyer would rank still lowers an uncached paid seller below the minimum.
    assert.deepEqual(diagnose(peers, trusted).candidates.map(candidate => candidate.peerId), [cachedNative.peerId])
  }
})

test('a refused seller without a cached price explains nothing when another refused seller has one', () => {
  const cachedChat = sellerOf('c', 'model-c', 'openai-chat-completions', 0.1)
  for (const peers of [[peer, cachedChat], [cachedChat, peer]]) {
    const found = diagnose(peers, trusted)
    assert.deepEqual(found.candidates, [])
    assert.deepEqual(refusedParams(found), [[cachedChat.peerId, 'model-c', 'previous_response_id']])
  }
})
