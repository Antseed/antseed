import assert from 'node:assert/strict'
import test from 'node:test'
import { encodeHttpRequest, encodeHttpResponse } from '@antseed/node'
import { ConcurrencyLimiter } from '../../audit-concurrency.js'
import {
  SIGNED_REQUEST_RETRY_WAIT,
  askSellerSigned,
  signedExchange,
  signedRequestFailure,
  signedRetryWaitMs,
  type SignedSellerRequestInput,
  type VerifierProbePath,
} from './signed-seller-request.js'
import { boundedProbeClock } from '../input-overhead/method.js'
import { totalClock } from './seller-clock.test-support.js'

const PEER = 'ab'.repeat(32)

/**
 * A seller behind a fake buyer proxy that answers each try with the next of `answers` (a status, and its headers), and
 * signs a 200. A fake clock records every wait between tries and lets `onWait` act during it.
 */
function seller(answers: ReadonlyArray<{ status: number; headers?: Record<string, string>; noRequestId?: true }>, onWait?: (ms: number) => void) {
  const signed = new Map<string, { request: Uint8Array; response: Uint8Array }>()
  const events: string[] = []
  let call = 0
  const fetchFn: typeof fetch = async (_url, init) => {
    const answer = answers[Math.min(call, answers.length - 1)]!
    call += 1
    events.push(`try ${answer.status}`)
    const requestId = new Headers(init?.headers).get('x-antseed-request-id')!
    if (answer.status !== 200) return new Response('busy', { status: answer.status, headers: answer.headers ?? {} })
    const body = JSON.stringify({ object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] })
    signed.set(requestId, {
      request: encodeHttpRequest({ requestId, method: 'POST', path: '/v1/chat/completions', headers: {}, body: init!.body as Uint8Array }),
      response: encodeHttpResponse({ requestId, statusCode: 200, headers: {}, body: new TextEncoder().encode(body) }),
    })
    return new Response(body, { status: 200, headers: answer.noRequestId ? {} : { 'x-antseed-request-id': requestId } })
  }
  const responseAuthReader = {
    async waitForVerified(input: { requestId: string; sellerPeerId: string; advertisedService: string }) {
      const bytes = signed.get(input.requestId)!
      return {
        requestId: input.requestId, status: 'verified' as const, failureReason: null,
        responseAuth: { requestId: input.requestId, sellerPeerId: input.sellerPeerId, advertisedService: input.advertisedService },
        signedPreimages: {
          encoding: 'antseed-http-codec-v1' as const, signatureEncoding: 'antseed-response-auth-signing-v1' as const,
          requestBase64: Buffer.from(bytes.request).toString('base64'), responseBase64: Buffer.from(bytes.response).toString('base64'),
          responseAuthSigningBase64: 'AA==', requestHash: `0x${'44'.repeat(32)}`, responseHash: `0x${'55'.repeat(32)}`,
        },
      }
    },
    close() {},
  } as unknown as SignedSellerRequestInput['responseAuthReader']
  const input = (extra: Partial<SignedSellerRequestInput> = {}): SignedSellerRequestInput => ({
    proxyBaseUrl: 'http://127.0.0.1:1', peerId: PEER, service: 'test-model', responseAuthReader, limiter: new ConcurrencyLimiter(1), fetchFn,
    // The fake clock: a wait is recorded and ends at once.
    wait: async (ms) => { events.push(`wait ${ms}`); onWait?.(ms) },
    ...extra,
  })
  return { input, events }
}

test('after a 429 the second try waits for the seller\'s Retry-After first', async () => {
  const { input, events } = seller([{ status: 429, headers: { 'retry-after': '3' } }, { status: 200 }])
  const record = await askSellerSigned(input(), { messages: [] })
  assert.deepEqual(events, ['try 429', 'wait 3000', 'try 200'])
  assert.equal(record.failureReason, null)
  assert.equal(record.requestIds.length, 2)
})

test('after a 5xx without Retry-After the second try waits the short default', async () => {
  const { input, events } = seller([{ status: 503 }, { status: 200 }])
  await askSellerSigned(input(), { messages: [] })
  assert.deepEqual(events, ['try 503', `wait ${SIGNED_REQUEST_RETRY_WAIT.defaultMs}`, 'try 200'])
})

test('a long Retry-After is capped, and a date is read as the time until it', () => {
  assert.equal(signedRetryWaitMs('120'), SIGNED_REQUEST_RETRY_WAIT.maxMs)
  assert.equal(signedRetryWaitMs('0.5'), 500)
  assert.equal(signedRetryWaitMs('0'), 0)
  assert.equal(signedRetryWaitMs(new Date(10_000 + 4_000).toUTCString(), 10_000), 4_000)
  assert.equal(signedRetryWaitMs('soon'), SIGNED_REQUEST_RETRY_WAIT.defaultMs)
  assert.equal(signedRetryWaitMs(null), SIGNED_REQUEST_RETRY_WAIT.defaultMs)
})

test('a refusal (any other 4xx) is not asked again and not waited for', async () => {
  const { input, events } = seller([{ status: 400 }, { status: 200 }])
  const record = await askSellerSigned(input(), { messages: [] })
  assert.deepEqual(events, ['try 400'])
  assert.match(record.failureReason ?? '', /HTTP 400/)
})

test('an answer without this request\'s ID is asked again at once: only a 429 or a 5xx is waited for', async () => {
  const { input, events } = seller([{ status: 200, noRequestId: true }, { status: 200 }])
  await askSellerSigned(input(), { messages: [] })
  assert.deepEqual(events, ['try 200', 'try 200'])
})

test('the wait ends with the audit\'s stop signal, and no try starts after it', async () => {
  const stop = new AbortController()
  const { input, events } = seller([{ status: 503, headers: { 'retry-after': '9' } }, { status: 200 }], () => stop.abort())
  const record = await askSellerSigned(input({ signal: stop.signal }), { messages: [] })
  assert.deepEqual(events, ['try 503', 'wait 9000'])
  assert.equal(record.failureReason, 'the audit was stopped')
  assert.equal(record.requestIds.length, 1)
})

test('the wait ends with the seller\'s clock too, and it is off that clock', async () => {
  const clock = new AbortController()
  let out = 0
  let outDuringWait: number | null = null
  const sellerClock = { signal: clock.signal, start: () => { out += 1; return clock.signal }, finish: () => { out -= 1 } }
  const { input, events } = seller([{ status: 429 }, { status: 200 }], () => { outDuringWait = out; clock.abort() })
  const record = await askSellerSigned(input({ clock: sellerClock }), { messages: [] })
  assert.equal(outDuringWait, 0, 'no request is out while the auditor waits, so the seller\'s clock does not run')
  assert.deepEqual(events, ['try 429', `wait ${SIGNED_REQUEST_RETRY_WAIT.defaultMs}`])
  assert.match(record.failureReason ?? '', /HTTP 429/)
})

test('without a fake clock the default wait is a real timer that the stop signal cuts short', async () => {
  const stop = new AbortController()
  const { input } = seller([{ status: 503, headers: { 'retry-after': '9' } }, { status: 200 }])
  const started = Date.now()
  setTimeout(() => stop.abort(), 50)
  const { wait: _fake, ...real } = input({ signal: stop.signal })
  const record = await askSellerSigned(real, { messages: [] })
  assert.ok(Date.now() - started < 5_000)
  assert.equal(record.failureReason, 'the audit was stopped')
})

// Native probes in each API the verifier speaks. A fake buyer proxy that records each request's URL and headers,
// and signs exactly the path and body it received, answering in the shape of that path.
function nativeSeller() {
  const signed = new Map<string, { request: Uint8Array; response: Uint8Array }>()
  const sent: Array<{ url: string; headers: Headers; body: Uint8Array }> = []
  const answers: Record<string, unknown> = {
    '/v1/chat/completions': { object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 1 } },
    '/v1/messages': { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 1 } },
    '/v1/responses': { object: 'response', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 10, output_tokens: 1 } },
  }
  const fetchFn: typeof fetch = async (url, init) => {
    const headers = new Headers(init?.headers)
    const body = init!.body as Uint8Array
    sent.push({ url: String(url), headers, body })
    const path = new URL(String(url)).pathname
    const requestId = headers.get('x-antseed-request-id')!
    const answer = new TextEncoder().encode(JSON.stringify(answers[path] ?? { error: 'unknown path' }))
    signed.set(requestId, {
      request: encodeHttpRequest({ requestId, method: 'POST', path, headers: {}, body }),
      response: encodeHttpResponse({ requestId, statusCode: 200, headers: {}, body: answer }),
    })
    return new Response(answer, { status: 200, headers: { 'x-antseed-request-id': requestId } })
  }
  const responseAuthReader = {
    async waitForVerified(input: { requestId: string; sellerPeerId: string; advertisedService: string }) {
      const bytes = signed.get(input.requestId)!
      return {
        requestId: input.requestId, status: 'verified' as const, failureReason: null,
        responseAuth: { requestId: input.requestId, sellerPeerId: input.sellerPeerId, advertisedService: input.advertisedService },
        signedPreimages: {
          encoding: 'antseed-http-codec-v1' as const, signatureEncoding: 'antseed-response-auth-signing-v1' as const,
          requestBase64: Buffer.from(bytes.request).toString('base64'), responseBase64: Buffer.from(bytes.response).toString('base64'),
          responseAuthSigningBase64: 'AA==', requestHash: `0x${'44'.repeat(32)}`, responseHash: `0x${'55'.repeat(32)}`,
        },
      }
    },
    close() {},
  } as unknown as SignedSellerRequestInput['responseAuthReader']
  const input = (extra: Partial<SignedSellerRequestInput> = {}): SignedSellerRequestInput => ({
    proxyBaseUrl: 'http://127.0.0.1:1/', peerId: PEER, service: 'test-model', responseAuthReader, limiter: new ConcurrencyLimiter(1), fetchFn,
    wait: async () => {},
    ...extra,
  })
  return { input, sent }
}

const NATIVE_PROBES: ReadonlyArray<{ path: VerifierProbePath; headers: Record<string, string>; body: Record<string, unknown> }> = [
  {
    path: '/v1/messages',
    headers: { 'anthropic-version': '2023-06-01' },
    body: { model: 'test-model', max_tokens: 16, system: [{ type: 'text', text: 'S', cache_control: { type: 'ephemeral' } }], messages: [{ role: 'user', content: [{ type: 'text', text: 'Q', cache_control: { type: 'ephemeral' } }] }], stream: false },
  },
  {
    path: '/v1/responses',
    headers: {},
    body: { model: 'test-model', max_output_tokens: 256, store: false, input: [{ role: 'developer', content: 'S' }, { role: 'user', content: 'Q' }], stream: false, prompt_cache_key: 'canary-0123456789abcdef' },
  },
  {
    path: '/v1/chat/completions',
    headers: {},
    body: { model: 'test-model', messages: [{ role: 'system', content: [{ type: 'text', text: 'S', cache_control: { type: 'ephemeral' } }] }, { role: 'user', content: 'Q' }], max_tokens: 16, stream: false },
  },
]

for (const probe of NATIVE_PROBES) {
  test(`a native probe to ${probe.path} goes to that path, and the signed bytes decode to it`, async () => {
    const { input, sent } = nativeSeller()
    const record = await askSellerSigned(input({ path: probe.path, extraHeaders: probe.headers }), probe.body)
    assert.equal(record.failureReason, null)
    assert.equal(sent.length, 1)
    assert.equal(sent[0]!.url, `http://127.0.0.1:1${probe.path}`, 'one slash between the proxy and the path')
    for (const [name, value] of Object.entries(probe.headers)) assert.equal(sent[0]!.headers.get(name), value)
    assert.equal(sent[0]!.headers.get('x-antseed-pin-peer'), PEER)
    assert.equal(sent[0]!.headers.get('x-antseed-capture-response-auth-preimages'), '1')
    assert.equal(sent[0]!.headers.get('content-type'), 'application/json')
    const exchange = signedExchange(record)
    assert.ok(exchange, 'the verified signed exchange decodes')
    assert.equal(exchange.requestPath, probe.path)
    assert.deepEqual(JSON.parse(new TextDecoder().decode(exchange.requestBody)), probe.body)
    assert.equal(exchange.response.statusCode, 200)
  })
}

test('without a path a probe goes to /v1/chat/completions, as before', async () => {
  const { input, sent } = nativeSeller()
  const record = await askSellerSigned(input(), { messages: [] })
  assert.equal(sent[0]!.url, 'http://127.0.0.1:1/v1/chat/completions')
  assert.equal(signedExchange(record)?.requestPath, '/v1/chat/completions')
})

test('extra headers never override the mandatory ones, in any letter case', async () => {
  const { input, sent } = nativeSeller()
  const record = await askSellerSigned(input({
    path: '/v1/messages',
    extraHeaders: {
      'anthropic-version': '2023-06-01',
      'x-antseed-attribution-tag': 'verifier-billing-0123456789abcdef',
      'X-Antseed-Pin-Peer': 'cd'.repeat(32),
      'x-antseed-request-id': 'forged',
      'Content-Type': 'text/plain',
      'x-antseed-capture-response-auth-preimages': '0',
    },
  }), { messages: [] })
  assert.equal(record.failureReason, null)
  const headers = sent[0]!.headers
  assert.equal(headers.get('x-antseed-pin-peer'), PEER)
  assert.equal(headers.get('x-antseed-request-id'), record.requestIds[0])
  assert.equal(headers.get('content-type'), 'application/json')
  assert.equal(headers.get('x-antseed-capture-response-auth-preimages'), '1')
  assert.equal(headers.get('anthropic-version'), '2023-06-01')
  assert.equal(headers.get('x-antseed-attribution-tag'), 'verifier-billing-0123456789abcdef')
})

test('a path the verifier does not probe is never sent', async () => {
  const { input, sent } = nativeSeller()
  const record = await askSellerSigned(input({ path: '/v1/completions' as VerifierProbePath }), { messages: [] })
  assert.equal(sent.length, 0)
  assert.equal(record.requestIds.length, 0)
  assert.match(record.failureReason ?? '', /path/)
})

test('a request stopped while it waits for a slot of the limiter is not sent once the slot comes free', async () => {
  const { input, events } = seller([{ status: 200 }])
  const limiter = new ConcurrencyLimiter(1)
  let release: () => void = () => {}
  const held = limiter.run(() => new Promise<void>((resolve) => { release = resolve }))
  const stop = new AbortController()
  let sent = 0
  const asking = askSellerSigned(input({ limiter, signal: stop.signal, onSend: () => { sent += 1 } }), { messages: [] })
  // The audit stops while every slot is taken; the slot comes free after it.
  await new Promise((resolve) => setTimeout(resolve, 10))
  stop.abort()
  release()
  await held
  const record = await asking
  assert.deepEqual(events, [], 'the request reached the buyer proxy after the audit stopped')
  assert.equal(sent, 0, 'the request was counted as sent')
  assert.equal(record.statusCode, null)
  assert.equal(record.failureReason, 'the audit was stopped')
})

test('expiring boundedProbeClock on first try preserves the timeout reason while plain AbortSignal.timeout keeps the audit-stopped reason', async () => {
  const parent = totalClock()
  const probeClock = boundedProbeClock({ ...parent, idleMs: 35 })
  let tries = 0
  try {
    const record = await askSellerSigned({
      proxyBaseUrl: 'http://127.0.0.1:1',
      peerId: PEER,
      service: 'claude-sonnet-5',
      responseAuthReader: { async waitForVerified() { throw new Error('unused') }, close() {} },
      limiter: new ConcurrencyLimiter(2),
      signal: probeClock.signal,
      clock: probeClock,
      fetchFn: async (_url, init) => {
        tries += 1
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
        })
      },
    }, { messages: [] })
    assert.equal(tries, 1)
    assert.equal(parent.signal.aborted, false, 'parent audit clock must stay active')
    assert.notEqual(record.failureReason, 'the audit was stopped')
    assert.match(record.failureReason ?? '', /did not answer the long text within 35ms/)
    assert.equal(signedRequestFailure(record), 'may-pass')

    // Plain AbortSignal.timeout (used by crowd deadlines, FLIPS, and output-echo) keeps `'the audit was stopped'`.
    const genericTimeout = await askSellerSigned({
      proxyBaseUrl: 'http://127.0.0.1:1',
      peerId: PEER,
      service: 'claude-sonnet-5',
      responseAuthReader: { async waitForVerified() { throw new Error('unused') }, close() {} },
      limiter: new ConcurrencyLimiter(2),
      signal: AbortSignal.timeout(25),
      fetchFn: async (_url, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
      }),
    }, { messages: [] })
    assert.equal(genericTimeout.failureReason, 'the audit was stopped')
    assert.equal(signedRequestFailure(genericTimeout), 'stopped')
  } finally {
    probeClock.close()
    parent.dispose()
  }
})

test('seller-attributable 429 resets the probe idle budget for the retry while buyer-local errors do not', async () => {
  const sleep = (ms: number, signal?: AbortSignal | null) => new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = () => { clearTimeout(timer); reject(signal!.reason) }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
  const makeReader = (signed: Map<string, { request: Uint8Array; response: Uint8Array }>) => ({
    async waitForVerified(input: { requestId: string; sellerPeerId: string; advertisedService: string }) {
      const bytes = signed.get(input.requestId)!
      return {
        requestId: input.requestId, status: 'verified' as const, failureReason: null,
        responseAuth: { requestId: input.requestId, sellerPeerId: input.sellerPeerId, advertisedService: input.advertisedService },
        signedPreimages: {
          encoding: 'antseed-http-codec-v1' as const, signatureEncoding: 'antseed-response-auth-signing-v1' as const,
          requestBase64: Buffer.from(bytes.request).toString('base64'), responseBase64: Buffer.from(bytes.response).toString('base64'),
          responseAuthSigningBase64: 'AA==', requestHash: `0x${'44'.repeat(32)}`, responseHash: `0x${'55'.repeat(32)}`,
        },
      }
    },
    close() {},
  }) as unknown as SignedSellerRequestInput['responseAuthReader']

  // 1. Seller returns HTTP 429 after 90ms of a 140ms idle budget; retry succeeds in 80ms (170ms total > 140ms, within fresh 140ms budget).
  {
    const parent = totalClock()
    const probeClock = boundedProbeClock({ ...parent, idleMs: 140 })
    const signed = new Map<string, { request: Uint8Array; response: Uint8Array }>()
    let tries = 0
    try {
      const record = await askSellerSigned({
        proxyBaseUrl: 'http://127.0.0.1:1',
        peerId: PEER,
        service: 'claude-sonnet-5',
        responseAuthReader: makeReader(signed),
        limiter: new ConcurrencyLimiter(2),
        signal: probeClock.signal,
        clock: probeClock,
        wait: async () => {},
        fetchFn: async (_url, init) => {
          tries += 1
          const requestId = new Headers(init?.headers).get('x-antseed-request-id')!
          if (tries === 1) {
            await sleep(90, init?.signal)
            return new Response('rate limited', {
              status: 429,
              headers: { 'x-antseed-request-id': requestId, 'x-antseed-fault-attribution': 'peer' },
            })
          }
          await sleep(80, init?.signal)
          const body = JSON.stringify({ object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] })
          signed.set(requestId, {
            request: encodeHttpRequest({ requestId, method: 'POST', path: '/v1/chat/completions', headers: {}, body: init!.body as Uint8Array }),
            response: encodeHttpResponse({ requestId, statusCode: 200, headers: {}, body: new TextEncoder().encode(body) }),
          })
          return new Response(body, { status: 200, headers: { 'x-antseed-request-id': requestId } })
        },
      }, { messages: [] })
      assert.equal(tries, 2)
      assert.equal(record.failureReason, null, `expected retry to succeed within fresh idle window, got: ${record.failureReason}`)
      assert.equal(signedExchange(record)?.response.statusCode, 200)
    } finally {
      probeClock.close()
      parent.dispose()
    }
  }

  // 2. Controls: local proxy 502 (no x-antseed-request-id) and buyer-fault 503 (x-antseed-fault-attribution: buyer) do NOT reset the idle clock.
  for (const [label, firstResponse] of [
    ['local proxy 502 without request id', () => new Response('peer unreachable', { status: 502 })],
    ['buyer-fault 503', (requestId: string) => new Response('buyer reserve error', {
      status: 503,
      headers: { 'x-antseed-request-id': requestId, 'x-antseed-fault-attribution': 'buyer' },
    })],
  ] as const) {
    const parent = totalClock()
    const probeClock = boundedProbeClock({ ...parent, idleMs: 140 })
    const signed = new Map<string, { request: Uint8Array; response: Uint8Array }>()
    let tries = 0
    try {
      const record = await askSellerSigned({
        proxyBaseUrl: 'http://127.0.0.1:1',
        peerId: PEER,
        service: 'claude-sonnet-5',
        responseAuthReader: makeReader(signed),
        limiter: new ConcurrencyLimiter(2),
        signal: probeClock.signal,
        clock: probeClock,
        wait: async () => {},
        fetchFn: async (_url, init) => {
          tries += 1
          const requestId = new Headers(init?.headers).get('x-antseed-request-id')!
          if (tries === 1) {
            await sleep(90, init?.signal)
            return firstResponse(requestId)
          }
          await sleep(80, init?.signal)
          const body = JSON.stringify({ object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] })
          signed.set(requestId, {
            request: encodeHttpRequest({ requestId, method: 'POST', path: '/v1/chat/completions', headers: {}, body: init!.body as Uint8Array }),
            response: encodeHttpResponse({ requestId, statusCode: 200, headers: {}, body: new TextEncoder().encode(body) }),
          })
          return new Response(body, { status: 200, headers: { 'x-antseed-request-id': requestId } })
        },
      }, { messages: [] })
      assert.equal(tries, 2, label)
      assert.match(record.failureReason ?? '', /did not answer the long text within 140ms/, `${label}: buyer-local error must not reset idle clock`)
    } finally {
      probeClock.close()
      parent.dispose()
    }
  }
})
