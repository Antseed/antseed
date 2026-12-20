import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_MODEL_ROUTING_PREFERENCES, type PeerInfo, type SerializedHttpRequest } from '@antseed/node'
import type { ModelRoutingClientApi } from '@antseed/router-core'
import { ModelRoutingClient, RouterCannotRankError } from '@antseed/router-core'
import { eligibleRouterCandidates, executeRouterSelection, orderRouterRecommendations, requestForRecommendation, resolveRouterRecommendations, RoutingModelsCache } from './router-execution.js'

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
/** The recommendations `executeRouterSelection` resolved, without the candidates it listed. */
const recommend = async (args: Parameters<typeof executeRouterSelection>[0]) => (await executeRouterSelection(args)).recommendations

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
  assert.deepEqual(await recommend(args), [{ serviceId: 'model-a', provider: 'openai' }])
  await executeRouterSelection(args)
  assert.equal(listCalls, 1)
  assert.deepEqual(seen, [['model-a'], ['model-a']])
  unrankableOnce = true
  models = ['model-a', 'model-b']
  const retried = await executeRouterSelection(args)
  assert.deepEqual(retried.recommendations, [{ serviceId: 'model-a', provider: 'openai' }])
  assert.equal(listCalls, 2)
  // The listed candidates are the retry's, ranked from the refreshed model list.
  assert.deepEqual(seen.slice(2), [['model-a'], ['model-a', 'model-b']])
  assert.deepEqual(retried.listedCandidates.map(candidate => candidate.serviceId), ['model-a', 'model-b'])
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
  assert.deepEqual(await recommend({ node: unusedNode, client, request, peers: [peer], candidates: available,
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
  assert.deepEqual(await recommend({ ...args, selection: { ...routerSelection, allowedModels } }), [{ serviceId: 'model-a', provider: 'openai' }])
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
    const routes = await recommend({
      node: unusedNode, client, request, peers: [aliased, other], candidates: found, conversationKey: null,
      selection: { ...routerSelection, options: { cost_quality_tradeoff: tradeoff } }, signal: new AbortController().signal,
      modelsCache: { get: async () => [{ id: '*' }], invalidate: () => {} } as unknown as RoutingModelsCache,
    })
    assert.deepEqual(sent, [{ serviceId: 'glm-5-3', peerId: aliased.peerId }, { serviceId: 'glm-5-3', peerId: other.peerId }])
    assert.deepEqual(routes, [{ serviceId: 'glm-5-3', peerId: aliased.peerId, provider: 'openai' }])
  }
})

const screenshotTurn = (withScreenshot: boolean): SerializedHttpRequest => ({
  ...request, path: '/v1/messages', headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
  body: Buffer.from(JSON.stringify({ model: 'antseed', max_tokens: 100, messages: [
    { role: 'user', content: 'Show me the screenshot.' },
    ...(withScreenshot ? [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'screenshot', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } },
      ] }] },
    ] : []),
  ] })),
})
const attachmentSeller = (id: string, serviceId: string, usd: number, inputs: Array<'text' | 'image'>) => ({
  ...peer, peerId: id.repeat(40) as PeerInfo['peerId'],
  providerPricing: { openai: { defaults: { inputUsdPerMillion: usd, outputUsdPerMillion: usd }, services: { [serviceId]: { inputUsdPerMillion: usd, outputUsdPerMillion: usd } } } },
  providerServiceApiProtocols: { openai: { services: { [serviceId]: ['openai-chat-completions'] } } },
  providerServiceCapabilities: { openai: { services: { [serviceId]: { inputs } } } },
}) as PeerInfo

test('paid routing ranks every eligible candidate and tries the ones that keep the request attachments first', async () => {
  const screenshot = screenshotTurn(true)
  const imageSeller = attachmentSeller('b', 'model-vision', 5, ['text', 'image'])
  const textSeller = attachmentSeller('c', 'model-a', 1, ['text'])
  const peers = [imageSeller, textSeller]
  const found = eligibleRouterCandidates(screenshot, peers, [], null, () => true, { attachmentModalities: ['image'] })
  assert.deepEqual(found.map(candidate => [candidate.serviceId, candidate.lostAttachments, candidate.free]), [['model-vision', 0, false], ['model-a', 1, false]])

  let sent: ReadonlyArray<{ serviceId: string }> = []
  let maxPricing: { inputUsdPerMillion: number; cachedInputUsdPerMillion: number; outputUsdPerMillion: number } | undefined
  const client: ModelRoutingClientApi = {
    listModels: async () => [{ id: '*', ...(maxPricing ? { maxPricing } : {}) }],
    // A router that ranks the cheapest first: the text-only route ahead of the one that keeps the screenshot.
    async selectRoute(_request, _peers, context) {
      sent = context.candidates
      return [...context.candidates].sort((a, b) => a.inputUsdPerMillion - b.inputUsdPerMillion).map(({ serviceId }) => ({ serviceId }))
    },
  }
  const args = { node: unusedNode, client, request: screenshot, peers, candidates: found, conversationKey: null,
    signal: new AbortController().signal, selection: routerSelection }
  // The router's order is kept, and its ranks travel with the attachment order.
  const recommended = await recommend(args)
  assert.deepEqual(recommended, [
    { serviceId: 'model-a', provider: 'openai' },
    { serviceId: 'model-vision', provider: 'openai' },
  ])
  assert.deepEqual(orderRouterRecommendations(recommended, found).map(({ recommendation, rank }) => [recommendation.serviceId, rank]),
    [['model-vision', 2], ['model-a', 1]])
  assert.deepEqual(sent.map(candidate => candidate.serviceId), ['model-vision', 'model-a'])
  assert.deepEqual(sent.map(candidate => Object.keys(candidate).filter(key => key === 'peer' || key === 'lostAttachments' || key === 'free')), [[], []])

  // Left out by the allow list or the router's price limit, the preserving seller yields to the text-only one.
  const allowedModels = [{ provider: 'openai', serviceId: 'model-a' }]
  assert.deepEqual(await recommend({ ...args, selection: { ...routerSelection, allowedModels } }), [{ serviceId: 'model-a', provider: 'openai' }])
  maxPricing = { inputUsdPerMillion: 2, cachedInputUsdPerMillion: 2, outputUsdPerMillion: 2 }
  assert.deepEqual(await recommend({ ...args, modelsCache: new RoutingModelsCache(0) }), [{ serviceId: 'model-a', provider: 'openai' }])

  // One seller and provider naming one model twice: a cheap text-only name and a pricier one that takes images.
  const aliased = {
    ...peer,
    providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: {
      'glm-5-3': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
      'glm-5.3': { inputUsdPerMillion: 3, outputUsdPerMillion: 3 },
    } } },
    providerServiceApiProtocols: { openai: { services: { 'glm-5-3': ['openai-chat-completions'], 'glm-5.3': ['openai-chat-completions'] } } },
    providerServiceCapabilities: { openai: { services: { 'glm-5-3': { inputs: ['text'] }, 'glm-5.3': { inputs: ['text', 'image'] } } } },
  } as PeerInfo
  // Both names stay candidates at their own price, so a limit that rules out the image name leaves the text one.
  const aliases = eligibleRouterCandidates(screenshot, [aliased], [], null, () => true, { attachmentModalities: ['image'] })
  assert.deepEqual(aliases.map(candidate => [candidate.serviceId, candidate.inputUsdPerMillion, candidate.lostAttachments]).sort(),
    [['glm-5-3', 1, 1], ['glm-5.3', 3, 0]])
  const aliasArgs = { ...args, peers: [aliased], candidates: aliases, modelsCache: new RoutingModelsCache(0) }
  assert.deepEqual(await recommend(aliasArgs), [{ serviceId: 'glm-5-3', provider: 'openai' }])
  maxPricing = undefined
  const aliasRecommended = await recommend({ ...aliasArgs, modelsCache: new RoutingModelsCache(0) })
  assert.deepEqual(aliasRecommended, [
    { serviceId: 'glm-5-3', provider: 'openai' },
    { serviceId: 'glm-5.3', provider: 'openai' },
  ])
  assert.deepEqual(orderRouterRecommendations(aliasRecommended, aliases).map(({ recommendation, rank }) => [recommendation.serviceId, rank]),
    [['glm-5.3', 2], ['glm-5-3', 1]])

  // A buyer limit on the image name keeps the text one, at its own price.
  const sentModel = (candidateRequest: SerializedHttpRequest) => (JSON.parse(Buffer.from(candidateRequest.body).toString('utf8')) as { model: string }).model
  const capped = eligibleRouterCandidates(screenshot, [aliased], [], null, (policyRequest) => sentModel(policyRequest) !== 'glm-5.3', { attachmentModalities: ['image'] })
  assert.deepEqual(capped.map(candidate => [candidate.serviceId, candidate.inputUsdPerMillion, candidate.lostAttachments]), [['glm-5-3', 1, 1]])
  assert.deepEqual(await recommend({ ...aliasArgs, candidates: capped, modelsCache: new RoutingModelsCache(0) }),
    [{ serviceId: 'glm-5-3', provider: 'openai' }])
})

test('a model-only recommendation is ordered by the sellers the router was offered, not one its price limit left out', async () => {
  const screenshot = screenshotTurn(true)
  // model-a: an expensive seller that keeps the screenshot and a cheap text-only one; model-vision keeps it at a mid price.
  const expensiveVision = attachmentSeller('b', 'model-a', 5, ['text', 'image'])
  const cheapText = attachmentSeller('c', 'model-a', 1, ['text'])
  const midVision = attachmentSeller('d', 'model-vision', 2, ['text', 'image'])
  const peers = [expensiveVision, cheapText, midVision]
  const found = eligibleRouterCandidates(screenshot, peers, [], null, () => true, { attachmentModalities: ['image'] })
  const client: ModelRoutingClientApi = {
    listModels: async () => [{ id: '*', maxPricing: { inputUsdPerMillion: 3, cachedInputUsdPerMillion: 3, outputUsdPerMillion: 3 } }],
    // Ranks the cheapest model first and names no seller.
    async selectRoute(_request, _peers, context) {
      return [...context.candidates].sort((a, b) => a.inputUsdPerMillion - b.inputUsdPerMillion).map(({ serviceId }) => ({ serviceId }))
    },
  }
  const { recommendations: recommended, listedCandidates: listed } = await executeRouterSelection({ node: unusedNode, client, request: screenshot,
    peers, candidates: found, conversationKey: null, signal: new AbortController().signal, selection: routerSelection, modelsCache: new RoutingModelsCache(0) })
  assert.deepEqual(listed.map(candidate => [candidate.peerId, candidate.serviceId]).sort(),
    [[cheapText.peerId, 'model-a'], [midVision.peerId, 'model-vision']])
  // The expensive seller of model-a was never offered, so model-a drops the screenshot.
  assert.deepEqual(orderRouterRecommendations(recommended, listed).map(({ recommendation, rank, lostAttachments }) => [recommendation.serviceId, rank, lostAttachments]),
    [['model-vision', 2, 0], ['model-a', 1, 1]])
})

test('recommendations that drop as many attachments keep the router order and rank', () => {
  const route = (peerId: string, serviceId: string, lostAttachments: number, free = false) => ({
    peerId, provider: 'openai', serviceId, inputUsdPerMillion: 1, outputUsdPerMillion: 1, lostAttachments, free,
  })
  const b = 'b'.repeat(40)
  const c = 'c'.repeat(40)
  const d = 'd'.repeat(40)
  const available = [route(b, 'model-a', 1, true), route(c, 'model-vision', 0), route(d, 'model-vision', 0), route(b, 'model-b', 1)]
  const recommended = resolveRouterRecommendations([
    { serviceId: 'model-b', peerId: b },
    { serviceId: 'model-vision', peerId: d },
    { serviceId: 'model-a', peerId: b },
    { serviceId: 'model-vision', peerId: c },
  ], available)
  // Resolving keeps the router's order; ordering moves the routes that keep the attachments first.
  assert.deepEqual(recommended.map(({ serviceId, peerId }) => [serviceId, peerId]),
    [['model-b', b], ['model-vision', d], ['model-a', b], ['model-vision', c]])
  assert.deepEqual(orderRouterRecommendations(recommended, available), [
    { recommendation: { serviceId: 'model-vision', provider: 'openai', peerId: d }, rank: 2, lostAttachments: 0, free: false },
    { recommendation: { serviceId: 'model-vision', provider: 'openai', peerId: c }, rank: 4, lostAttachments: 0, free: false },
    { recommendation: { serviceId: 'model-b', provider: 'openai', peerId: b }, rank: 1, lostAttachments: 1, free: false },
    { recommendation: { serviceId: 'model-a', provider: 'openai', peerId: b }, rank: 3, lostAttachments: 1, free: true },
  ])
  // A model-only pick matching several sellers counts the one that keeps the most.
  const modelOnly = [route(b, 'model-a', 1), route(c, 'model-vision', 1), route(d, 'model-vision', 0)]
  assert.deepEqual(orderRouterRecommendations(resolveRouterRecommendations([{ serviceId: 'model-a' }, { serviceId: 'model-vision' }], modelOnly), modelOnly)
    .map(({ recommendation, rank }) => [recommendation.serviceId, rank]), [['model-vision', 2], ['model-a', 1]])
})

const irpRouterId = 'e'.repeat(40)
const irpRouterPeer = { peerId: irpRouterId, lastSeen: Date.now(), providers: ['routing-vendor'], metadata: { version: 12, peerId: irpRouterId, providers: [{
  provider: 'routing-vendor', services: ['route'], defaultPricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }, maxConcurrency: 1, currentLoad: 0,
  serviceApiProtocols: { route: ['irp-suggest'] },
}] } } as unknown as PeerInfo
const irpSelection = { kind: 'router' as const, service: { peerId: irpRouterId, provider: 'routing-vendor', serviceId: 'route' } }
const anyModel = { get: async () => [{ id: '*' }], invalidate: () => {} } as unknown as RoutingModelsCache

/**
 * A real `ModelRoutingClient` buying from an IRP router that ranks the cheapest first and keeps the first
 * `keep` (all when unset). `turn` runs one request of the user turn and returns its tried order with ranks.
 */
function irpRouter(peers: PeerInfo[], options: { keep?: number; modelsCache?: RoutingModelsCache } = {}) {
  const state = { purchases: 0 }
  const node = { sendRequest: async (_target: PeerInfo, serviceRequest: SerializedHttpRequest) => {
    state.purchases++
    const body = JSON.parse(Buffer.from(serviceRequest.body).toString('utf8')) as { routing: { candidates: Array<{ id: string; pricing: { input: number } }> } }
    const ranked = [...body.routing.candidates].sort((a, b) => a.pricing.input - b.pricing.input)
      .slice(0, options.keep).map(candidate => ({ candidate_id: candidate.id }))
    return { requestId: serviceRequest.requestId, statusCode: 200, headers: {}, body: Buffer.from(JSON.stringify({
      id: 'rank-1', object: 'routing.ranking', created: 1, router: { id: 'routing-vendor', version: '1' }, ranked,
    })) }
  } }
  const client = new ModelRoutingClient()
  const turn = async (withScreenshot: boolean) => {
    const turnRequest = screenshotTurn(withScreenshot)
    const candidates = eligibleRouterCandidates(turnRequest, peers, [], null, () => true, { attachmentModalities: withScreenshot ? ['image'] : [] })
    const { recommendations, listedCandidates } = await executeRouterSelection({
      node, client, request: turnRequest, peers: [irpRouterPeer, ...peers], conversationKey: 'chat-1', selection: irpSelection,
      modelsCache: options.modelsCache ?? anyModel, signal: new AbortController().signal, candidates,
    })
    return orderRouterRecommendations(recommendations, listedCandidates).map(({ recommendation, rank }) => [recommendation, rank])
  }
  return { state, turn }
}

test('a ranking reused for the next request of the turn is tried in attachment-keeping order', async () => {
  const imageSeller = attachmentSeller('b', 'model-vision', 5, ['text', 'image'])
  const textSeller = attachmentSeller('c', 'model-a', 1, ['text'])
  const router = irpRouter([imageSeller, textSeller])
  const textSellerRoute = { serviceId: 'model-a', peerId: textSeller.peerId, provider: 'openai' }
  const imageSellerRoute = { serviceId: 'model-vision', peerId: imageSeller.peerId, provider: 'openai' }
  // The router ranks the cheapest first: the text-only seller, then the one that takes images.
  assert.deepEqual(await router.turn(false), [[textSellerRoute, 1], [imageSellerRoute, 2]])
  // The tool's screenshot continues the same user turn: the saved ranking is reused, not bought again.
  assert.deepEqual(await router.turn(true), [[imageSellerRoute, 2], [textSellerRoute, 1]])
  assert.equal(router.state.purchases, 1)
})

test('a seller name the cached ranking never saw is ranked once when it would keep the attachments', async () => {
  // One seller names one model twice: a cheap text-only name and a pricier one that takes images.
  const aliased = {
    ...peer,
    providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: {
      'glm-5-3': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
      'glm-5.3': { inputUsdPerMillion: 3, outputUsdPerMillion: 3 },
    } } },
    providerServiceApiProtocols: { openai: { services: { 'glm-5-3': ['openai-chat-completions'], 'glm-5.3': ['openai-chat-completions'] } } },
    providerServiceCapabilities: { openai: { services: { 'glm-5-3': { inputs: ['text'] }, 'glm-5.3': { inputs: ['text', 'image'] } } } },
  } as PeerInfo
  const text = { serviceId: 'glm-5-3', peerId: aliased.peerId, provider: 'openai' }
  const vision = { serviceId: 'glm-5.3', peerId: aliased.peerId, provider: 'openai' }

  // A text-only turn ranks the seller's cheapest name; its screenshot lists the image name too, so the
  // turn buys one new ranking, and the next screenshot reuses it.
  const full = irpRouter([aliased])
  assert.deepEqual(await full.turn(false), [[text, 1]])
  assert.equal(full.state.purchases, 1)
  assert.deepEqual(await full.turn(true), [[vision, 2], [text, 1]])
  assert.equal(full.state.purchases, 2)
  assert.deepEqual(await full.turn(true), [[vision, 2], [text, 1]])
  assert.equal(full.state.purchases, 2)

  // A router that answers with the text name alone is still taken, and not asked again for the same offers.
  const partial = irpRouter([aliased], { keep: 1 })
  await partial.turn(false)
  assert.deepEqual(await partial.turn(true), [[text, 1]])
  assert.deepEqual(await partial.turn(true), [[text, 1]])
  assert.equal(partial.state.purchases, 2)

  // The image name over the router's price limit is never listed: nothing better to rank, so the ranking is reused.
  const capped = irpRouter([aliased], { modelsCache: { get: async () => [{ id: '*', maxPricing: { inputUsdPerMillion: 2, cachedInputUsdPerMillion: 2, outputUsdPerMillion: 2 } }],
    invalidate: () => {} } as unknown as RoutingModelsCache })
  await capped.turn(false)
  assert.deepEqual(await capped.turn(true), [[text, 1]])
  assert.equal(capped.state.purchases, 1)
})
