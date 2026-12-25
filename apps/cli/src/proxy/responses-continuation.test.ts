import assert from 'node:assert/strict'
import test from 'node:test'
import {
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

test('ResponsesRouteRegistry tracks exact owners, flags collisions ambiguous, and disambiguates via pin or affinity', () => {
  const registry = new ResponsesRouteRegistry(10)
  const routeA: RecordedUpstreamRoute = { peerId: 'a'.repeat(40), provider: 'openai', targetProtocol: 'openai-responses' }
  const routeA2: RecordedUpstreamRoute = { peerId: 'a'.repeat(40), provider: 'vision', targetProtocol: 'openai-responses' }
  const routeB: RecordedUpstreamRoute = { peerId: 'b'.repeat(40), provider: 'openai', targetProtocol: 'openai-responses' }

  registry.recordResponseId('buyer-1', 'resp_1', routeA)
  assert.deepEqual(registry.lookupExact('buyer-1', { previousResponseId: 'resp_1' }), { status: 'found', route: routeA })
  assert.deepEqual(registry.lookupExact('buyer-2', { previousResponseId: 'resp_1' }), { status: 'none' })

  // Duplicate ID from another seller becomes ambiguous instead of overwriting ownership.
  registry.recordResponseId('buyer-1', 'resp_1', routeB)
  const ambiguous = registry.lookupExact('buyer-1', { previousResponseId: 'resp_1' })
  assert.equal(ambiguous.status, 'ambiguous')

  // Independent session affinity or explicit seller pin disambiguates when it matches a unique issuer.
  assert.deepEqual(
    registry.lookupExact('buyer-1', { previousResponseId: 'resp_1' }, { affinityRoute: routeA }),
    { status: 'found', route: routeA },
  )
  assert.deepEqual(
    registry.lookupExact('buyer-1', { previousResponseId: 'resp_1' }, { peerId: routeB.peerId }),
    { status: 'found', route: routeB },
  )

  // Two colliding providers on the same pinned seller stay ambiguous without affinity.
  registry.recordResponseId('buyer-1', 'resp_1', routeA2)
  assert.equal(
    registry.lookupExact('buyer-1', { previousResponseId: 'resp_1' }, { peerId: routeA.peerId }).status,
    'ambiguous',
  )
  assert.deepEqual(
    registry.lookupExact('buyer-1', { previousResponseId: 'resp_1' }, { peerId: routeA.peerId, affinityRoute: routeA2 }),
    { status: 'found', route: routeA2 },
  )
})
