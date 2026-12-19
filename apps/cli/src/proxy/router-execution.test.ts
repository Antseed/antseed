import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_MODEL_ROUTING_PREFERENCES, type PeerInfo, type SerializedHttpRequest } from '@antseed/node'
import type { ModelRoutingClientApi } from '@antseed/router-core'
import { RouterCannotRankError } from '@antseed/router-core'
import { eligibleRouterCandidates, executeRouterSelection, type CandidatePool, NoEligibleCandidatesError, requestForRecommendation, resolveRouterRecommendations, RoutingModelsCache } from './router-execution.js'
import { createSchemaProblemLookup } from './routing.js'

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
/** A fixed candidate pool for `executeRouterSelection`. */
const pool = (list = candidates(), schemaRejected: CandidatePool['schemaRejected'] = []) => () => ({ candidates: list, schemaRejected })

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
    getCandidates: pool([candidates()[0]!, { ...candidates()[0]!, serviceId: 'model-b' }]), conversationKey: null,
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

test('a model list refreshed after a 422 stays cached when it leaves nothing to rank', async () => {
  let listCalls = 0
  const client: ModelRoutingClientApi = {
    async listModels() { listCalls++; return [{ id: listCalls === 1 ? 'model-a' : 'model-z' }] },
    async selectRoute() { throw new RouterCannotRankError('cannot rank') },
  }
  const args = { node: unusedNode, client, request, modelsCache: new RoutingModelsCache(), peers: [peer], getCandidates: pool(),
    conversationKey: null, signal: new AbortController().signal, selection: routerSelection }
  await assert.rejects(executeRouterSelection(args), NoEligibleCandidatesError)
  assert.equal(listCalls, 2)
  // The refreshed list is not at fault: it is reused, not fetched again.
  await assert.rejects(executeRouterSelection(args), /can be ranked by this router/)
  assert.equal(listCalls, 2)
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
  await executeRouterSelection({ ...args, getCandidates: pool([base, free, paidCache]) })
  assert.deepEqual(sent, ['free-model'])
  await assert.rejects(executeRouterSelection({ ...args, getCandidates: pool([base]) }), /can be ranked by this router/)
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
  assert.deepEqual(await executeRouterSelection({ node: unusedNode, client, request, peers: [peer], getCandidates: pool(available),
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
  await executeRouterSelection({ node, client, request, peers: [peer], getCandidates: pool(), conversationKey: null,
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
  const args = { node: unusedNode, client, request, peers: [peer], getCandidates: pool(available), conversationKey: null, signal: new AbortController().signal }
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
  const args = { node: unusedNode, client, request, peers: [peer], getCandidates: pool(), conversationKey: null, signal: new AbortController().signal }
  await executeRouterSelection({ ...args, selection: { ...routerSelection, options: { cost_quality_tradeoff: 0 } } })
  await executeRouterSelection({ ...args, selection: routerSelection })
  assert.deepEqual(seen, [0, undefined])
})

test('a declined recommendation fails closed and cancellation applies even if the client ignores it', async () => {
  const client: ModelRoutingClientApi = { listModels: listAll, selectRoute: async () => null }
  const args = { node: unusedNode, client, request, peers: [peer], getCandidates: pool(), conversationKey: null, signal: new AbortController().signal, selection: routerSelection }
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
    peers: [peer], getCandidates: pool(), conversationKey: null, signal: new AbortController().signal,
    selection: { kind: 'router', service: { ...routingService, peerId: 'b'.repeat(40) } },
  }), /selected routing-service peer/)
  assert.equal(sent, false)
})

test('candidate construction enforces buyer restrictions and required parameters', () => {
  assert.equal(eligibleRouterCandidates(request, [peer], [], null, () => false).candidates.length, 0)
  assert.equal(eligibleRouterCandidates(request, [peer], ['tools'], null, () => true).candidates.length, 0)
})

const messagesPeer = { ...peer, peerId: 'b'.repeat(40) as PeerInfo['peerId'], providerServiceApiProtocols: { openai: { services: { 'model-a': ['anthropic-messages'] } } } } as PeerInfo
const jsonModeLookup = () => createSchemaProblemLookup('openai-chat-completions',
  { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }], response_format: { type: 'json_object' } })

test('candidate construction sets aside a seller whose translation would refuse the request schema', () => {
  const schemaProblemFor = jsonModeLookup()
  assert.equal(eligibleRouterCandidates(request, [messagesPeer], [], null, () => true).candidates.length, 1)
  const { candidates: kept, schemaRejected } = eligibleRouterCandidates(request, [messagesPeer], [], null, () => true, { schemaProblemFor })
  assert.equal(kept.length, 0)
  assert.deepEqual(schemaRejected.map(({ candidate, problem }) => [candidate.serviceId, problem.param]), [['model-a', 'response_format']])
  // The policy check judges the protocol the route sends on, and an offer it rules out is not set aside either.
  const targets: unknown[] = []
  assert.deepEqual(eligibleRouterCandidates(request, [messagesPeer], [], null, (_request, _peer, target) => { targets.push(target); return false }, { schemaProblemFor }),
    { candidates: [], schemaRejected: [] })
  assert.deepEqual(targets, ['anthropic-messages'])
  // A seller that speaks the request's own protocol takes it natively, and is never also set aside.
  const both = eligibleRouterCandidates(request, [peer, messagesPeer], [], null, () => true, { schemaProblemFor })
  assert.deepEqual([both.candidates.map(candidate => candidate.peerId), both.schemaRejected.length], [[peer.peerId], 1])
  assert.equal(eligibleRouterCandidates(request, [peer], [], null, () => true, { schemaProblemFor }).schemaRejected.length, 0)
})

test('a seller the schemas rule out never lowers the trust of one that takes them', () => {
  // B advertises a cached-input price, which A lacks; only A can keep the request's schemas.
  const cachedB = {
    ...messagesPeer,
    providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'model-a': { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.5 } } } },
  } as PeerInfo
  const found = eligibleRouterCandidates(request, [peer, cachedB], [], DEFAULT_MODEL_ROUTING_PREFERENCES, () => true, { schemaProblemFor: jsonModeLookup() })
  assert.deepEqual(found.candidates.map(candidate => candidate.peerId), [peer.peerId])
  assert.deepEqual(found.schemaRejected.map(({ candidate }) => candidate.peerId), [cachedB.peerId])
  // Without the schemas both compete, and A's missing cached price counts against it as in automatic routing.
  assert.deepEqual(eligibleRouterCandidates(request, [peer, cachedB], [], DEFAULT_MODEL_ROUTING_PREFERENCES, () => true).candidates.map(candidate => candidate.peerId), [cachedB.peerId])
})

test('a cached-input price the buyer policy rules out still counts against a seller without one, as in automatic routing', () => {
  // C speaks the request's protocol and advertises a cached-input price, but the buyer's policy excludes it.
  const cachedC = {
    ...peer, peerId: 'c'.repeat(40) as PeerInfo['peerId'],
    providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'model-a': { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.5 } } } },
  } as PeerInfo
  const allowsOnlyA = (_request: SerializedHttpRequest, candidate: PeerInfo) => candidate.peerId === peer.peerId
  // A's reputation of 90 halves to 45 without a cached price, below the default minimum of 60, with or without schemas.
  for (const options of [{}, { schemaProblemFor: jsonModeLookup() }]) {
    assert.deepEqual(eligibleRouterCandidates(request, [peer, cachedC], [], DEFAULT_MODEL_ROUTING_PREFERENCES, allowsOnlyA, options).candidates, [])
  }
})

test('a cached price on an offer that could never take the request counts the same with or without schemas', () => {
  // L serves the model only over legacy Completions, which a Chat request never goes to, with a cached-input price.
  const legacyL = {
    ...peer, peerId: 'd'.repeat(40) as PeerInfo['peerId'],
    providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'model-a': { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.5 } } } },
    providerServiceApiProtocols: { openai: { services: { 'model-a': ['openai-completions'] } } },
  } as PeerInfo
  const body = { model: 'antseed', messages: [{ role: 'user', content: 'Hello' }] }
  const poolFor = (extra: Record<string, unknown> | null) => {
    const schemaProblemFor = extra ? createSchemaProblemLookup('openai-chat-completions', { ...body, ...extra }) : undefined
    const found = eligibleRouterCandidates(request, [peer, legacyL], [], DEFAULT_MODEL_ROUTING_PREFERENCES, () => true, { schemaProblemFor })
    return [found.candidates.map(candidate => candidate.peerId), found.schemaRejected.length]
  }
  // A's reputation of 90 halves to 45 without a cached price, below the default minimum of 60, however the request is shaped.
  const plain = poolFor(null)
  assert.deepEqual(plain, [[], 0])
  for (const extra of [{ tools: [] }, { response_format: { type: 'json_object' } }]) assert.deepEqual(poolFor(extra), plain, JSON.stringify(extra))
})

test('an alias the schemas move to another offer of the seller keeps its trust, and its cheaper alias is still blamed', async () => {
  // One seller: a cheaper Messages name with a cached-input price, and a dearer Chat name without one.
  const aliasPeer = {
    ...peer,
    providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: {
      'glm-5-3': { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.5 },
      'glm-5.3': { inputUsdPerMillion: 3, outputUsdPerMillion: 4 },
    } } },
    providerServiceApiProtocols: { openai: { services: { 'glm-5-3': ['anthropic-messages'], 'glm-5.3': ['openai-chat-completions'] } } },
  } as PeerInfo
  const found = eligibleRouterCandidates(request, [aliasPeer], [], DEFAULT_MODEL_ROUTING_PREFERENCES, () => true, { schemaProblemFor: jsonModeLookup() })
  // The Messages name's cached price does not push the Chat name below the trust minimum.
  assert.deepEqual(found.candidates.map(candidate => candidate.serviceId), ['glm-5.3'])
  assert.deepEqual(found.schemaRejected.map(({ candidate, problem }) => [candidate.serviceId, problem.param]), [['glm-5-3', 'response_format']])
  // A router price limit only the cheaper name meets: the schemas are to blame, before any paid ranking.
  let ranked = 0
  const client: ModelRoutingClientApi = {
    listModels: async () => [{ id: '*', maxPricing: { inputUsdPerMillion: 1, cachedInputUsdPerMillion: 1, outputUsdPerMillion: 2 } }],
    async selectRoute() { ranked++; return [] },
  }
  const error = await executeRouterSelection({
    node: unusedNode, client, request, peers: [aliasPeer], getCandidates: () => found,
    conversationKey: null, signal: new AbortController().signal, selection: routerSelection,
  }).then(() => null, (reason: unknown) => reason)
  assert.ok(error instanceof NoEligibleCandidatesError)
  assert.equal(error.schemaProblem?.param, 'response_format')
  assert.equal(ranked, 0)
})

test('a cached price only on a Messages alias lowers no trust, even when that alias is the dearer one', () => {
  // The Messages name is dearer and has a cached-input price; the cheaper Chat name of the same model has none.
  const aliasPeer = {
    ...peer,
    providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: {
      'glm-5-3': { inputUsdPerMillion: 3, outputUsdPerMillion: 4, cachedInputUsdPerMillion: 1 },
      'glm-5.3': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
    } } },
    providerServiceApiProtocols: { openai: { services: { 'glm-5-3': ['anthropic-messages'], 'glm-5.3': ['openai-chat-completions'] } } },
  } as PeerInfo
  // Another seller of reputation 90 with a Chat offer and no cached-input price.
  const other = { ...peer, peerId: 'c'.repeat(40) as PeerInfo['peerId'] } as PeerInfo
  const found = eligibleRouterCandidates(request, [aliasPeer, other], [], DEFAULT_MODEL_ROUTING_PREFERENCES, () => true, { schemaProblemFor: jsonModeLookup() })
  assert.deepEqual(found.candidates.map(candidate => [candidate.peerId, candidate.serviceId]), [[aliasPeer.peerId, 'glm-5.3'], [other.peerId, 'model-a']])
  // One cached offer that also speaks Chat takes the schemas, so a seller without a cached price drops below the minimum.
  const bothProtocols = {
    ...peer, peerId: 'd'.repeat(40) as PeerInfo['peerId'],
    providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'model-a': { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.5 } } } },
    providerServiceApiProtocols: { openai: { services: { 'model-a': ['anthropic-messages', 'openai-chat-completions'] } } },
  } as PeerInfo
  assert.deepEqual(eligibleRouterCandidates(request, [other, bothProtocols], [], DEFAULT_MODEL_ROUTING_PREFERENCES, () => true, { schemaProblemFor: jsonModeLookup() })
    .candidates.map(candidate => candidate.peerId), [bothProtocols.peerId])
})

test('the schemas are blamed only for a destination the router could otherwise rank, before any paid ranking', async () => {
  let ranked = 0
  const rejected = { candidate: { ...candidates()[0]!, peer: messagesPeer, peerId: messagesPeer.peerId }, problem: { param: 'response_format', message: 'No.' } }
  const run = async (catalog: Array<{ id: string; maxPricing?: { inputUsdPerMillion: number; outputUsdPerMillion: number } }>, allowedModels?: Array<{ provider: string; serviceId: string }>) => {
    const client: ModelRoutingClientApi = { listModels: async () => catalog, async selectRoute() { ranked++; return [] } }
    const error = await executeRouterSelection({
      node: unusedNode, client, request, peers: [peer], getCandidates: pool([], [rejected]), conversationKey: null,
      signal: new AbortController().signal, selection: { ...routerSelection, ...(allowedModels ? { allowedModels } : {}) },
    }).then(() => null, (reason: unknown) => reason)
    assert.ok(error instanceof NoEligibleCandidatesError)
    return error.schemaProblem?.param ?? error.message
  }
  assert.equal(await run([{ id: 'model-a' }]), 'response_format')
  assert.equal(await run([{ id: '*' }]), 'response_format')
  // Absent from the catalog, above its price limit or outside the model allow list: the schemas are not at fault.
  assert.match(await run([{ id: 'model-z' }]), /can be ranked by this router/)
  assert.match(await run([{ id: 'model-a', maxPricing: { inputUsdPerMillion: 0.5, outputUsdPerMillion: 0.5 } }]), /can be ranked by this router/)
  assert.match(await run([{ id: '*', maxPricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } }]), /can be ranked by this router/)
  assert.match(await run([{ id: 'model-a' }], [{ provider: 'openai', serviceId: 'model-z' }]), /model allow list/)
  assert.equal(ranked, 0)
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
  const kept = eligibleRouterCandidates(request, [diffPeer], [], DEFAULT_MODEL_ROUTING_PREFERENCES, () => true).candidates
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
    } }, client, request, peers: [peer], getCandidates: pool(), conversationKey: 'chat',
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
    peers: [peer], getCandidates: pool(), conversationKey: null, signal: new AbortController().signal, selection: routerSelection,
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
  const found = eligibleRouterCandidates(request, [aliased, other], [], null, () => true).candidates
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
      node: unusedNode, client, request, peers: [aliased, other], getCandidates: pool(found), conversationKey: null,
      selection: { ...routerSelection, options: { cost_quality_tradeoff: tradeoff } }, signal: new AbortController().signal,
      modelsCache: { get: async () => [{ id: '*' }], invalidate: () => {} } as unknown as RoutingModelsCache,
    })
    assert.deepEqual(sent, [{ serviceId: 'glm-5-3', peerId: aliased.peerId }, { serviceId: 'glm-5-3', peerId: other.peerId }])
    assert.deepEqual(routes, [{ serviceId: 'glm-5-3', peerId: aliased.peerId, provider: 'openai' }])
  }
})
