import assert from 'node:assert/strict'
import test from 'node:test'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { DEFAULT_MODEL_ROUTING_PREFERENCES, type PeerInfo, type RouteCandidate, type SerializedHttpRequest } from '@antseed/node'
import type { ModelRoutingClientApi } from '@antseed/router-core'
import { candidatePricing, RouterCannotRankError } from '@antseed/router-core'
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
    candidates: () => [candidates()[0]!, { ...candidates()[0]!, serviceId: 'model-b' }], conversationKey: null,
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
  const zero = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }
  const free = { ...base, serviceId: 'free-model', ...zero, highestPrices: zero }
  const paidCache = { ...free, serviceId: 'paid-cache', cachedInputUsdPerMillion: 0.1, highestPrices: { ...zero, cachedInputUsdPerMillion: 0.1 } }
  const args = { node: unusedNode, client, request, peers: [peer], conversationKey: null, signal: new AbortController().signal, selection: routerSelection }
  await executeRouterSelection({ ...args, candidates: () => [base, free, paidCache] })
  assert.deepEqual(sent, ['free-model'])
  await assert.rejects(executeRouterSelection({ ...args, candidates: () => [base] }), /can be ranked by this router/)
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
  assert.deepEqual(await executeRouterSelection({ node: unusedNode, client, request, peers: [peer], candidates: () => available,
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
  await executeRouterSelection({ node, client, request, peers: [peer], candidates: () => candidates(), conversationKey: null,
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
  const args = { node: unusedNode, client, request, peers: [peer], candidates: () => available, conversationKey: null, signal: new AbortController().signal }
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
  const args = { node: unusedNode, client, request, peers: [peer], candidates: () => candidates(), conversationKey: null, signal: new AbortController().signal }
  await executeRouterSelection({ ...args, selection: { ...routerSelection, options: { cost_quality_tradeoff: 0 } } })
  await executeRouterSelection({ ...args, selection: routerSelection })
  assert.deepEqual(seen, [0, undefined])
})

test('a declined recommendation fails closed and cancellation applies even if the client ignores it', async () => {
  const client: ModelRoutingClientApi = { listModels: listAll, selectRoute: async () => null }
  const args = { node: unusedNode, client, request, peers: [peer], candidates: () => candidates(), conversationKey: null, signal: new AbortController().signal, selection: routerSelection }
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
    peers: [peer], candidates: () => candidates(), conversationKey: null, signal: new AbortController().signal,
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
    } }, client, request, peers: [peer], candidates: () => candidates(), conversationKey: 'chat',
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
    peers: [peer], candidates: () => candidates(), conversationKey: null, signal: new AbortController().signal, selection: routerSelection,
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
      node: unusedNode, client, request, peers: [aliased, other], candidates: () => found, conversationKey: null,
      selection: { ...routerSelection, options: { cost_quality_tradeoff: tradeoff } }, signal: new AbortController().signal,
      modelsCache: { get: async () => [{ id: '*' }], invalidate: () => {} } as unknown as RoutingModelsCache,
    })
    assert.deepEqual(sent, [{ serviceId: 'glm-5-3', peerId: aliased.peerId }, { serviceId: 'glm-5-3', peerId: other.peerId }])
    assert.deepEqual(routes, [{ serviceId: 'glm-5-3', peerId: aliased.peerId, provider: 'openai' }])
  }
})

test('a router\'s price limit judges every context tier, while the candidate carries the prices of this request', async () => {
  const tiered = {
    ...peer,
    providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: {
      flat: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 },
      tiered: { inputUsdPerMillion: 3, outputUsdPerMillion: 15, contextTiers: [{ aboveInputTokens: 1_000, inputUsdPerMillion: 6, outputUsdPerMillion: 22.5 }] },
    } } },
    providerServiceApiProtocols: { openai: { services: { flat: ['openai-chat-completions'], tiered: ['openai-chat-completions'] } } },
  } as unknown as PeerInfo
  const long = { ...request, body: Buffer.from(JSON.stringify({ model: 'antseed', messages: [{ role: 'user', content: 'Hello there. '.repeat(2_000) }] })) }
  const priceOf = (sent: SerializedHttpRequest) => eligibleRouterCandidates(sent, [tiered], [], null, () => true).find((candidate) => candidate.serviceId === 'tiered')?.inputUsdPerMillion
  assert.equal(priceOf(request), 3)
  assert.equal(priceOf(long), 6)

  const sent: Array<Record<string, unknown>> = []
  const client: ModelRoutingClientApi = {
    listModels: async () => [{ id: '*', maxPricing: { inputUsdPerMillion: 5, cachedInputUsdPerMillion: 5, outputUsdPerMillion: 20 } }],
    async selectRoute(_request, _peers, context) {
      sent.push(...context.candidates.map((candidate) => ({ ...candidate })))
      return [{ serviceId: context.candidates[0]!.serviceId }]
    },
  }
  const available = eligibleRouterCandidates(request, [tiered], [], null, () => true)
  await executeRouterSelection({ node: unusedNode, client, request, peers: [tiered], candidates: () => available, conversationKey: null, signal: new AbortController().signal, selection: routerSelection })
  assert.deepEqual(sent.map((candidate) => candidate['serviceId']), ['flat'])
  assert.equal('highestPrices' in sent[0]!, false)
})

test('a router\'s price limit judges the provider that bills, not one whose name differs only in case', async () => {
  const at = (usd: number) => ({ defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { 'model-a': { inputUsdPerMillion: usd, outputUsdPerMillion: usd } } })
  const chat = { services: { 'model-a': ['openai-chat-completions'] } }
  const seller = (providers: string[]) => ({
    ...peer, providers, providerPricing: { OpenAI: at(9), openai: at(1) }, providerServiceApiProtocols: { OpenAI: chat, openai: chat },
  }) as unknown as PeerInfo
  const limit = { inputUsdPerMillion: 5, cachedInputUsdPerMillion: 5, outputUsdPerMillion: 5 }
  // A request naming either is billed by the first that has the model.
  await assert.rejects(sentToRouter([seller(['OpenAI', 'openai'])], limit), /can be ranked by this router/)
  assert.deepEqual(await sentToRouter([seller(['openai', 'OpenAI'])], limit), ['a/model-a'])
  const [candidate] = eligibleRouterCandidates(request, [seller(['openai', 'OpenAI'])], [], null, () => true)
  assert.equal(candidate?.inputUsdPerMillion, 1)
})

test('a candidate\'s tier follows the body its seller would be sent, not the one the client wrote', () => {
  const flat = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }
  const tiered = { ...flat, contextTiers: [{ aboveInputTokens: 1_000, inputUsdPerMillion: 9, outputUsdPerMillion: 9 }] }
  const seller = (id: string, protocol: string) => ({
    ...peer, peerId: id.repeat(40), providerPricing: { openai: { defaults: flat, services: { 'model-a': tiered } } },
    providerServiceApiProtocols: { openai: { services: { 'model-a': [protocol] } } },
  }) as unknown as PeerInfo
  // Chat Completions tool messages take text only, so the image goes to the Messages seller alone.
  const withToolImage: SerializedHttpRequest = { ...request, path: '/v1/messages', body: Buffer.from(JSON.stringify({ model: 'antseed', max_tokens: 100, messages: [
    { role: 'user', content: 'Look' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'look', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'Seen' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(8_000) } }] }] },
  ] })) }
  const priced = eligibleRouterCandidates(withToolImage, [seller('b', 'anthropic-messages'), seller('c', 'openai-chat-completions')], [], null, () => true)
  assert.deepEqual(priced.map(({ peerId, inputUsdPerMillion }) => [peerId[0], inputUsdPerMillion]), [['b', 9], ['c', 1]])
})

test('the cached-input penalty follows the prices of the tier a request reaches', () => {
  const base = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }
  const cached = { cachedInputUsdPerMillion: 0.1 }
  const tier = (prices: object) => ({ contextTiers: [{ aboveInputTokens: 1_000, ...base, ...prices }] })
  const seller = (id: string, prices: object) => ({ ...peer, peerId: id.repeat(40), providerPricing: { openai: { defaults: base, services: { 'model-a': { ...base, ...prices } } } } }) as unknown as PeerInfo
  const long = { ...request, body: Buffer.from(JSON.stringify({ model: 'antseed', messages: [{ role: 'user', content: 'Hello there. '.repeat(2_000) }] })) }
  // Trust 90, or 45 for a seller without the discount another one offers.
  const allowed = (sent: SerializedHttpRequest, sellers: PeerInfo[]) =>
    eligibleRouterCandidates(sent, sellers, [], { ...DEFAULT_MODEL_ROUTING_PREFERENCES, minTrustScore: 60 }, () => true).map((candidate) => candidate.peerId[0])
  const always = seller('b', { ...cached, ...tier(cached) })
  const longOnly = seller('c', tier(cached))
  const shortOnly = seller('d', { ...cached, ...tier({}) })
  const never = seller('e', {})
  assert.deepEqual(allowed(request, [always, longOnly, shortOnly]), ['b', 'd'])
  assert.deepEqual(allowed(long, [always, longOnly, shortOnly]), ['b', 'c'])
  // Nobody discounts cache hits at this length, so nobody is marked down.
  assert.deepEqual(allowed(long, [shortOnly, never]), ['d', 'e'])
})

test('candidates are collected without keeping a copy of the request for every service', () => {
  setFlagsFromString('--expose-gc')
  const collectGarbage = runInNewContext('gc') as () => void
  const ids = Array.from({ length: 24 }, (_, i) => `model-${i}`)
  const price = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }
  const seller = {
    ...peer,
    providerPricing: { openai: { defaults: price, services: Object.fromEntries(ids.map((id) => [id, price])) } },
    providerServiceApiProtocols: { openai: { services: Object.fromEntries(ids.map((id) => [id, ['openai-chat-completions']])) } },
  } as unknown as PeerInfo
  const large = { ...request, body: Buffer.from(JSON.stringify({ model: 'antseed', messages: [{ role: 'user', content: 'x'.repeat(1024 * 1024) }] })) }
  const held: number[] = []
  const found = eligibleRouterCandidates(large, [seller], [], null, () => {
    collectGarbage()
    held.push(process.memoryUsage().arrayBuffers)
    return true
  })
  assert.equal(found.length, ids.length)
  const grownMiB = (held.at(-1)! - held[0]!) / 1024 / 1024
  assert.ok(grownMiB < 4, `holds ${grownMiB.toFixed(1)} MiB more after ${ids.length} services`)
})

test('an offer the request excludes does not mark down one it allows for having no cached price', () => {
  const base = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }
  const seller = (id: string, provider: string, prices: object) => ({
    ...peer, peerId: id.repeat(40), providers: [provider],
    providerPricing: { [provider]: { defaults: base, services: { 'model-a': { ...base, ...prices } } } },
    providerServiceApiProtocols: { [provider]: { services: { 'model-a': ['openai-chat-completions'] } } },
  }) as unknown as PeerInfo
  const plain = seller('b', 'openai', {})
  const discounted = seller('c', 'other', { cachedInputUsdPerMillion: 0.1 })
  // Trust 90, or 45 for a seller without the discount another one offers.
  const allowed = (headers: Record<string, string>, allowsPeer: (id: string) => boolean) =>
    eligibleRouterCandidates({ ...request, headers: { ...request.headers, ...headers } }, [plain, discounted], [], { ...DEFAULT_MODEL_ROUTING_PREFERENCES, minTrustScore: 60 }, (_request, { peerId }) => allowsPeer(peerId))
      .map((candidate) => candidate.peerId[0])
  assert.deepEqual(allowed({}, () => true), ['c'])
  assert.deepEqual(allowed({ 'x-antseed-provider': 'openai' }, () => true), ['b'])
  assert.deepEqual(allowed({}, (id) => id === plain.peerId), ['b'])
})

test('a router ranks a seller whose cache writes cost more than input by the cache-write price', () => {
  const seller = (id: string, prices: object) => ({ ...peer, peerId: id.repeat(40), providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'model-a': { outputUsdPerMillion: 2, ...prices } } } } }) as unknown as PeerInfo
  const found = eligibleRouterCandidates(request, [seller('b', { inputUsdPerMillion: 1, cacheWriteUsdPerMillion: 2 }), seller('c', { inputUsdPerMillion: 1.5 })], [], null, () => true)
  // Cache hits are still billed at the seller's input price.
  assert.deepEqual(found.map(candidatePricing), [
    { inputUsdPerMillion: 2, cachedInputUsdPerMillion: 1, outputUsdPerMillion: 2 },
    { inputUsdPerMillion: 1.5, cachedInputUsdPerMillion: 1.5, outputUsdPerMillion: 2 },
  ])
})

test('a router\'s price limit judges the input price it is sent, on every level', async () => {
  const peers = (prices: object) => [{ ...peer, providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'model-a': { inputUsdPerMillion: 1, outputUsdPerMillion: 2, ...prices } } } } }] as unknown as PeerInfo[]
  const ranked = async (prices: object, input: number) => {
    const sent: RouteCandidate[] = []
    const client = {
      listModels: async () => [{ id: 'model-a', maxPricing: { inputUsdPerMillion: input, cachedInputUsdPerMillion: 1 } }],
      selectRoute: async (_request: unknown, _peers: unknown, context: { candidates: RouteCandidate[] }) => { sent.push(...context.candidates); return [{ serviceId: 'model-a' }] },
    } as unknown as ModelRoutingClientApi
    const candidates = eligibleRouterCandidates(request, peers(prices), [], null, () => true)
    await executeRouterSelection({ node: { sendRequest: async () => { throw new Error('unused') } }, client, request, peers: peers(prices), candidates: () => candidates, conversationKey: null, selection: routerSelection, signal: AbortSignal.timeout(1_000) })
      .catch((error: Error) => { assert.match(error.message, /can be ranked/) })
    return sent.map(candidatePricing)
  }
  const writes = { cacheWriteUsdPerMillion: 2 }
  assert.deepEqual(await ranked(writes, 1.5), [])
  // The cached price it falls back to is the input price, not the cache-write price.
  assert.deepEqual(await ranked(writes, 2), [{ inputUsdPerMillion: 2, cachedInputUsdPerMillion: 1, outputUsdPerMillion: 2 }])
  assert.deepEqual(await ranked({ contextTiers: [{ aboveInputTokens: 900_000, inputUsdPerMillion: 1, outputUsdPerMillion: 2, cacheWriteUsdPerMillion: 2 }] }, 1.5), [])
})

test('a cached price of another model, or of one the router may not pick, does not mark down a seller', () => {
  const seller = (id: string, services: Record<string, object>) => ({
    ...peer, peerId: id.repeat(40),
    providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: Object.fromEntries(Object.entries(services).map(([name, prices]) => [name, { inputUsdPerMillion: 1, outputUsdPerMillion: 2, ...prices }])) } },
    providerServiceApiProtocols: { openai: { services: Object.fromEntries(Object.keys(services).map((name) => [name, ['openai-chat-completions']])) } },
  }) as unknown as PeerInfo
  const cached = { cachedInputUsdPerMillion: 0.1 }
  const found = (peers: PeerInfo[], allowedModels?: Array<{ provider: string; serviceId: string }>) =>
    eligibleRouterCandidates(request, peers, [], { ...DEFAULT_MODEL_ROUTING_PREFERENCES, minTrustScore: 60 }, () => true, { ...(allowedModels ? { allowedModels } : {}) })
      .map((candidate) => `${candidate.peerId[0]}/${candidate.serviceId}`)
  assert.deepEqual(found([seller('b', { 'model-a': {} }), seller('c', { 'model-b': cached })]), ['b/model-a', 'c/model-b'])
  // One model under two names: only the first is allowed.
  const names = [seller('b', { 'model-a': {} }), seller('c', { 'Model-A': cached })]
  assert.deepEqual(found(names), ['c/Model-A'])
  assert.deepEqual(found(names, [{ provider: 'openai', serviceId: 'model-a' }]), ['b/model-a'])
})

/** Sellers of one model on one provider, each under the names and prices given for it. */
const sellersOf = (sellers: Record<string, Record<string, object>>) => Object.entries(sellers).map(([id, services]) => ({
  ...peer, peerId: id.repeat(40),
  providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services } },
  providerServiceApiProtocols: { openai: { services: Object.fromEntries(Object.keys(services).map((name) => [name, ['openai-chat-completions']])) } },
})) as unknown as PeerInfo[]

/** The candidates a router that lists every model up to `maxPricing` is asked to rank. */
async function sentToRouter(peers: PeerInfo[], maxPricing: object, options: { minTrustScore?: number; blockedPeerIds?: string[]; selection?: object } = {}): Promise<string[]> {
  const sent: string[] = []
  const client = {
    listModels: async () => [{ id: '*', maxPricing }],
    selectRoute: async (_request: unknown, _peers: unknown, context: { candidates: RouteCandidate[] }) => {
      sent.push(...context.candidates.map(({ peerId, serviceId }) => `${peerId[0]}/${serviceId}`))
      return [{ serviceId: context.candidates[0]!.serviceId }]
    },
  } as unknown as ModelRoutingClientApi
  const selection = { ...routerSelection, ...options.selection } as typeof routerSelection & { allowedModels?: Array<{ provider: string; serviceId: string }> }
  await executeRouterSelection({
    node: unusedNode, client, request, peers, conversationKey: null, signal: new AbortController().signal, selection,
    candidates: (routerTakes) => eligibleRouterCandidates(request, peers, [], { ...DEFAULT_MODEL_ROUTING_PREFERENCES, minTrustScore: options.minTrustScore ?? 0, blockedPeerIds: options.blockedPeerIds ?? [] }, () => true, { routerTakes, allowedModels: selection.allowedModels }),
  })
  return sent
}

test('the buyer\'s policies judge a candidate on the protocol it will be sent on', () => {
  const [seller] = sellersOf({ b: { 'model-a': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } })
  seller!.providerServiceApiProtocols = { openai: { services: { 'model-a': ['anthropic-messages'] } } }
  const seen: unknown[] = []
  eligibleRouterCandidates(request, [seller!], [], null, (_request, _peer, targetProtocol) => { seen.push(targetProtocol); return true })
  assert.deepEqual(seen, ['anthropic-messages'])
})

test('a seller that charges only for cache writes is not a free one', async () => {
  const sellers = sellersOf({
    b: { 'model-a': { inputUsdPerMillion: 0, outputUsdPerMillion: 0, cacheWriteUsdPerMillion: 1 } },
    c: { 'model-a': { inputUsdPerMillion: 1, outputUsdPerMillion: 1, cachedInputUsdPerMillion: 0.1 } },
  })
  assert.deepEqual(await sentToRouter(sellers, { inputUsdPerMillion: 5, cachedInputUsdPerMillion: 5, outputUsdPerMillion: 5 }, { minTrustScore: 60 }), ['c/model-a'])
})

test('a name of a model over the router\'s price limit does not hide the seller\'s other name within it', async () => {
  const tiered = { inputUsdPerMillion: 1, outputUsdPerMillion: 1, contextTiers: [{ aboveInputTokens: 200_000, inputUsdPerMillion: 8, outputUsdPerMillion: 8 }] }
  const flat = { inputUsdPerMillion: 3, outputUsdPerMillion: 3 }
  const sellers = sellersOf({ b: { 'glm-5.3': flat, 'glm-5-3': tiered } })
  assert.deepEqual(await sentToRouter(sellers, { inputUsdPerMillion: 5, cachedInputUsdPerMillion: 5, outputUsdPerMillion: 5 }), ['b/glm-5.3'])
  // Nor does one outside the buyer's own model allow list.
  const allowedModels = [{ provider: 'openai', serviceId: 'glm-5.3' }]
  assert.deepEqual(await sentToRouter(sellers, { inputUsdPerMillion: 9, cachedInputUsdPerMillion: 9, outputUsdPerMillion: 9 }, { selection: { allowedModels } }), ['b/glm-5.3'])
  await assert.rejects(sentToRouter(sellers, { inputUsdPerMillion: 2, cachedInputUsdPerMillion: 2, outputUsdPerMillion: 2 }, { selection: { allowedModels } }), /can be ranked by this router/)
})

test('a cached price does not mark down another seller when the router or the buyer\'s block list refuses the one that has it', async () => {
  const base = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }
  const cached = { ...base, cachedInputUsdPerMillion: 0.1 }
  const limit = { inputUsdPerMillion: 5, cachedInputUsdPerMillion: 5, outputUsdPerMillion: 5 }
  // Trust 90, or 45 for a seller without the discount another one offers.
  const sent = (discounted: object, blockedPeerIds: string[] = []) =>
    sentToRouter(sellersOf({ b: { 'model-a': base }, c: { 'model-a': discounted } }), limit, { minTrustScore: 60, blockedPeerIds })
  assert.deepEqual(await sent(cached), ['c/model-a'])
  assert.deepEqual(await sent({ ...cached, contextTiers: [{ aboveInputTokens: 200_000, inputUsdPerMillion: 8, outputUsdPerMillion: 8 }] }), ['b/model-a'])
  assert.deepEqual(await sent(cached, ['c'.repeat(40)]), ['b/model-a'])
})
