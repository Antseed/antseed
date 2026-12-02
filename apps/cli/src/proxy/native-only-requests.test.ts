/**
 * Requests only a seller of the client's own API can serve (an endpoint other than the generation,
 * state the client's provider holds, a cache prewarm the target cannot express, an output limit of
 * zero) never reach a seller through a protocol translation: translated, each became a paid
 * generation the client did not ask for. A native seller still takes them; with none, the buyer
 * answers 400 in the client API's error shape (a Messages thread continue: 404 thread_not_found) and
 * dispatches nothing.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { PeerInfo, SerializedHttpRequest } from '@antseed/node'
import { BuyerProxy } from './buyer-proxy.js'
import { eligibleRouterCandidates } from './router-execution.js'
import { selectCandidatePeersForRouting } from './routing.js'
import { invokeProxy, makeProxyRequest } from './proxy-test-support.js'

type Protocol = 'openai-chat-completions' | 'openai-responses' | 'anthropic-messages'

/** A seller of `model-a` that speaks only `protocol`. */
function makeSeller(seed: string, provider: string, protocol: Protocol, price = 1, reputation = 80): PeerInfo {
  const pricing = { inputUsdPerMillion: price, outputUsdPerMillion: price * 2 }
  return {
    peerId: seed.repeat(40).slice(0, 40) as PeerInfo['peerId'],
    lastSeen: Date.now(),
    providers: [provider],
    reputationScore: reputation,
    providerPricing: { [provider]: { defaults: pricing, services: { 'model-a': pricing } } },
    providerServiceApiProtocols: { [provider]: { services: { 'model-a': [protocol] } } },
  } as PeerInfo
}

function makeProxy(
  peers: PeerInfo[],
  router: { allowsPeerForPolicy: (request: SerializedHttpRequest, peer: PeerInfo) => boolean; onResult: () => void } | null = null,
): { proxy: BuyerProxy; dispatched: Array<{ peerId: string; request: SerializedHttpRequest }> } {
  const proxy = new BuyerProxy({
    adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
    port: 0,
    dataDir: '/tmp/antseed-test',
    node: { router } as any,
  })
  ;(proxy as any)._getPeers = async () => peers
  ;(proxy as any)._cacheLastUpdatedAtMs = Date.now()
  const dispatched: Array<{ peerId: string; request: SerializedHttpRequest }> = []
  const answer = (peer: PeerInfo, request: SerializedHttpRequest) => {
    dispatched.push({ peerId: peer.peerId, request })
    const body = request.path.startsWith('/v1/chat/completions')
      ? { id: 'chatcmpl-1', model: 'model-a', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }
      : request.path.startsWith('/v1/messages')
        // A Messages prewarm (max_tokens 0) answers with no content and stop_reason max_tokens.
        ? { id: 'msg_1', type: 'message', role: 'assistant', model: 'model-a', content: [], stop_reason: 'max_tokens', usage: { input_tokens: 1, cache_creation_input_tokens: 1200, cache_read_input_tokens: 0, output_tokens: 0 } }
        : { id: 'resp_1', object: 'response', status: 'completed', model: 'model-a', output: [], usage: { input_tokens: 1, output_tokens: 1 } }
    return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(body)) }
  }
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, request: SerializedHttpRequest) => answer(peer, request)
  ;(proxy as any)._node.sendRequestStream = async (peer: PeerInfo, request: SerializedHttpRequest) => {
    dispatched.push({ peerId: peer.peerId, request })
    throw new Error('not streamed')
  }
  return { proxy, dispatched }
}

function sentBody(request: SerializedHttpRequest): Record<string, unknown> {
  return JSON.parse(Buffer.from(request.body).toString('utf8')) as Record<string, unknown>
}

test('a Responses request continuing a stored response is refused, not sent as a chat generation', async () => {
  const chatSeller = makeSeller('a', 'openai', 'openai-chat-completions')
  const { proxy, dispatched } = makeProxy([chatSeller])
  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/responses',
    body: { model: 'model-a', previous_response_id: 'resp_earlier', input: 'and then?' },
  }))
  assert.deepEqual(dispatched.map((d) => d.request.path), [], 'nothing may be dispatched to a seller')
  assert.equal(res.statusCode, 400)
  const error = (JSON.parse(res.body) as { error: Record<string, unknown> }).error
  assert.equal(error.type, 'invalid_request_error')
  assert.equal(error.code, 'native_protocol_required')
  assert.equal(error.param, 'previous_response_id')
})

test('a request continuing a stored response goes to the native seller, even when a translated one is cheaper', async () => {
  const chatSeller = makeSeller('a', 'openai', 'openai-chat-completions', 1, 95)
  const responsesSeller = makeSeller('b', 'openai-responses', 'openai-responses', 5, 60)
  const { proxy, dispatched } = makeProxy([chatSeller, responsesSeller])
  const clientBody = JSON.stringify({ model: 'model-a', previous_response_id: 'resp_earlier', input: 'and then?' })
  const res = await invokeProxy(proxy, makeProxyRequest({ path: '/v1/responses', rawBody: clientBody }))
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(dispatched.map((d) => [d.peerId, d.request.path]), [[responsesSeller.peerId, '/v1/responses']])
  // Untranslated, the body reaches the seller byte for byte as the client sent it.
  assert.equal(Buffer.from(dispatched[0]!.request.body).toString('utf8'), clientBody)
})

test('a sub-path under a generation endpoint, pinned to a translated seller, gets a 400 and is never dispatched', async () => {
  const chatSeller = makeSeller('a', 'openai', 'openai-chat-completions')
  const { proxy, dispatched } = makeProxy([chatSeller])
  for (const path of ['/v1/responses/input_tokens', '/v1/responses/compact']) {
    const res = await invokeProxy(proxy, makeProxyRequest({
      path,
      headers: { 'x-antseed-pin-peer': chatSeller.peerId },
      body: { model: 'model-a', input: 'how many tokens is this?' },
    }))
    assert.deepEqual(dispatched.map((d) => d.request.path), [], `${path} must not be dispatched`)
    assert.equal(res.statusCode, 400, `${path}: ${res.body}`)
    const error = (JSON.parse(res.body) as { error: Record<string, unknown> }).error
    assert.equal(error.type, 'invalid_request_error')
    // The endpoint is not a request parameter, so the OpenAI error names none.
    assert.equal(error.param, null)
  }
})

test('a Messages batch is answered in the Messages error shape and never becomes a chat generation', async () => {
  const chatSeller = makeSeller('a', 'openai', 'openai-chat-completions')
  const { proxy, dispatched } = makeProxy([chatSeller])
  // A batch body has no top-level model (only its requests do), so the client pins the seller.
  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/messages/batches?beta=true',
    headers: { 'anthropic-version': '2023-06-01', 'x-antseed-pin-peer': chatSeller.peerId },
    body: { requests: [{ custom_id: 'one', params: { model: 'model-a', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] } }] },
  }))
  assert.deepEqual(dispatched, [])
  assert.equal(res.statusCode, 400, res.body)
  const body = JSON.parse(res.body) as { type: string; error: { type: string; message: string } }
  assert.equal(body.type, 'error')
  assert.equal(body.error.type, 'invalid_request_error')
  // ErrorResponse in the Anthropic API: `request_id: string | null` is a required field.
  assert.ok('request_id' in body, res.body)
})

test('a Messages request with neither a model nor a pin is told so in the Messages error shape', async () => {
  const chatSeller = makeSeller('a', 'openai', 'openai-chat-completions')
  const { proxy, dispatched } = makeProxy([chatSeller])
  // A real batch body: its model sits in each request, not at the top.
  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/messages/batches',
    headers: { 'anthropic-version': '2023-06-01' },
    body: { requests: [{ custom_id: 'one', params: { model: 'model-a', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] } }] },
  }))
  assert.deepEqual(dispatched, [])
  assert.equal(res.statusCode, 400, res.body)
  const body = JSON.parse(res.body) as { type: string; error: { type: string; code: string; message: string }; request_id: unknown }
  assert.equal(body.type, 'error')
  assert.equal(body.error.type, 'invalid_request_error')
  assert.equal(body.error.code, 'missing_routing_target')
  assert.match(body.error.message, /No model or peer was specified/)
  assert.equal(body.request_id, null)
})

test('a Messages thread continued with no Messages seller gets thread_not_found, so the client replays it as a create', async () => {
  const chatSeller = makeSeller('a', 'openai', 'openai-chat-completions')
  const { proxy, dispatched } = makeProxy([chatSeller])
  const ask = (thread: Record<string, unknown>) => invokeProxy(proxy, makeProxyRequest({
    path: '/v1/messages',
    headers: { 'anthropic-version': '2023-06-01', 'anthropic-beta': 'message-threads-2026-08-12' },
    body: { model: 'model-a', max_tokens: 10, messages: [{ role: 'user', content: 'and then?' }], thread },
  }))
  const res = await ask({ type: 'continue', previous_message_id: 'msg_previous' })
  assert.equal(dispatched.length, 0)
  // Message threads: a continue the API cannot serve is a 404 not_found_error whose
  // `error.details.error_code` is `thread_not_found`; the SDK thread helper then sends the whole
  // conversation again as a `create`, which a chat seller can take.
  assert.equal(res.statusCode, 404, res.body)
  const body = JSON.parse(res.body) as { type: string; error: { type: string; message: string; details?: { error_code?: string } }; request_id: unknown }
  assert.equal(body.type, 'error')
  assert.equal(body.error.type, 'not_found_error')
  assert.equal(body.error.details?.error_code, 'thread_not_found')
  assert.equal(body.request_id, null)

  const replay = await ask({ type: 'create' })
  assert.equal(replay.statusCode, 200, replay.body)
  assert.deepEqual(dispatched.map((d) => d.request.path), ['/v1/chat/completions'])
})

test('Claude Code\'s /v1/messages?beta=true still reaches a chat seller through translation', async () => {
  const chatSeller = makeSeller('a', 'openai', 'openai-chat-completions')
  const { proxy, dispatched } = makeProxy([chatSeller])
  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/messages?beta=true',
    headers: { 'anthropic-version': '2023-06-01' },
    body: { model: 'model-a', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] },
  }))
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(dispatched.map((d) => d.request.path), ['/v1/chat/completions'])
})

test('a Responses cache prewarm is refused toward a chat seller and becomes max_tokens 0 toward a Messages seller', async () => {
  const body = { model: 'model-a', input: 'warmup', instructions: 'long shared prefix', prompt_cache_options: { prewarm: true } }
  const chat = makeProxy([makeSeller('a', 'openai', 'openai-chat-completions')])
  const refused = await invokeProxy(chat.proxy, makeProxyRequest({ path: '/v1/responses', body }))
  assert.deepEqual(chat.dispatched, [])
  assert.equal(refused.statusCode, 400, refused.body)
  assert.equal((JSON.parse(refused.body) as { error: { param: string } }).error.param, 'prompt_cache_options.prewarm')

  const messages = makeProxy([makeSeller('b', 'anthropic', 'anthropic-messages')])
  const warmed = await invokeProxy(messages.proxy, makeProxyRequest({ path: '/v1/responses', body }))
  assert.equal(warmed.statusCode, 200, warmed.body)
  assert.equal(messages.dispatched.length, 1)
  const sent = sentBody(messages.dispatched[0]!.request)
  assert.equal(sent.max_tokens, 0)
  // Messages writes the cache only at a breakpoint: the shared prefix carries one, however short.
  assert.deepEqual(sent.system, [{ type: 'text', text: 'long shared prefix', cache_control: { type: 'ephemeral' } }])
})

test('a Responses cache prewarm a native seller answers with no output is its answer, not an empty one to ask another seller', async () => {
  // A prewarm "prepares the prompt cache without generating output" (Responses API reference), so its
  // answer has no output items: it is not retried on another seller, who would bill the cache write again.
  const first = makeSeller('a', 'openai-responses', 'openai-responses', 1)
  const second = makeSeller('b', 'openai-responses', 'openai-responses', 2)
  const { proxy, dispatched } = makeProxy([first, second])
  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/responses',
    body: { model: 'model-a', input: 'warmup', instructions: 'long shared prefix', prompt_cache_options: { prewarm: true } },
  }))
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(dispatched.length, 1, `dispatched to ${dispatched.map((d) => d.peerId.slice(0, 1)).join(', ')}`)
  assert.equal((JSON.parse(res.body) as { status: string }).status, 'completed')
})

test('a Responses cache prewarm asked for as an event stream is refused toward a Messages seller', async () => {
  const { proxy, dispatched } = makeProxy([makeSeller('b', 'anthropic', 'anthropic-messages')])
  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/responses',
    headers: { accept: 'text/event-stream' },
    body: { model: 'model-a', input: 'warmup', instructions: 'shared prefix', prompt_cache_options: { prewarm: true } },
  }))
  assert.deepEqual(dispatched, [], 'Messages rejects max_tokens 0 with stream: true')
  assert.equal(res.statusCode, 400, res.body)
  assert.equal((JSON.parse(res.body) as { error: { param: string } }).error.param, 'stream')
})

test('a native seller that announces the model failing gets the failing-health answer, not the translation refusal', async () => {
  const chatSeller = makeSeller('a', 'openai', 'openai-chat-completions')
  const responsesSeller = makeSeller('b', 'openai-responses', 'openai-responses')
  responsesSeller.providerServiceHealth = { 'openai-responses': { services: { 'model-a': { status: 'failing', reason: 'timeout' } } } }
  const { proxy, dispatched } = makeProxy([chatSeller, responsesSeller])
  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/responses',
    body: { model: 'model-a', previous_response_id: 'resp_earlier', input: 'and then?' },
  }))
  assert.deepEqual(dispatched, [])
  assert.equal(res.statusCode, 503, res.body)
  assert.equal((JSON.parse(res.body) as { error: { code: string } }).error.code, 'seller_self_health_failing')
})

test('a native seller left out by the buyer\'s policy gets the policy answer, not the translation refusal', async () => {
  const chatSeller = makeSeller('a', 'openai', 'openai-chat-completions')
  const responsesSeller = makeSeller('b', 'openai-responses', 'openai-responses')
  const { proxy, dispatched } = makeProxy([chatSeller, responsesSeller], {
    allowsPeerForPolicy: (_request, peer) => peer.peerId !== responsesSeller.peerId,
    onResult: () => {},
  })
  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/responses',
    body: { model: 'model-a', previous_response_id: 'resp_earlier', input: 'and then?' },
  }))
  assert.deepEqual(dispatched, [])
  assert.equal(res.statusCode, 502, res.body)
  assert.equal((JSON.parse(res.body) as { error: { code: string } }).error.code, 'model_not_found')
})

test('an OpenAI output limit of 0 is not sent to a Messages seller as a cache prewarm', async () => {
  const { proxy, dispatched } = makeProxy([makeSeller('a', 'anthropic', 'anthropic-messages')])
  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/chat/completions',
    body: { model: 'model-a', max_tokens: 0, messages: [{ role: 'user', content: 'hi' }] },
  }))
  assert.deepEqual(dispatched, [])
  assert.equal(res.statusCode, 400, res.body)
  assert.equal((JSON.parse(res.body) as { error: { param: string } }).error.param, 'max_tokens')
})

function responsesRequest(body: Record<string, unknown>): SerializedHttpRequest {
  return {
    requestId: 'req-1',
    method: 'POST',
    path: '/v1/responses',
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ model: 'model-a', ...body })),
  }
}

test('routing drops translated routes for a request only a native seller can serve', () => {
  const chatSeller = makeSeller('a', 'openai', 'openai-chat-completions')
  const responsesSeller = makeSeller('b', 'openai-responses', 'openai-responses')
  const stateful = responsesRequest({ previous_response_id: 'resp_1', input: 'next' })
  const plain = responsesRequest({ input: 'hi' })
  const ids = (request: SerializedHttpRequest) => selectCandidatePeersForRouting([chatSeller, responsesSeller], 'openai-responses', 'model-a', null, 'strict', { request })
    .candidatePeers.map((peer) => peer.peerId)
  assert.deepEqual(ids(stateful), [responsesSeller.peerId])
  assert.deepEqual(ids(plain), [chatSeller.peerId, responsesSeller.peerId])
})

test('a router may only recommend native sellers for a request only they can serve', () => {
  const chatSeller = makeSeller('a', 'openai', 'openai-chat-completions')
  const responsesSeller = makeSeller('b', 'openai-responses', 'openai-responses')
  const ids = (request: SerializedHttpRequest) => eligibleRouterCandidates(request, [chatSeller, responsesSeller], [], null, () => true)
    .map((candidate) => candidate.peerId).sort()
  assert.deepEqual(ids(responsesRequest({ conversation: 'conv_1', input: 'next' })), [responsesSeller.peerId])
  assert.deepEqual(ids(responsesRequest({ input: 'hi' })), [chatSeller.peerId, responsesSeller.peerId].sort())
})

test('a cheaper alias the request cannot be translated to does not hide the native service of the same model', async () => {
  const { resolvePeerRoutePlan } = await import('./routing.js')
  const cheap = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }
  const dear = { inputUsdPerMillion: 5, outputUsdPerMillion: 10 }
  const peer = {
    peerId: 'c'.repeat(40) as PeerInfo['peerId'],
    lastSeen: Date.now(),
    providers: ['openai'],
    reputationScore: 80,
    providerPricing: { openai: { defaults: cheap, services: { 'model-a': cheap, model_a: dear } } },
    providerServiceApiProtocols: { openai: { services: { 'model-a': ['openai-chat-completions'], model_a: ['openai-responses'] } } },
  } as PeerInfo
  const serialized: SerializedHttpRequest = {
    requestId: 'r', method: 'POST', path: '/v1/responses', headers: { 'content-type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify({ model: 'model-a', previous_response_id: 'resp_1', input: 'next' })),
  }
  const plan = resolvePeerRoutePlan(peer, 'openai-responses', 'model-a', null, 'strict', { request: serialized })
  assert.equal(plan?.serviceId, 'model_a')
  assert.deepEqual(plan?.selection, { targetProtocol: 'openai-responses', requiresTransform: false })
})

test('a request whose conversation is not the list its API requires is answered 400, never translated into an empty generation', async () => {
  const responsesSeller = makeSeller('d', 'openai-responses', 'openai-responses')
  const { proxy, dispatched } = makeProxy([responsesSeller])
  const res = await invokeProxy(proxy, makeProxyRequest({
    path: '/v1/chat/completions',
    body: { model: 'model-a', messages: 'hello' },
  }))
  assert.deepEqual(dispatched.map((d) => d.request.path), [], 'nothing may be dispatched to a seller')
  assert.equal(res.statusCode, 400)
  const error = (JSON.parse(res.body) as { error: Record<string, unknown> }).error
  assert.equal(error.type, 'invalid_request_error')
  assert.equal(error.param, 'messages')
})

test('a client whose Accept header refuses event streams, or whose body says stream: false, is not streamed to (AP7)', async () => {
  const { requestWantsStreaming } = await import('./request-utils.js')
  const body = (value: Record<string, unknown>) => new TextEncoder().encode(JSON.stringify(value))
  assert.equal(requestWantsStreaming({ 'content-type': 'application/json', accept: 'text/event-stream;q=0' }, body({ model: 'm' })), false)
  assert.equal(requestWantsStreaming({ 'content-type': 'application/json', accept: 'text/event-stream' }, body({ model: 'm', stream: false })), false)
  assert.equal(requestWantsStreaming({ 'content-type': 'application/json', accept: 'text/event-stream; q=0.5' }, body({ model: 'm' })), true)
})
