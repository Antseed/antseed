import assert from 'node:assert/strict'
import test from 'node:test'
import { extractUsage } from '@antseed/api-adapter'
import { encodeHttpRequest, encodeHttpResponse } from '@antseed/node'
import { promptTokensOfBody } from '@antseed/node/payments'
import {
  readBillingExchange,
  readSignedBillingUsage,
  readSignedUsageCounts,
  strictJsonMembers,
  type SignedBillingExchange,
} from './billing-usage.js'
import { signedExchange, type SignedSellerRequestV1 } from '../shared/signed-seller-request.js'

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)
const json = (value: unknown): Uint8Array => bytes(JSON.stringify(value))

const CHAT_REQUEST = json({ model: 'test-model', messages: [{ role: 'user', content: 'Question 1' }], max_tokens: 32, stream: false })
const MESSAGES_REQUEST = json({ model: 'test-model', max_tokens: 32, system: [{ type: 'text', text: 'S' }], messages: [{ role: 'user', content: [{ type: 'text', text: 'Question 1' }] }], stream: false })
const RESPONSES_REQUEST = json({ model: 'test-model', max_output_tokens: 256, store: false, input: [{ role: 'user', content: 'Question 1' }], stream: false })

function chatAnswer(usage: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: 'chatcmpl-1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: '42' }, finish_reason: 'stop' }], usage, ...extra }
}
function messagesAnswer(usage: unknown, content: unknown[] = [{ type: 'text', text: '42' }], stop = 'end_turn'): Record<string, unknown> {
  return { id: 'msg_1', type: 'message', role: 'assistant', content, stop_reason: stop, usage }
}
function responsesAnswer(usage: unknown, output: unknown[] = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '42' }] }]): Record<string, unknown> {
  return { id: 'resp_1', object: 'response', status: 'completed', output, usage }
}

function exchange(requestPath: string, requestBody: Uint8Array, body: Uint8Array | Record<string, unknown>, statusCode = 200): SignedBillingExchange {
  return { requestPath, requestBody, response: { statusCode, body: body instanceof Uint8Array ? body : json(body) } }
}

/** What the buyer bills for a body (`extractUsage`) beside the strict byte reader of the signed input. */
function billedBy(body: Uint8Array) {
  const usage = extractUsage(JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>)
  return { totalInput: usage.inputTokens, cachedRead: usage.cachedInputTokens, freshInput: usage.freshInputTokens, outputTokens: usage.outputTokens, strict: promptTokensOfBody(body) }
}

// One reading of usage in all three API shapes, equal to what the buyer bills and to the strict input reader.
const PARITY: ReadonlyArray<{ name: string; answer: Record<string, unknown>; expect: { totalInput: number; cachedRead: number; cacheWrite: number; outputTokens: number; cacheFields: boolean } }> = [
  { name: 'Chat: prompt_tokens with prompt_tokens_details.cached_tokens (a part of it)', answer: chatAnswer({ prompt_tokens: 8000, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 7000 } }), expect: { totalInput: 8000, cachedRead: 7000, cacheWrite: 0, outputTokens: 12, cacheFields: true } },
  { name: 'Chat: a cache write itemised in prompt_tokens_details', answer: chatAnswer({ prompt_tokens: 6100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 6000 } }), expect: { totalInput: 6100, cachedRead: 0, cacheWrite: 6000, outputTokens: 5, cacheFields: true } },
  { name: 'Chat: a gateway sending the read twice (cached_tokens and cache_read_input_tokens)', answer: chatAnswer({ prompt_tokens: 8000, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 7000 }, cache_read_input_tokens: 7000 }), expect: { totalInput: 8000, cachedRead: 7000, cacheWrite: 0, outputTokens: 3, cacheFields: true } },
  { name: 'Chat: prompt_cache_hit_tokens beside prompt_tokens', answer: chatAnswer({ prompt_tokens: 9000, completion_tokens: 4, prompt_cache_hit_tokens: 8192 }), expect: { totalInput: 9000, cachedRead: 8192, cacheWrite: 0, outputTokens: 4, cacheFields: true } },
  { name: 'Chat: no cache member', answer: chatAnswer({ prompt_tokens: 5000, completion_tokens: 2, total_tokens: 5002 }), expect: { totalInput: 5000, cachedRead: 0, cacheWrite: 0, outputTokens: 2, cacheFields: false } },
  { name: 'Messages: input_tokens fresh only, write and read added', answer: messagesAnswer({ input_tokens: 30, cache_creation_input_tokens: 6000, cache_read_input_tokens: 2000, output_tokens: 9 }), expect: { totalInput: 8030, cachedRead: 2000, cacheWrite: 6000, outputTokens: 9, cacheFields: true } },
  { name: 'Messages: zero cache members', answer: messagesAnswer({ input_tokens: 5500, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 7 }), expect: { totalInput: 5500, cachedRead: 0, cacheWrite: 0, outputTokens: 7, cacheFields: true } },
  { name: 'Messages: no cache member', answer: messagesAnswer({ input_tokens: 5500, output_tokens: 7 }), expect: { totalInput: 5500, cachedRead: 0, cacheWrite: 0, outputTokens: 7, cacheFields: false } },
  { name: 'Responses: input_tokens_details.cached_tokens is a part of input_tokens (never added, never lost)', answer: responsesAnswer({ input_tokens: 8000, input_tokens_details: { cached_tokens: 7200 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 0 } }), expect: { totalInput: 8000, cachedRead: 7200, cacheWrite: 0, outputTokens: 20, cacheFields: true } },
  { name: 'Responses: cached_tokens 0', answer: responsesAnswer({ input_tokens: 8000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 20 }), expect: { totalInput: 8000, cachedRead: 0, cacheWrite: 0, outputTokens: 20, cacheFields: true } },
  { name: 'Responses: cached_tokens null still makes input_tokens the whole input', answer: responsesAnswer({ input_tokens: 8000, input_tokens_details: { cached_tokens: null }, output_tokens: 20 }), expect: { totalInput: 8000, cachedRead: 0, cacheWrite: 0, outputTokens: 20, cacheFields: true } },
  { name: 'prompt_tokens_details.cached_tokens beside input_tokens is a part of it (never added)', answer: responsesAnswer({ input_tokens: 8000, prompt_tokens_details: { cached_tokens: 7200 }, output_tokens: 20 }), expect: { totalInput: 8000, cachedRead: 7200, cacheWrite: 0, outputTokens: 20, cacheFields: true } },
  { name: 'Responses: input_tokens_details omitted', answer: responsesAnswer({ input_tokens: 8000, output_tokens: 20, total_tokens: 8020 }), expect: { totalInput: 8000, cachedRead: 0, cacheWrite: 0, outputTokens: 20, cacheFields: false } },
]

for (const row of PARITY) {
  test(`usage parity: ${row.name}`, () => {
    const body = json(row.answer)
    const counts = readSignedUsageCounts(body)
    assert.ok(counts, 'a strict reading')
    assert.equal(counts.totalInput, row.expect.totalInput)
    assert.equal(counts.cachedRead, row.expect.cachedRead)
    assert.equal(counts.cacheWrite, row.expect.cacheWrite)
    assert.equal(counts.outputTokens, row.expect.outputTokens)
    assert.equal(counts.cacheFields, row.expect.cacheFields)
    const billed = billedBy(body)
    assert.equal(counts.totalInput, billed.totalInput, 'total input as extractUsage bills it')
    assert.equal(counts.cachedRead, billed.cachedRead, 'cache read as extractUsage bills it')
    assert.equal(counts.freshInput, billed.freshInput, 'fresh input as extractUsage bills it')
    assert.equal(counts.outputTokens, billed.outputTokens, 'output as extractUsage bills it')
    assert.equal(counts.totalInput, billed.strict, 'total input as promptTokensOfBody reads the signed bytes')
  })
}

test('a Responses read is neither added to the input (15,200) nor dropped (0)', () => {
  const body = json(responsesAnswer({ input_tokens: 8000, input_tokens_details: { cached_tokens: 7200 }, output_tokens: 20 }))
  const reading = readBillingExchange(exchange('/v1/responses', RESPONSES_REQUEST, body))
  assert.ok(reading)
  assert.equal(reading.totalInput, 8000)
  assert.equal(reading.cachedRead, 7200)
  assert.equal(reading.freshInput, 800)
})

test('reads a whole signed exchange in each of the three probe paths', () => {
  const chat = readBillingExchange(exchange('/v1/chat/completions', CHAT_REQUEST, chatAnswer({ prompt_tokens: 8000, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 7000 } })))
  assert.deepEqual(chat, {
    shape: 'chat', totalInput: 8000, freshInput: 1000, cachedRead: 7000, cacheWrite: 0, outputTokens: 2,
    reasoningTokens: null, reasoningMarker: false, visibleText: '42', finished: true, cacheFields: true,
  })
  const messages = readBillingExchange(exchange('/v1/messages', MESSAGES_REQUEST, messagesAnswer({ input_tokens: 30, cache_creation_input_tokens: 6000, cache_read_input_tokens: 2000, output_tokens: 9 })))
  assert.deepEqual(messages, {
    shape: 'messages', totalInput: 8030, freshInput: 6030, cachedRead: 2000, cacheWrite: 6000, outputTokens: 9,
    reasoningTokens: null, reasoningMarker: false, visibleText: '42', finished: true, cacheFields: true,
  })
  const responses = readBillingExchange(exchange('/v1/responses', RESPONSES_REQUEST, responsesAnswer({ input_tokens: 8000, input_tokens_details: { cached_tokens: 7200 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 0 } })))
  assert.deepEqual(responses, {
    shape: 'responses', totalInput: 8000, freshInput: 800, cachedRead: 7200, cacheWrite: 0, outputTokens: 20,
    reasoningTokens: 0, reasoningMarker: false, visibleText: '42', finished: true, cacheFields: true,
  })
})

test('reads the encoded preimages a ResponseAuth signs, and a signed request record', () => {
  const answer = json(messagesAnswer({ input_tokens: 40, cache_read_input_tokens: 6000, output_tokens: 3 }))
  const requestPreimage = encodeHttpRequest({ requestId: 'r1', method: 'POST', path: '/v1/messages', headers: {}, body: MESSAGES_REQUEST })
  const responsePreimage = encodeHttpResponse({ requestId: 'r1', statusCode: 200, headers: {}, body: answer })
  const reading = readSignedBillingUsage(requestPreimage, responsePreimage)
  assert.equal(reading?.shape, 'messages')
  assert.equal(reading?.totalInput, 6040)
  assert.equal(reading?.cachedRead, 6000)
  assert.equal(readSignedBillingUsage(new Uint8Array([1, 2, 3]), responsePreimage), null, 'bytes that do not decode')
  const record: SignedSellerRequestV1 = {
    requestIds: ['r1'], statusCode: 200, attemptCosts: [], failureReason: null,
    responseAuth: {
      requestId: 'r1', status: 'verified', record: null, failureReason: null,
      signedPreimages: {
        encoding: 'antseed-http-codec-v1', signatureEncoding: 'antseed-response-auth-signing-v1', hashAlgorithm: 'keccak256',
        requestBase64: Buffer.from(requestPreimage).toString('base64'), responseBase64: Buffer.from(responsePreimage).toString('base64'),
        responseAuthSigningBase64: 'AA==', requestHash: `0x${'44'.repeat(32)}`, responseHash: `0x${'55'.repeat(32)}`,
      },
    } as unknown as SignedSellerRequestV1['responseAuth'],
  }
  // The pair the check reads a call with: the verified exchange decoded once, then read.
  const decoded = signedExchange(record)
  assert.ok(decoded)
  assert.deepEqual(readBillingExchange(decoded), reading)
  assert.equal(signedExchange({ ...record, responseAuth: null }), null, 'no verified ResponseAuth')
})

test('reads reasoning and the visible answer through the output reader', () => {
  const thinking = readBillingExchange(exchange('/v1/messages', MESSAGES_REQUEST, messagesAnswer(
    { input_tokens: 5000, output_tokens: 300 },
    [{ type: 'thinking', thinking: 'hidden', signature: 'sig' }, { type: 'text', text: '42' }],
  )))
  assert.equal(thinking?.reasoningMarker, true)
  assert.equal(thinking?.reasoningTokens, null, 'Messages itemise no reasoning count')
  assert.equal(thinking?.visibleText, '42')
  const reasoning = readBillingExchange(exchange('/v1/responses', RESPONSES_REQUEST, responsesAnswer(
    { input_tokens: 5000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 80, output_tokens_details: { reasoning_tokens: 64 } },
    [{ type: 'reasoning', summary: [] }, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '42' }] }],
  )))
  assert.equal(reasoning?.reasoningTokens, 64)
  assert.equal(reasoning?.reasoningMarker, true)
  const cut = readBillingExchange(exchange('/v1/messages', MESSAGES_REQUEST, messagesAnswer({ input_tokens: 5000, output_tokens: 32 }, [{ type: 'text', text: '4' }], 'max_tokens')))
  assert.equal(cut?.finished, false)
})

// Fail closed: anything two readers could read differently, or that is no billed answer, has no reading.
const CLOSED: ReadonlyArray<{ name: string; path?: string; request?: Uint8Array; body: string; status?: number }> = [
  { name: 'a repeated prompt_tokens (JSON.parse keeps the last)', body: '{"object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"42"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"prompt_tokens":9000,"completion_tokens":2}}' },
  { name: 'a repeated completion_tokens', body: '{"object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"42"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"completion_tokens":2000}}' },
  { name: 'a repeated member outside usage', body: '{"object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"42","content":"7"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2}}' },
  { name: 'a repeated usage object', body: '{"object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"42"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2},"usage":{"prompt_tokens":9000,"completion_tokens":2}}' },
  { name: 'an escaped member name in usage', body: '{"object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"42"},"finish_reason":"stop"}],"usage":{"prompt\\u005ftokens":10,"completion_tokens":2}}' },
  { name: 'an escaped member name elsewhere', body: '{"object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","con\\u0074ent":"42"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2}}' },
  { name: 'a decimal count', body: JSON.stringify(chatAnswer({ prompt_tokens: 10.5, completion_tokens: 2 })) },
  { name: 'a count sent as a string', body: JSON.stringify(chatAnswer({ prompt_tokens: 10, completion_tokens: '2' })) },
  { name: 'a negative count', body: JSON.stringify(chatAnswer({ prompt_tokens: 10, completion_tokens: -2 })) },
  { name: 'a decimal cache write', body: JSON.stringify(chatAnswer({ prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cache_write_tokens: 1.5 } })) },
  { name: 'details that are no object', body: JSON.stringify(chatAnswer({ prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: 5 })) },
  { name: 'an exponent', body: '{"object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"42"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1e4,"completion_tokens":2}}' },
  { name: 'an error sent with status 200', body: JSON.stringify({ ...chatAnswer({ prompt_tokens: 10, completion_tokens: 2 }), error: { message: 'upstream failed' } }) },
  { name: 'a Messages error envelope sent with status 200', path: '/v1/messages', request: MESSAGES_REQUEST, body: JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'busy' }, usage: { input_tokens: 10, output_tokens: 2 } }) },
  { name: 'a status other than 200', body: JSON.stringify(chatAnswer({ prompt_tokens: 10, completion_tokens: 2 })), status: 500 },
  { name: 'a stream', body: `data: ${JSON.stringify(chatAnswer({ prompt_tokens: 10, completion_tokens: 2 }))}\n\ndata: [DONE]\n\n` },
  { name: 'text after the object', body: `${JSON.stringify(chatAnswer({ prompt_tokens: 10, completion_tokens: 2 }))} trailing` },
  { name: 'a cut body', body: JSON.stringify(chatAnswer({ prompt_tokens: 10, completion_tokens: 2 })).slice(0, -3) },
  { name: 'no usage', body: JSON.stringify({ object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: '42' }, finish_reason: 'stop' }] }) },
  { name: 'usage only under response (a stream event shape)', path: '/v1/responses', request: RESPONSES_REQUEST, body: JSON.stringify({ ...responsesAnswer(undefined), usage: undefined, response: { usage: { input_tokens: 10, output_tokens: 2 } } }) },
  { name: 'no output count', body: JSON.stringify(chatAnswer({ prompt_tokens: 10 })) },
  { name: 'a Chat answer to a Messages path', path: '/v1/messages', request: MESSAGES_REQUEST, body: JSON.stringify(chatAnswer({ prompt_tokens: 10, completion_tokens: 2 })) },
  { name: 'a Messages answer to a Responses path', path: '/v1/responses', request: RESPONSES_REQUEST, body: JSON.stringify(messagesAnswer({ input_tokens: 10, output_tokens: 2 })) },
  { name: 'a path the verifier does not probe', path: '/v1/completions', body: JSON.stringify(chatAnswer({ prompt_tokens: 10, completion_tokens: 2 })) },
  { name: 'a probe path with a query string', path: '/v1/chat/completions?x=1', body: JSON.stringify(chatAnswer({ prompt_tokens: 10, completion_tokens: 2 })) },
  { name: 'two choices', body: JSON.stringify({ ...chatAnswer({ prompt_tokens: 10, completion_tokens: 2 }), choices: [{ index: 0, message: { role: 'assistant', content: '4' }, finish_reason: 'stop' }, { index: 1, message: { role: 'assistant', content: '2' }, finish_reason: 'stop' }] }) },
  { name: 'invalid UTF-8', body: '\u0000' },
]

for (const row of CLOSED) {
  test(`fails closed on ${row.name}`, () => {
    const body = row.name === 'invalid UTF-8'
      ? new Uint8Array([...bytes('{"usage":{"prompt_tokens":10,"completion_tokens":2},"x":"'), 0xff, ...bytes('"}')])
      : bytes(row.body)
    assert.equal(readBillingExchange(exchange(row.path ?? '/v1/chat/completions', row.request ?? CHAT_REQUEST, body, row.status ?? 200)), null)
  })
}

test('strict JSON members: the same name in different objects is fine; twice in one object, or escaped, is not', () => {
  assert.equal(strictJsonMembers(bytes('{"a":[{"x":1},{"x":2}],"b":{"x":"{\\"x\\":1,\\"x\\":2}"}}')), true)
  assert.equal(strictJsonMembers(bytes('{"a":{"x":1,"y":2,"x":3}}')), false)
  assert.equal(strictJsonMembers(bytes('{"a\\u0062":1}')), false)
  assert.equal(strictJsonMembers(bytes('{"a":"text with \\"quotes\\" and } braces ]"}')), true)
  assert.equal(strictJsonMembers(bytes('{"a":1')), false, 'an unclosed object')
  assert.equal(strictJsonMembers(bytes('{"a":[1}')), false, 'mismatched brackets')
})
