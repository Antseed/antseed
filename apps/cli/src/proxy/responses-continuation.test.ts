import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildContinuationSessionKeys,
  createResponsesIdStreamScanner,
  extractResponsesContinuationIds,
  extractResponsesReplyId,
  extractResponsesStreamEventId,
  ResponsesRouteRegistry,
  type RecordedUpstreamRoute,
} from './responses-continuation.js'

const encode = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value))

test('extractResponsesContinuationIds parses previous_response_id and string/object conversation forms', () => {
  assert.deepEqual(extractResponsesContinuationIds({ previous_response_id: ' resp_1 ' }), { previousResponseId: 'resp_1', conversationId: null })
  assert.deepEqual(extractResponsesContinuationIds({ previous_response_id: '  ' }), { previousResponseId: null, conversationId: null })
  assert.deepEqual(extractResponsesContinuationIds({ conversation: ' conv_1 ' }), { previousResponseId: null, conversationId: 'conv_1' })
  assert.deepEqual(extractResponsesContinuationIds({ conversation: { id: ' conv_2 ' } }), { previousResponseId: null, conversationId: 'conv_2' })
  assert.deepEqual(extractResponsesContinuationIds({ conversation: { id: '  ' } }), { previousResponseId: null, conversationId: null })
  assert.deepEqual(extractResponsesContinuationIds({ model: 'example-model', input: 'hi' }), { previousResponseId: null, conversationId: null })
  assert.deepEqual(extractResponsesContinuationIds(null), { previousResponseId: null, conversationId: null })
})

test('extractResponsesReplyId accepts absent or null error fields and rejects real error payloads', () => {
  assert.equal(extractResponsesReplyId(encode({ id: 'resp_buf_1', object: 'response' })), 'resp_buf_1')
  assert.equal(extractResponsesReplyId(encode({ id: 'resp_buf_null_err', object: 'response', error: null })), 'resp_buf_null_err')
  assert.equal(extractResponsesReplyId(encode({ id: 'err_1', error: { message: 'bad' } })), null)
  assert.equal(extractResponsesReplyId(encode({ id: 'err_2', error: 'failed' })), null)
  assert.equal(extractResponsesReplyId(new Uint8Array(0)), null)
})

test('extractResponsesStreamEventId and createResponsesIdStreamScanner extract IDs across split SSE chunks', () => {
  assert.equal(extractResponsesStreamEventId('data: {"type":"response.created","response":{"id":"resp_sse_1"}}'), 'resp_sse_1')
  assert.equal(extractResponsesStreamEventId('data: [DONE]'), null)
  const scanner = createResponsesIdStreamScanner()
  scanner.feed(new TextEncoder().encode('event: response.created\ndata: {"type":"response.cre'))
  scanner.feed(new TextEncoder().encode('ated","response":{"id":"resp_split_1"}}\n\n'))
  assert.equal(scanner.finish(), 'resp_split_1')
})

test('ResponsesRouteRegistry disambiguates colliding IDs by issuing turn even after intervening session turns', () => {
  const registry = new ResponsesRouteRegistry(10)
  const routeA: RecordedUpstreamRoute = { peerId: 'a'.repeat(40), provider: 'openai', targetProtocol: 'openai-responses', serviceId: 'example-model' }
  const routeA2: RecordedUpstreamRoute = { peerId: 'a'.repeat(40), provider: 'vision', targetProtocol: 'openai-responses', serviceId: 'example-model' }
  const routeB: RecordedUpstreamRoute = { peerId: 'b'.repeat(40), provider: 'openai', targetProtocol: 'openai-responses', serviceId: 'example-model' }

  const sess1Keys = buildContinuationSessionKeys('buyer-1', 'sess-1', null)
  const sess2Keys = buildContinuationSessionKeys('buyer-1', 'sess-2', null)

  // Session 1 receives `resp_1` from routeA; Session 2 receives the same `resp_1` from routeB.
  registry.recordAnsweredRoute(routeA, { buyerScope: 'buyer-1', responseId: 'resp_1', trackedConversationId: 'sess-1' })
  assert.deepEqual(registry.lookupExact('buyer-1', { previousResponseId: 'resp_1' }), { status: 'found', route: routeA })
  assert.deepEqual(registry.lookupExact('buyer-2', { previousResponseId: 'resp_1' }), { status: 'none' })
  // Provider filter preserves matching owner and excludes mismatched explicit provider.
  assert.deepEqual(registry.lookupExact('buyer-1', { previousResponseId: 'resp_1' }, { provider: 'openai' }), { status: 'found', route: routeA })
  assert.deepEqual(registry.lookupExact('buyer-1', { previousResponseId: 'resp_1' }, { provider: 'other' }), { status: 'none' })

  registry.recordAnsweredRoute(routeB, { buyerScope: 'buyer-1', responseId: 'resp_1', trackedConversationId: 'sess-2' })
  assert.equal(registry.lookupExact('buyer-1', { previousResponseId: 'resp_1' }).status, 'ambiguous')

  // Session 1 later sends an unrelated turn that lands on routeB, updating mutable session affinity to routeB.
  registry.recordAnsweredRoute(routeB, { buyerScope: 'buyer-1', responseId: 'resp_other', trackedConversationId: 'sess-1' })
  assert.deepEqual(registry.lookupAffinity('buyer-1', 'sess-1', null), routeB)

  // Continuing `resp_1` in Session 1 MUST still resolve to routeA (the issuing turn), NOT routeB!
  assert.deepEqual(
    registry.lookupExact('buyer-1', { previousResponseId: 'resp_1' }, { sessionKeys: sess1Keys }),
    { status: 'found', route: routeA },
  )
  assert.deepEqual(
    registry.lookupExact('buyer-1', { previousResponseId: 'resp_1' }, { sessionKeys: sess2Keys }),
    { status: 'found', route: routeB },
  )
  // Explicit seller pin disambiguates across sellers even without session keys.
  assert.deepEqual(
    registry.lookupExact('buyer-1', { previousResponseId: 'resp_1' }, { peerId: routeB.peerId }),
    { status: 'found', route: routeB },
  )

  // Two colliding providers on the same pinned seller: intervening affinity change to routeA does not redirect sess-3 away from routeA2.
  registry.recordAnsweredRoute(routeA2, { buyerScope: 'buyer-1', responseId: 'resp_1', trackedConversationId: 'sess-3' })
  registry.recordAnsweredRoute(routeA, { buyerScope: 'buyer-1', responseId: 'resp_later', trackedConversationId: 'sess-3' })
  assert.equal(
    registry.lookupExact('buyer-1', { previousResponseId: 'resp_1' }, { peerId: routeA.peerId }).status,
    'ambiguous',
  )
  assert.deepEqual(
    registry.lookupExact('buyer-1', { previousResponseId: 'resp_1' }, {
      peerId: routeA.peerId,
      sessionKeys: buildContinuationSessionKeys('buyer-1', 'sess-3', null),
    }),
    { status: 'found', route: routeA2 },
  )

  // If the same session received the same ID from two different routes, stay ambiguous.
  registry.recordAnsweredRoute(routeA2, { buyerScope: 'buyer-1', responseId: 'resp_1', trackedConversationId: 'sess-1' })
  assert.equal(
    registry.lookupExact('buyer-1', { previousResponseId: 'resp_1' }, { peerId: routeA.peerId, sessionKeys: sess1Keys }).status,
    'ambiguous',
  )
})

test('ResponsesRouteRegistry scopes soft affinity per buyer, ignores non-Responses turns, and bounds per-ID session keys', () => {
  const registry = new ResponsesRouteRegistry(10, 2)
  const routeA: RecordedUpstreamRoute = { peerId: 'a'.repeat(40), provider: 'resp-a', targetProtocol: 'openai-responses', serviceId: 'example-model' }
  const routeB: RecordedUpstreamRoute = { peerId: 'b'.repeat(40), provider: 'resp-b', targetProtocol: 'openai-responses', serviceId: 'example-model' }
  const chatRoute: RecordedUpstreamRoute = { peerId: 'c'.repeat(40), provider: 'chat-c', targetProtocol: 'openai-chat-completions', serviceId: 'example-model' }

  // Two buyers sharing the same prompt-cache key keep isolated soft affinity.
  registry.recordAnsweredRoute(routeA, { buyerScope: 'buyer-1', affinityKey: 'shared-cache-key' })
  registry.recordAnsweredRoute(routeB, { buyerScope: 'buyer-2', affinityKey: 'shared-cache-key' })
  assert.deepEqual(registry.lookupAffinity('buyer-1', null, 'shared-cache-key'), routeA)
  assert.deepEqual(registry.lookupAffinity('buyer-2', null, 'shared-cache-key'), routeB)

  // Non-Responses turns do not overwrite Responses soft affinity.
  registry.recordAnsweredRoute(chatRoute, { buyerScope: 'buyer-1', affinityKey: 'shared-cache-key' })
  assert.deepEqual(registry.lookupAffinity('buyer-1', null, 'shared-cache-key'), routeA)

  // Per-record session keys are bounded (cap = 2): adding a 3rd key evicts the oldest key,
  // leaving a collision ambiguous rather than guessing if the evicted key is later queried.
  registry.recordAnsweredRoute(routeA, { buyerScope: 'buyer-1', conversationId: 'conv_shared', affinityKey: 'k1' })
  registry.recordAnsweredRoute(routeA, { buyerScope: 'buyer-1', conversationId: 'conv_shared', affinityKey: 'k2' })
  registry.recordAnsweredRoute(routeA, { buyerScope: 'buyer-1', conversationId: 'conv_shared', affinityKey: 'k3' })
  registry.recordAnsweredRoute(routeB, { buyerScope: 'buyer-1', conversationId: 'conv_shared', affinityKey: 'k4' })
  assert.equal(
    registry.lookupExact('buyer-1', { conversationId: 'conv_shared' }, {
      sessionKeys: buildContinuationSessionKeys('buyer-1', null, 'k1'),
    }).status,
    'ambiguous',
  )
  assert.deepEqual(
    registry.lookupExact('buyer-1', { conversationId: 'conv_shared' }, {
      sessionKeys: buildContinuationSessionKeys('buyer-1', null, 'k3'),
    }),
    { status: 'found', route: routeA },
  )
})
