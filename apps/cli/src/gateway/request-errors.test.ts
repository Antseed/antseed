import assert from 'node:assert/strict'
import * as http from 'node:http'
import * as net from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import { peerFault, VIDEO_PRICE_HEADER, type PeerInfo, type RequestStreamCallbacks, type SerializedHttpRequest, type ServiceApiProtocol } from '@antseed/node'
import { GatewayAccounting, videoJobKey } from './accounting.js'
import { OtlpExporter, type RequestSpan } from './observability.js'
import { GatewayServer, parseErrorBody } from './server.js'
import { StreamResumeStore } from './stream-resume.js'
import { tempDataDir } from './console-api/test-support.js'
import { BuyerProxy } from '../proxy/buyer-proxy.js'
import { collectStreamingHttpOutcome, type StreamingHttpOutcome } from '../proxy/proxy-test-support.js'
import {
  STREAM_ERROR_CODE_TRAILER,
  STREAM_ERROR_MESSAGE_TRAILER,
  STREAM_ERROR_TRAILER_HEADER,
  sanitizeStreamErrorTrailerValue,
  withStreamErrorTrailer,
} from '../http/stream-interruption.js'

const NO_LIMITS = { daily: null, weekly: null, monthly: null, total: null }
const LIMIT_TRAILERS = {
  [STREAM_ERROR_CODE_TRAILER]: 'buyer_stream_limit',
  [STREAM_ERROR_MESSAGE_TRAILER]: 'Response exceeded local stream buffer limit',
}

test('error bodies: OpenAI, Anthropic, plain-string and non-JSON envelopes', () => {
  const parse = (body: string, status = 400) => parseErrorBody(Buffer.from(body), status)
  assert.deepEqual(parse('{"error":{"message":"Bad model","type":"invalid_request_error","code":"model_not_found"}}'), { code: 'model_not_found', message: 'Bad model' })
  assert.deepEqual(parse('{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', 529), { code: 'overloaded_error', message: 'Overloaded' })
  assert.deepEqual(parse('{"ok":false,"error":"no_peers_available"}', 503), { code: 'http_503', message: 'no_peers_available' })
  assert.deepEqual(parse('<html>Bad   Gateway</html>', 502), { code: 'http_502', message: '<html>Bad Gateway</html>' })
  assert.deepEqual(parse('', 500), { code: 'http_500', message: null })
  assert.equal(parse(JSON.stringify({ error: { message: 'y'.repeat(2_000) } })).message!.length, 500)
})

test('stream error trailer sanitization strips CR/LF and non-ASCII, truncates, and falls back when empty', () => {
  assert.equal(sanitizeStreamErrorTrailerValue('line 1\r\nline 2\t✓', 'fallback'), 'line 1 line 2')
  assert.equal(sanitizeStreamErrorTrailerValue('\r\n\t', 'fallback'), 'fallback')
  assert.equal(sanitizeStreamErrorTrailerValue('x'.repeat(800), 'fallback').length, 500)
})

async function fakeBuyer(respond: (res: http.ServerResponse, req: http.IncomingMessage) => void, port = 0): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => respond(res, req))
  })
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve))
  return { port: (server.address() as { port: number }).port, close: () => new Promise((resolve) => server.close(() => resolve())) }
}

async function post(port: number, secret: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' } }, (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode ?? 0))
    })
    req.on('error', reject)
    req.end('{"model":"open-model"}')
  })
}

test('the stream error trailer is announced only on a reply sent in chunks', async () => {
  let reply: { status: number; headers: http.OutgoingHttpHeaders; early: http.OutgoingHttpHeaders } = { status: 200, headers: {}, early: {} }
  let thrown: unknown = null
  const server = http.createServer((_req, res) => {
    const { status, headers, early } = reply
    for (const [name, value] of Object.entries(early)) res.setHeader(name, value!)
    try {
      res.writeHead(status, withStreamErrorTrailer(status, headers, { headers: { trailer: STREAM_ERROR_TRAILER_HEADER } }, res))
    } catch (error) {
      thrown = error
    }
    res.end(status === 200 ? 'ok' : undefined)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    for (const [label, announced, sent, method = 'GET'] of [
      ['in chunks', true, { status: 200 }],
      ['HEAD', false, { status: 200 }, 'HEAD'],
      ['204', false, { status: 204 }],
      ['304', false, { status: 304 }],
      ['content-length', false, { status: 200, headers: { 'content-length': '2' } }],
      ['Content-Length', false, { status: 200, headers: { 'Content-Length': '2' } }],
      ['CONTENT-LENGTH', false, { status: 200, headers: { 'CONTENT-LENGTH': '2' } }],
      ['a length set before', false, { status: 200, early: { 'Content-Length': '2' } }],
    ] as Array<[string, boolean, Partial<typeof reply>, string?]>) {
      reply = { status: 200, headers: {}, early: {}, ...sent }
      thrown = null
      const outcome = await collectStreamingHttpOutcome((onResponse) => http.request({ hostname: '127.0.0.1', port: (server.address() as net.AddressInfo).port, method }, onResponse))
      assert.equal(thrown, null, label)
      assert.equal(outcome.statusCode, reply.status, label)
      assert.equal(outcome.headers['trailer'], announced ? STREAM_ERROR_TRAILER_HEADER : undefined, label)
    }
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('failed requests keep the seller\'s error code and message, and buyer outages are recorded as such', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer((res) => {
    res.writeHead(429, { 'content-type': 'application/json' })
    res.end('{"error":{"type":"rate_limit_error","message":"Slow down"}}')
  })
  const accounting = new GatewayAccounting(store, { holdUsdc: 1_000, settleGraceMs: 10 })
  const options = { store, accounting, identityAddress: async () => null, spendFeedState: () => 'reporting' as const, refreshSpendFeed: async () => {} }
  const gateway = new GatewayServer({ ...options, buyerPort: buyer.port })
  const deadBuyer = new GatewayServer({ ...options, buyerPort: 1, buyerRestartHoldMs: 0 })
  try {
    const { secret } = store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null })
    assert.equal(await post(await gateway.start(), secret), 429)
    assert.equal(await post(await deadBuyer.start(), secret), 502)
    const [outage, limited] = store.listRequests({})
    assert.deepEqual([limited!.status, limited!.errorCode, limited!.errorMessage], [429, 'rate_limit_error', 'Slow down'])
    assert.deepEqual([outage!.status, outage!.errorCode], [502, 'buyer_unavailable'])
    assert.equal(store.usageReport({}, null).totals.failedRequests, 2)
  } finally {
    await gateway.stop()
    await deadBuyer.stop()
    await buyer.close()
    accounting.dispose()
    cleanup()
  }
})

test('a client that leaves before the buyer answers is recorded as its cancel, not a buyer outage', async () => {
  const { store, cleanup } = tempDataDir()
  let buyerGotRequest: () => void = () => {}
  const reached = new Promise<void>((resolve) => { buyerGotRequest = resolve })
  // The buyer never answers, like a seller still thinking.
  const buyer = await fakeBuyer(() => buyerGotRequest())
  const accounting = new GatewayAccounting(store, { holdUsdc: 1_000, settleGraceMs: 10 })
  const gateway = new GatewayServer({ store, accounting, buyerPort: buyer.port, identityAddress: async () => null, spendFeedState: () => 'reporting' as const, refreshSpendFeed: async () => {} })
  try {
    const { secret } = store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null })
    const port = await gateway.start()
    const req = http.request({ hostname: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' } })
    req.on('error', () => {})
    req.end('{"model":"open-model"}')
    await reached
    req.destroy()
    for (let attempt = 0; attempt < 100 && store.listRequests({})[0]?.status == null; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10))
    const [cancelled] = store.listRequests({})
    assert.deepEqual([cancelled!.status, cancelled!.errorCode], [499, 'client_closed_request'])
  } finally {
    await gateway.stop()
    await buyer.close()
    accounting.dispose()
    cleanup()
  }
})

/** A port nothing listens on, like a buyer between its old process and the new one. */
async function closedPort(): Promise<number> {
  const probe = await fakeBuyer(() => {})
  await probe.close()
  return probe.port
}

const ok = (res: http.ServerResponse): void => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end('{"ok":true}')
}

test('a request waits for a restarting buyer instead of failing, and gives up after the hold', async () => {
  const { store, cleanup } = tempDataDir()
  const buyerPort = await closedPort()
  const accounting = new GatewayAccounting(store, { holdUsdc: 1_000, settleGraceMs: 10 })
  const gateway = new GatewayServer({ store, accounting, buyerPort, buyerRestartHoldMs: 5_000, identityAddress: async () => null, spendFeedState: () => 'reporting' as const, refreshSpendFeed: async () => {} })
  const shortHold = new GatewayServer({ store, accounting, buyerPort: await closedPort(), buyerRestartHoldMs: 300, identityAddress: async () => null, spendFeedState: () => 'reporting' as const, refreshSpendFeed: async () => {} })
  let buyer: Awaited<ReturnType<typeof fakeBuyer>> | null = null
  try {
    const { secret } = store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null })
    const port = await gateway.start()
    const answered = post(port, secret)
    await new Promise((resolve) => setTimeout(resolve, 800))
    buyer = await fakeBuyer(ok, buyerPort)
    assert.equal(await answered, 200, 'the request reaches the buyer once it is back')
    assert.deepEqual(store.listRequests({}).map((row) => row.status), [200], 'one request, recorded once')

    assert.equal(await post(await shortHold.start(), secret), 502)
    assert.equal(store.listRequests({})[0]!.errorCode, 'buyer_unavailable')
  } finally {
    await gateway.stop()
    await shortHold.stop()
    await buyer?.close()
    accounting.dispose()
    cleanup()
  }
})

test('a capped video create does not wait for a restarting buyer, which may come back without its price check', async () => {
  const { store, cleanup } = tempDataDir()
  const accounting = new GatewayAccounting(store, { holdUsdc: 1_000, settleGraceMs: 10 })
  const gateway = new GatewayServer({
    store, accounting, buyerPort: await closedPort(), buyerRestartHoldMs: 5_000, identityAddress: async () => null,
    spendFeedState: () => 'reporting' as const, refreshSpendFeed: async () => {}, buyerHasCapability: () => true,
  })
  try {
    const { key, secret } = store.createKey({ label: 'k', limits: { daily: 1_000_000, monthly: null, total: null }, expiresAt: null })
    const port = await gateway.start()
    const startedAt = Date.now()
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port, path: '/api/v1/video/queue', method: 'POST', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' } }, (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      req.on('error', reject)
      req.end('{"model":"seedance","prompt":"An ant","duration":"8s"}')
    })
    assert.equal(status, 502)
    assert.ok(Date.now() - startedAt < 2_000, 'answered at once')
    assert.equal(accounting.heldUsdc(key.id), 0)
    assert.deepEqual(store.listVideoCommitments(Date.now()), [], 'no reservation is left')
  } finally {
    await gateway.stop()
    accounting.dispose()
    cleanup()
  }
})

test('a client that leaves while its request waits for the buyer is recorded as its cancel', async () => {
  const { store, cleanup } = tempDataDir()
  const accounting = new GatewayAccounting(store, { holdUsdc: 1_000, settleGraceMs: 10 })
  const gateway = new GatewayServer({ store, accounting, buyerPort: await closedPort(), buyerRestartHoldMs: 5_000, identityAddress: async () => null, spendFeedState: () => 'reporting' as const, refreshSpendFeed: async () => {} })
  try {
    const { secret } = store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null })
    const port = await gateway.start()
    const req = http.request({ hostname: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' } })
    req.on('error', () => {})
    req.end('{"model":"open-model"}')
    await new Promise((resolve) => setTimeout(resolve, 600))
    req.destroy()
    for (let attempt = 0; attempt < 100 && store.listRequests({})[0]?.status == null; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10))
    const [cancelled] = store.listRequests({})
    assert.deepEqual([cancelled!.status, cancelled!.errorCode], [499, 'client_closed_request'])
    assert.equal(accounting.heldUsdc(cancelled!.keyId), 0)
  } finally {
    await gateway.stop()
    accounting.dispose()
    cleanup()
  }
})

test('a capped key waits for the spend feed of a restarting buyer instead of failing closed at once', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer(ok)
  const accounting = new GatewayAccounting(store, { holdUsdc: 1_000, settleGraceMs: 10 })
  let state: 'reporting' | 'unreachable' = 'unreachable'
  let polls = 0
  const gateway = new GatewayServer({
    store, accounting, buyerPort: buyer.port, buyerRestartHoldMs: 5_000, identityAddress: async () => null,
    spendFeedState: () => state,
    refreshSpendFeed: async () => { polls += 1; if (polls >= 3) state = 'reporting' },
  })
  try {
    const { secret } = store.createKey({ label: 'capped', limits: { ...NO_LIMITS, monthly: 5_000_000 }, expiresAt: null })
    assert.equal(await post(await gateway.start(), secret), 200)
    assert.equal(polls, 3)
  } finally {
    await gateway.stop()
    await buyer.close()
    accounting.dispose()
    cleanup()
  }
})

test('stopping lets requests in flight finish, and closes the ones that outlast the drain', async () => {
  const { store, cleanup } = tempDataDir()
  const slow = await fakeBuyer((res) => { setTimeout(() => ok(res), 300) })
  const stuck = await fakeBuyer(() => {})
  const accounting = new GatewayAccounting(store, { holdUsdc: 1_000, settleGraceMs: 10 })
  const options = { store, accounting, identityAddress: async () => null, spendFeedState: () => 'reporting' as const, refreshSpendFeed: async () => {} }
  const draining = new GatewayServer({ ...options, buyerPort: slow.port })
  const bounded = new GatewayServer({ ...options, buyerPort: stuck.port, shutdownDrainMs: 200 })
  try {
    const { secret } = store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null })
    const answered = post(await draining.start(), secret)
    await new Promise((resolve) => setTimeout(resolve, 100))
    await draining.stop()
    assert.equal(await answered, 200, 'the request in flight finished before the gateway stopped')

    const cut = post(await bounded.start(), secret).catch(() => 'closed')
    await new Promise((resolve) => setTimeout(resolve, 100))
    const startedStop = Date.now()
    await bounded.stop()
    assert.ok(Date.now() - startedStop < 2_000, 'a request that never ends does not hold the stop')
    assert.equal(await cut, 'closed')
    for (let attempt = 0; attempt < 100 && store.listRequests({})[0]?.status == null; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10))
    const [closed] = store.listRequests({})
    assert.deepEqual([closed!.status, closed!.errorCode], [503, 'gateway_stopping'], 'the gateway closed it, not the client')
  } finally {
    await slow.close()
    await stuck.close().catch(() => {})
    accounting.dispose()
    cleanup()
  }
})

test('admission reads only capped periods, and a request that fails to start releases its hold', () => {
  const { store, cleanup } = tempDataDir()
  const accounting = new GatewayAccounting(store, { holdUsdc: 1_000, settleGraceMs: 10 })
  try {
    const owner = store.createOwner({ label: 'O', email: null })
    store.updateMember(owner.id, { limits: { monthly: 1_000 } })
    const { key } = store.createKey({ label: 'k', ownerMemberId: owner.id, limits: NO_LIMITS, expiresAt: null })
    const asked: string[][] = []
    const original = store.spendByPeriod.bind(store)
    store.spendByPeriod = (scope, now, periods) => {
      asked.push([Object.keys(scope)[0]!, ...(periods ?? [])])
      return original(scope, now, periods)
    }
    const first = accounting.admit(key)
    assert.ok(first.ok)
    assert.deepEqual(asked, [['memberId', 'monthly']], 'the uncapped key and workspace cost no query')
    assert.equal(accounting.admit(key).ok, false, 'the first hold leaves no room')
    accounting.release(first.ok ? first.tag : '')
    assert.equal(accounting.heldForMember(owner.id), 0)
    assert.equal(accounting.admit(key).ok, true)
  } finally {
    accounting.dispose()
    cleanup()
  }
})

test('the OTLP exporter keeps sending while a full batch is queued', async () => {
  const batches: number[] = []
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    batches.push(JSON.parse(String(init.body)).resourceSpans[0].scopeSpans[0].spans.length)
    return new Response(null, { status: 200 })
  }) as unknown as typeof fetch
  const settings = { otlpEndpoint: 'https://otel.example.test', otlpHeaders: {}, logContent: false, retentionDays: null }
  const exporter = new OtlpExporter(() => settings, { fetchImpl, flushIntervalMs: 60_000 })
  const span: RequestSpan = {
    tag: 'gw_1', method: 'POST', path: '/v1/responses', model: 'm', status: 200, startedAt: 1, finishedAt: 2,
    keyId: 'key_1', workspaceId: 'ws_default', memberId: null, endUser: null, sellerPeerId: null, latencyMs: 1,
  }
  for (let index = 0; index < 250; index += 1) exporter.record(span)
  await exporter.flush()
  assert.deepEqual(batches, [100, 100], 'one flush drains every full batch')
  await exporter.stop()
  assert.deepEqual(batches, [100, 100, 50], 'stop sends the rest')
})

function postStreamThroughGateway(
  port: number,
  secret: string,
  onData?: (chunk: string) => void,
  options: { path?: string; body?: string; accept?: string } = {},
): Promise<StreamingHttpOutcome> {
  return collectStreamingHttpOutcome(
    (onResponse) => http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: options.path ?? '/v1/chat/completions',
        method: 'POST',
        headers: {
          authorization: `Bearer ${secret}`,
          'content-type': 'application/json',
          ...(options.accept !== undefined ? { accept: options.accept } : { accept: 'text/event-stream' }),
        },
      },
      onResponse,
    ),
    {
      body: options.body ?? '{"model":"open-model","stream":true,"messages":[{"role":"user","content":"hi"}]}',
      onData,
    },
  )
}

async function waitForFinishedRequest(store: ReturnType<typeof tempDataDir>['store']) {
  for (let attempt = 0; attempt < 100 && store.listRequests({})[0]?.finishedAt == null; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  const [recorded] = store.listRequests({})
  assert.ok(recorded)
  return recorded
}

test('an interrupted upstream stream aborts the client transfer and is recorded as a failed request', async () => {
  const { store, cleanup } = tempDataDir()
  let releaseAbort!: () => void
  const abortGate = new Promise<void>((resolve) => { releaseAbort = resolve })
  const buyer = await fakeBuyer((res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-antseed-request-id': 'buyer-req-cut' })
    res.write('data: {"id":"chatcmpl-1","choices":[{"delta":{"content":"partial"}}]}\n\n')
    void abortGate.then(() => {
      res.destroy()
    })
  })
  const accounting = new GatewayAccounting(store, { holdUsdc: 1_000, settleGraceMs: 10 })
  const gateway = new GatewayServer({
    store,
    accounting,
    buyerPort: buyer.port,
    identityAddress: async () => null,
    spendFeedState: () => 'reporting' as const,
    refreshSpendFeed: async () => {},
  })
  try {
    const { secret } = store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null })
    const port = await gateway.start()
    const outcome = await postStreamThroughGateway(port, secret, () => releaseAbort())

    assert.equal(outcome.timedOut, false, 'gateway streaming request must not time out before receiving the partial chunk')
    assert.equal(outcome.statusCode, 200)
    assert.match(outcome.body, /partial/)
    assert.equal(outcome.endedCleanly, false, 'client transfer must abort instead of ending cleanly')
    assert.equal(outcome.complete, false)
    assert.equal(outcome.failed, true)

    const recorded = await waitForFinishedRequest(store)
    assert.equal(recorded.status, 502)
    assert.equal(recorded.errorCode, 'upstream_stream_interrupted')
    assert.ok(recorded.errorMessage && recorded.errorMessage.length > 0)
    assert.equal(store.listRequests({ status: 'error' }).length, 1)
    assert.equal(store.listRequests({ status: 'ok' }).length, 0)
    assert.equal(store.usageReport({}, null).totals.failedRequests, 1)
  } finally {
    releaseAbort()
    await gateway.stop()
    await buyer.close()
    accounting.dispose()
    cleanup()
  }
})

test('an interrupted resumable upstream stream aborts the client transfer and is recorded as a failed request', async () => {
  const { store, dir, cleanup } = tempDataDir()
  let releaseAbort!: () => void
  const abortGate = new Promise<void>((resolve) => { releaseAbort = resolve })
  const buyer = await fakeBuyer((res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-antseed-request-id': 'buyer-req-resumable-cut' })
    res.write('data: {"id":"chatcmpl-2","choices":[{"delta":{"content":"partial"}}]}\n\n')
    void abortGate.then(() => {
      res.destroy()
    })
  })
  const accounting = new GatewayAccounting(store, { holdUsdc: 1_000, settleGraceMs: 10 })
  const streamResume = new StreamResumeStore({ dir: join(dir, 'stream-resume'), graceMs: 10_000 })
  streamResume.prepare()
  const gateway = new GatewayServer({
    store,
    accounting,
    buyerPort: buyer.port,
    identityAddress: async () => null,
    spendFeedState: () => 'reporting' as const,
    refreshSpendFeed: async () => {},
    streamResume,
  })
  try {
    const { secret } = store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null })
    const port = await gateway.start()
    const outcome = await postStreamThroughGateway(port, secret, () => releaseAbort())

    assert.equal(outcome.timedOut, false, 'resumable gateway streaming request must not time out before receiving the partial chunk')
    assert.equal(outcome.statusCode, 200)
    assert.match(outcome.body, /partial/)
    assert.equal(outcome.endedCleanly, false)
    assert.equal(outcome.complete, false)
    assert.equal(outcome.failed, true)

    const recorded = await waitForFinishedRequest(store)
    assert.equal(recorded.status, 502)
    assert.equal(recorded.errorCode, 'upstream_stream_interrupted')
    assert.equal(store.usageReport({}, null).totals.failedRequests, 1)
    assert.equal(streamResume.size, 0)
  } finally {
    releaseAbort()
    await gateway.stop()
    await buyer.close()
    accounting.dispose()
    cleanup()
  }
})

test('a translated stream error trailer over a complete HTTP 200 transfer is recorded as a failed gateway request', async () => {
  const { store, cleanup } = tempDataDir()
  const buyer = await fakeBuyer((res) => {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'x-antseed-request-id': 'buyer-req-translated-limit',
      trailer: `${STREAM_ERROR_TRAILER_HEADER}, x-example-note`,
    })
    res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}\n\n')
    res.write('event: error\ndata: {"type":"error","error":{"type":"api_error","message":"Response exceeded local stream buffer limit"}}\n\n')
    res.addTrailers({ ...LIMIT_TRAILERS, 'x-example-note': 'not for clients' })
    res.end()
  })
  const accounting = new GatewayAccounting(store, { holdUsdc: 1_000, settleGraceMs: 10 })
  const gateway = new GatewayServer({
    store,
    accounting,
    buyerPort: buyer.port,
    identityAddress: async () => null,
    spendFeedState: () => 'reporting' as const,
    refreshSpendFeed: async () => {},
  })
  try {
    const { secret } = store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null })
    const port = await gateway.start()
    const outcome = await postStreamThroughGateway(port, secret)

    assert.equal(outcome.statusCode, 200)
    assert.equal(outcome.headers['trailer'], STREAM_ERROR_TRAILER_HEADER, 'only the stream error trailer is announced')
    assert.deepEqual({ ...outcome.trailers }, LIMIT_TRAILERS, 'only the stream error trailer is passed on')
    assert.equal(outcome.endedCleanly, true)
    assert.equal(outcome.complete, true)
    assert.match(outcome.body, /partial/)
    assert.match(outcome.body, /event: error/)
    assert.match(outcome.body, /Response exceeded local stream buffer limit/)

    const recorded = await waitForFinishedRequest(store)
    assert.equal(recorded.status, 502)
    assert.equal(recorded.errorCode, 'buyer_stream_limit')
    assert.equal(recorded.errorMessage, 'Response exceeded local stream buffer limit')
    assert.equal(store.listRequests({ status: 'error' }).length, 1)
    assert.equal(store.listRequests({ status: 'ok' }).length, 0)
    assert.equal(store.usageReport({}, null).totals.failedRequests, 1)
  } finally {
    await gateway.stop()
    await buyer.close()
    accounting.dispose()
    cleanup()
  }
})

test('a translated stream error trailer on a resumable stream is recorded as a failed gateway request', async () => {
  const { store, dir, cleanup } = tempDataDir()
  const buyer = await fakeBuyer((res) => {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'x-antseed-request-id': 'buyer-req-resumable-translated-limit',
      trailer: `${STREAM_ERROR_TRAILER_HEADER}, x-example-note`,
    })
    res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}\n\n')
    res.write('event: error\ndata: {"type":"error","error":{"type":"api_error","message":"Response exceeded local stream buffer limit"}}\n\n')
    res.addTrailers({ ...LIMIT_TRAILERS, 'x-example-note': 'not for clients' })
    res.end()
  })
  const accounting = new GatewayAccounting(store, { holdUsdc: 1_000, settleGraceMs: 10 })
  const streamResume = new StreamResumeStore({ dir: join(dir, 'stream-resume'), graceMs: 10_000 })
  streamResume.prepare()
  const gateway = new GatewayServer({
    store,
    accounting,
    buyerPort: buyer.port,
    identityAddress: async () => null,
    spendFeedState: () => 'reporting' as const,
    refreshSpendFeed: async () => {},
    streamResume,
  })
  try {
    const { secret } = store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null })
    const port = await gateway.start()
    const outcome = await postStreamThroughGateway(port, secret)

    assert.equal(outcome.statusCode, 200)
    assert.equal(outcome.headers['trailer'], STREAM_ERROR_TRAILER_HEADER, 'only the stream error trailer is announced')
    assert.deepEqual({ ...outcome.trailers }, LIMIT_TRAILERS, 'only the stream error trailer is passed on')
    assert.equal(outcome.endedCleanly, true)
    assert.equal(outcome.complete, true)
    assert.match(outcome.body, /partial/)
    assert.match(outcome.body, /event: error/)
    assert.match(outcome.body, /Response exceeded local stream buffer limit/)

    const recorded = await waitForFinishedRequest(store)
    assert.equal(recorded.status, 502)
    assert.equal(recorded.errorCode, 'buyer_stream_limit')
    assert.equal(recorded.errorMessage, 'Response exceeded local stream buffer limit')
    assert.equal(store.listRequests({ status: 'error' }).length, 1)
    assert.equal(store.usageReport({}, null).totals.failedRequests, 1)
    assert.equal(streamResume.size, 0)
  } finally {
    await gateway.stop()
    await buyer.close()
    accounting.dispose()
    cleanup()
  }
})

test('a resumable stream that ends with an error trailer while waiting for retry is evicted so the retry starts fresh', async () => {
  const { store, dir, cleanup } = tempDataDir()
  let calls = 0
  let releaseErrorTrailer!: () => void
  const errorGate = new Promise<void>((resolve) => { releaseErrorTrailer = resolve })
  const buyer = await fakeBuyer((res) => {
    calls += 1
    if (calls === 1) {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'x-antseed-request-id': 'buyer-req-detached-error',
        trailer: STREAM_ERROR_TRAILER_HEADER,
      })
      res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}\n\n')
      void errorGate.then(() => {
        res.write('event: error\ndata: {"type":"error","error":{"type":"api_error","message":"Response exceeded local stream buffer limit"}}\n\n')
        res.addTrailers({
          [STREAM_ERROR_CODE_TRAILER]: 'buyer_stream_limit',
          [STREAM_ERROR_MESSAGE_TRAILER]: 'Response exceeded local stream buffer limit',
        })
        res.end()
      })
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-antseed-request-id': 'buyer-req-fresh-retry' })
    res.end('data: {"choices":[{"delta":{"content":"fresh-retry"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  })
  const accounting = new GatewayAccounting(store, { holdUsdc: 1_000, settleGraceMs: 10 })
  const streamResume = new StreamResumeStore({ dir: join(dir, 'stream-resume'), graceMs: 10_000 })
  streamResume.prepare()
  const logs: string[] = []
  const gateway = new GatewayServer({
    store,
    accounting,
    buyerPort: buyer.port,
    identityAddress: async () => null,
    spendFeedState: () => 'reporting' as const,
    refreshSpendFeed: async () => {},
    streamResume,
    onLog: (line) => { logs.push(line) },
  })
  try {
    const { secret } = store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null })
    const port = await gateway.start()
    const payload = '{"model":"open-model","stream":true,"messages":[{"role":"user","content":"retry-me"}]}'
    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/v1/chat/completions',
          method: 'POST',
          headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', accept: 'text/event-stream' },
        },
        (res) => {
          res.once('data', () => {
            clearTimeout(timer)
            req.destroy()
            resolve()
          })
        },
      )
      const timer = setTimeout(() => {
        req.destroy()
        reject(new Error('first chunk timed out'))
      }, 3_000)
      timer.unref()
      req.on('error', () => {})
      req.end(payload)
    })

    // Wait for detach to actually mark the stream waiting for retry, then finish upstream with an error trailer.
    for (let attempt = 0; attempt < 100 && !logs.some((line) => line.includes('kept for its retry')); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.ok(logs.some((line) => line.includes('kept for its retry')), 'gateway must have detached the client and kept the stream for retry')
    assert.equal(streamResume.size, 1)
    releaseErrorTrailer()

    const failedRow = await waitForFinishedRequest(store)
    assert.equal(failedRow.status, 502)
    assert.equal(failedRow.errorCode, 'buyer_stream_limit')
    assert.equal(streamResume.size, 0, 'failed resumable stream must be evicted instead of remaining claimable')

    const retryOutcome = await postStreamThroughGateway(port, secret, undefined, { body: payload })
    assert.equal(calls, 2, 'retry after error-trailed stream must hit the buyer fresh instead of replaying the error')
    assert.equal(retryOutcome.statusCode, 200)
    assert.match(retryOutcome.body, /fresh-retry/)
  } finally {
    releaseErrorTrailer()
    await gateway.stop()
    await buyer.close()
    accounting.dispose()
    cleanup()
  }
})

/** The same request as `postStreamThroughGateway` from an HTTP/1.0 client, and the whole reply as text. */
function postStreamOverHttp10(port: number, secret: string, body: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(`POST /v1/chat/completions HTTP/1.0\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${secret}\r\nContent-Type: application/json\r\nAccept: text/event-stream\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
    })
    let reply = ''
    socket.setEncoding('utf8')
    socket.setTimeout(3_000, () => socket.destroy(new Error('no whole reply in time')))
    socket.on('data', (chunk) => { reply += chunk })
    socket.once('error', (error) => reject(Object.assign(error, { reply })))
    socket.once('end', () => resolve(reply))
  })
}

test('how a stream ended reaches the client, also one that takes it up again', { timeout: 30_000 }, async (t) => {
  const partial = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'
  const end = 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
  for (const { label, failed, retried, http10 = false } of [
    { label: 'whole', failed: false, retried: false },
    { label: 'whole, taken up again', failed: false, retried: true },
    { label: 'failed, taken up again', failed: true, retried: true },
    { label: 'whole, HTTP/1.0', failed: false, retried: false, http10: true },
    { label: 'whole, taken up again over HTTP/1.0', failed: false, retried: true, http10: true },
    { label: 'failed, HTTP/1.0', failed: true, retried: false, http10: true },
    { label: 'failed, taken up again over HTTP/1.0', failed: true, retried: true, http10: true },
  ]) {
    await t.test(label, async () => {
      const { store, dir, cleanup } = tempDataDir()
      let calls = 0
      let release!: () => void
      const finishing = new Promise<void>((resolve) => { release = resolve })
      const buyer = await fakeBuyer((res) => {
        calls += 1
        res.writeHead(200, { 'content-type': 'text/event-stream', trailer: STREAM_ERROR_TRAILER_HEADER })
        res.write(partial)
        void finishing.then(() => {
          if (failed) res.addTrailers(LIMIT_TRAILERS)
          res.end(end)
        })
      })
      const accounting = new GatewayAccounting(store, { holdUsdc: 1_000, settleGraceMs: 10 })
      const streamResume = new StreamResumeStore({ dir: join(dir, 'stream-resume'), graceMs: 10_000 })
      streamResume.prepare()
      const logs: string[] = []
      const gateway = new GatewayServer({
        store,
        accounting,
        buyerPort: buyer.port,
        identityAddress: async () => null,
        spendFeedState: () => 'reporting' as const,
        refreshSpendFeed: async () => {},
        streamResume,
        onLog: (line) => { logs.push(line) },
      })
      const body = '{"model":"open-model","stream":true,"messages":[{"role":"user","content":"hi"}]}'
      try {
        const { secret } = store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null })
        const port = await gateway.start()
        if (retried) {
          await new Promise<void>((resolve) => {
            const first = http.request({ hostname: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', accept: 'text/event-stream' } }, (res) => {
              res.once('data', () => {
                first.destroy()
                resolve()
              })
            })
            first.on('error', () => {})
            first.end(body)
          })
          for (let i = 0; i < 200 && !logs.some((line) => line.includes('kept for its retry')); i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
        }
        if (http10) {
          const reply = postStreamOverHttp10(port, secret, body)
          setTimeout(release, 50)
          const text = await reply
          assert.match(text, /^HTTP\/1\.1 200 /)
          assert.doesNotMatch(text, /trailer|x-antseed-stream-error/i, 'an HTTP/1.0 reply has no trailers')
          const error = 'data: {"error":{"message":"Response exceeded local stream buffer limit","type":"buyer_stream_limit"}}\n\n'
          assert.ok(text.endsWith(`\r\n\r\n${partial}${failed ? error : end}`), 'the text, and an event that says it failed in place of the end')
        } else {
          const outcome = await postStreamThroughGateway(port, secret, () => release(), { body })
          assert.equal(outcome.statusCode, 200)
          assert.equal(outcome.endedCleanly, true)
          assert.equal(outcome.body, partial + end)
          assert.equal(outcome.headers['trailer'], STREAM_ERROR_TRAILER_HEADER)
          assert.deepEqual({ ...outcome.trailers }, failed ? LIMIT_TRAILERS : {})
        }
        assert.equal(calls, 1, 'one generation')
        const recorded = await waitForFinishedRequest(store)
        assert.equal(recorded.status, failed ? 502 : 200)
      } finally {
        release()
        await gateway.stop()
        await buyer.close()
        accounting.dispose()
        cleanup()
      }
    })
  }
})

test('a retry over another HTTP version takes up the same answer, and is told of a failure as its own version needs', { timeout: 30_000 }, async (t) => {
  const partial = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'
  const end = 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
  const error = 'data: {"error":{"message":"The seller did not finish the answer","type":"upstream_stream_interrupted"}}\n\n'
  const body = '{"model":"open-model","stream":true,"messages":[{"role":"user","content":"hi"}]}'
  for (const [first, retry] of [['1.1', '1.0'], ['1.0', '1.1'], ['1.1', '1.1'], ['1.0', '1.0']] as const) for (const failed of [true, false]) {
    await t.test(`HTTP/${first}, then HTTP/${retry}, ${failed ? 'not finished' : 'whole'}`, async () => {
      const { store, dir, cleanup } = tempDataDir()
      const holds: Array<string | string[] | undefined> = []
      let release!: () => void
      const finishing = new Promise<void>((resolve) => { release = resolve })
      const buyer = await fakeBuyer((res, req) => {
        const hold = req.headers['x-antseed-hold-stream-end']
        holds.push(hold)
        res.writeHead(200, { 'content-type': 'text/event-stream', trailer: STREAM_ERROR_TRAILER_HEADER })
        res.write(partial)
        // As the buyer ends a stream, also one that its seller cuts.
        void finishing.then(() => {
          if (failed && hold !== '1') return res.destroy()
          if (failed) res.addTrailers({ [STREAM_ERROR_CODE_TRAILER]: 'upstream_stream_interrupted' })
          res.end(failed ? error : end)
        })
      })
      const accounting = new GatewayAccounting(store, { holdUsdc: 1_000, settleGraceMs: 10 })
      const streamResume = new StreamResumeStore({ dir: join(dir, 'stream-resume'), graceMs: 10_000 })
      streamResume.prepare()
      const logs: string[] = []
      const gateway = new GatewayServer({
        store,
        accounting,
        buyerPort: buyer.port,
        identityAddress: async () => null,
        spendFeedState: () => 'reporting' as const,
        refreshSpendFeed: async () => {},
        streamResume,
        onLog: (line) => { logs.push(line) },
      })
      try {
        const { secret } = store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null })
        const port = await gateway.start()
        // The reply to one request; with `leave`, only up to its first text.
        const send = (version: string, leave: boolean): Promise<{ text: string; broken: boolean }> => new Promise((resolve) => {
          let text = ''
          let broken = false
          const socket = net.connect(port, '127.0.0.1', () => {
            socket.write(`POST /v1/chat/completions HTTP/${version}\r\nHost: 127.0.0.1\r\nConnection: close\r\nAuthorization: Bearer ${secret}\r\nContent-Type: application/json\r\nAccept: text/event-stream\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
          })
          socket.setEncoding('utf8')
          socket.setTimeout(5_000, () => socket.destroy(new Error('no reply in time')))
          socket.on('data', (chunk) => {
            text += chunk
            if (!text.includes('partial')) return
            if (leave) socket.destroy()
            else release()
          })
          socket.once('error', () => { broken = true })
          socket.once('close', () => resolve({ text, broken: broken || (version === '1.1' && !text.includes('\r\n0\r\n')) }))
        })
        await send(first, true)
        for (let i = 0; i < 200 && !logs.some((line) => line.includes('kept for its retry')); i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
        const { text, broken } = await send(retry, false)
        assert.deepEqual(holds, [first === '1.0' ? '1' : undefined], 'one generation')
        // Over HTTP/1.1 a failure breaks the answer off, or comes with the trailer; over HTTP/1.0 only an event can tell it.
        const breaksOff = failed && first === '1.1' && retry === '1.1'
        assert.equal(broken, breaksOff, 'broken off')
        assert.equal(text.split(error.trim()).length - 1, failed && !breaksOff ? 1 : 0, 'told in the stream')
        assert.equal(/\r\nx-antseed-stream-error: upstream_stream_interrupted\r\n/i.test(text), failed && first === '1.0' && retry === '1.1', 'told by the trailer')
        assert.equal(text.includes('[DONE]'), !failed)
        assert.equal((await waitForFinishedRequest(store)).status, failed ? 502 : 200)
      } finally {
        release()
        await gateway.stop()
        await buyer.close()
        accounting.dispose()
        cleanup()
      }
    })
  }
})

test('an HTTP/1.0 client is told once that a stream failed, or its transfer breaks off', { timeout: 30_000 }, async (t) => {
  const partial = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'
  const told = 'data: {"error":{"message":"upstream refused"}}\n\n'
  const error = 'data: {"error":{"message":"Response exceeded local stream buffer limit","type":"buyer_stream_limit"}}\n\n'
  const image = '{"data":['
  for (const [label, resumable, contentType, frames, received] of [
    ['passed on', false, 'text/event-stream', partial, partial + error],
    ['kept for a retry', true, 'text/event-stream', partial, partial + error],
    ['passed on, the stream says it itself', false, 'text/event-stream', partial + told, partial + told],
    ['kept for a retry, the stream says it itself', true, 'text/event-stream', partial + told, partial + told],
    ['passed on, the stream says it itself without a blank line', false, 'text/event-stream', partial + told.trimEnd(), partial + told],
    ['kept for a retry, the stream says it itself without a blank line', true, 'text/event-stream', partial + told.trimEnd(), partial + told],
    ['passed on, after the end', false, 'text/event-stream', `${partial}data: [DONE]\n\n`, partial + error],
    ['kept for a retry, after the end', true, 'text/event-stream', `${partial}data: [DONE]\n\n`, partial + error],
    ['no event stream', false, 'application/json', image, null],
  ] as const) {
    await t.test(label, async () => {
      const { store, dir, cleanup } = tempDataDir()
      const buyer = await fakeBuyer((res) => {
        res.writeHead(200, { 'content-type': contentType, trailer: STREAM_ERROR_TRAILER_HEADER })
        res.write(frames)
        setTimeout(() => {
          res.addTrailers(LIMIT_TRAILERS)
          res.end()
        }, 50)
      })
      const accounting = new GatewayAccounting(store, { holdUsdc: 1_000, settleGraceMs: 10 })
      const streamResume = new StreamResumeStore({ dir: join(dir, 'stream-resume'), graceMs: 10_000 })
      streamResume.prepare()
      const gateway = new GatewayServer({
        store,
        accounting,
        buyerPort: buyer.port,
        identityAddress: async () => null,
        spendFeedState: () => 'reporting' as const,
        refreshSpendFeed: async () => {},
        ...(resumable ? { streamResume } : {}),
      })
      try {
        const { secret } = store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null })
        const port = await gateway.start()
        const reply = postStreamOverHttp10(port, secret, '{"model":"open-model","stream":true,"messages":[{"role":"user","content":"hi"}]}')
        if (received === null) await assert.rejects(reply, { code: 'ECONNRESET' })
        else assert.ok((await reply).endsWith(`\r\n\r\n${received}`))
        assert.equal((await waitForFinishedRequest(store)).status, 502)
        assert.equal(streamResume.size, 0)
      } finally {
        await gateway.stop()
        await buyer.close()
        accounting.dispose()
        cleanup()
      }
    })
  }
})

test('an HTTP/1.0 stream with more after its end than the gateway holds back is recorded as failed', { timeout: 60_000 }, async (t) => {
  const partial = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'
  const done = 'data: [DONE]\n\n'
  const large = `data: {"choices":[],"note":"${'x'.repeat(1024 * 1024)}"}\n\n`.repeat(17)
  const error = 'data: {"error":{"message":"Response exceeded local stream buffer limit","type":"buyer_stream_limit"}}\n\n'
  for (const resumable of [false, true]) {
    for (const [label, frames, received, status] of [
      ['more than it holds', partial + done + large, partial + error, 502],
      // Nothing is held back before the end, however long the stream is.
      ['a long stream', partial + large + done, partial + large + done, 200],
    ] as const) {
      await t.test(`${label}, ${resumable ? 'kept for a retry' : 'passed on'}`, async () => {
        const { store, dir, cleanup } = tempDataDir()
        const buyer = await fakeBuyer((res) => {
          res.writeHead(200, { 'content-type': 'text/event-stream', trailer: STREAM_ERROR_TRAILER_HEADER })
          res.end(frames)
        })
        const accounting = new GatewayAccounting(store, { holdUsdc: 1_000, settleGraceMs: 10 })
        const streamResume = new StreamResumeStore({ dir: join(dir, 'stream-resume'), graceMs: 10_000 })
        streamResume.prepare()
        const gateway = new GatewayServer({
          store,
          accounting,
          buyerPort: buyer.port,
          identityAddress: async () => null,
          spendFeedState: () => 'reporting' as const,
          refreshSpendFeed: async () => {},
          ...(resumable ? { streamResume } : {}),
        })
        try {
          const { secret } = store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null })
          const port = await gateway.start()
          const reply = await postStreamOverHttp10(port, secret, '{"model":"open-model","stream":true,"messages":[{"role":"user","content":"hi"}]}')
          assert.ok(reply.slice(reply.indexOf('\r\n\r\n') + 4) === received, 'the whole stream, or an error in place of its end')
          const recorded = await waitForFinishedRequest(store)
          assert.equal(recorded.status, status)
          assert.equal(recorded.errorCode, status === 502 ? 'buyer_stream_limit' : null)
          assert.equal(streamResume.size, 0)
        } finally {
          await gateway.stop()
          await buyer.close()
          accounting.dispose()
          cleanup()
        }
      })
    }
  }
})

test('an HTTP/1.0 client that leaves once it is told of more than the gateway holds back is recorded as failed', { timeout: 60_000 }, async (t) => {
  const partial = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'
  const large = `data: {"choices":[],"note":"${'x'.repeat(1024 * 1024)}"}\n\n`.repeat(17)
  const body = '{"model":"open-model","stream":true,"messages":[{"role":"user","content":"hi"}]}'
  for (const { label, resumable, retried, answered } of [
    { label: 'passed on', resumable: false, retried: false, answered: false },
    { label: 'kept for a retry', resumable: true, retried: false, answered: false },
    { label: 'taken up again', resumable: true, retried: true, answered: false },
    { label: 'taken up again, already recorded as answered', resumable: true, retried: true, answered: true },
  ]) {
    await t.test(label, async () => {
      const { store, dir, cleanup } = tempDataDir()
      let calls = 0
      let release!: () => void
      const goingOn = new Promise<void>((resolve) => { release = resolve })
      const buyer = await fakeBuyer((res) => {
        calls += 1
        res.on('error', () => {})
        res.writeHead(200, { 'content-type': 'text/event-stream', trailer: STREAM_ERROR_TRAILER_HEADER })
        res.write(partial)
        // The retry takes the answer up before the rest of it, unless the answer is over by then.
        void (retried && !answered ? goingOn : Promise.resolve()).then(() => {
          res.write('data: [DONE]\n\n' + large)
          if (answered) res.end()
        })
      })
      const accounting = new GatewayAccounting(store, { holdUsdc: 1_000, settleGraceMs: 10 })
      const finishes: string[] = []
      const finish = accounting.finish.bind(accounting)
      accounting.finish = (tag) => { finishes.push(tag); finish(tag) }
      let before: Awaited<ReturnType<typeof waitForFinishedRequest>> | undefined
      const logs: string[] = []
      const onLog = (line: string): void => { logs.push(line) }
      const streamResume = new StreamResumeStore({ dir: join(dir, 'stream-resume'), graceMs: 10_000, onLog })
      streamResume.prepare()
      const gateway = new GatewayServer({
        store,
        accounting,
        buyerPort: buyer.port,
        identityAddress: async () => null,
        spendFeedState: () => 'reporting' as const,
        refreshSpendFeed: async () => {},
        onLog,
        ...(resumable ? { streamResume } : {}),
      })
      try {
        const { secret } = store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null })
        const port = await gateway.start()
        if (retried) {
          await new Promise<void>((resolve) => {
            const first = http.request({ hostname: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', accept: 'text/event-stream' } }, (res) => {
              res.once('data', () => {
                first.destroy()
                resolve()
              })
            })
            first.on('error', () => {})
            first.end(body)
          })
          for (let i = 0; i < 200 && !logs.some((line) => line.includes('kept for its retry')); i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
          if (answered) before = await waitForFinishedRequest(store)
        }
        if (answered) assert.deepEqual([before?.status, before?.errorCode], [200, null])
        // Reads until it is told, then hangs up.
        const reply = await new Promise<string>((resolve, reject) => {
          let text = ''
          const socket = net.connect(port, '127.0.0.1', () => {
            socket.write(`POST /v1/chat/completions HTTP/1.0\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${secret}\r\nContent-Type: application/json\r\nAccept: text/event-stream\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
          })
          socket.setEncoding('utf8')
          socket.setTimeout(10_000, () => socket.destroy(new Error('not told in time')))
          socket.on('data', (chunk) => {
            text += chunk
            if (text.includes('partial')) release()
            if (text.includes('buyer_stream_limit')) socket.destroy()
          })
          socket.once('error', reject)
          socket.once('close', () => resolve(text))
        })
        assert.equal(reply.split('"error"').length - 1, 1, 'told once')
        const recorded = await waitForFinishedRequest(store)
        assert.equal(recorded.status, answered ? 200 : 502)
        assert.equal(recorded.errorCode, 'buyer_stream_limit')
        assert.equal(recorded.errorMessage, 'Response exceeded local stream buffer limit')
        // The buyer's answer stays recorded and settled as it was: only its delivery failed.
        if (answered) assert.deepEqual(recorded, { ...before, errorCode: recorded.errorCode, errorMessage: recorded.errorMessage })
        assert.equal(finishes.length, 1, 'finished once')
        for (let i = 0; i < 200 && streamResume.size > 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
        assert.equal(streamResume.size, 0, 'a retry does not get the failed answer again')
        assert.equal(logs.filter((line) => line.includes('Response exceeded local stream buffer limit')).length, 1, 'logged once')
        assert.equal(calls, 1, 'one generation')
      } finally {
        release()
        await gateway.stop()
        await buyer.close()
        accounting.dispose()
        cleanup()
      }
    })
  }
})

test('a stream that breaks off is a failed transfer for an HTTP/1.0 client too', { timeout: 30_000 }, async (t) => {
  const partial = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'
  for (const resumable of [false, true]) {
    await t.test(resumable ? 'kept for a retry' : 'passed on', async () => {
      const { store, dir, cleanup } = tempDataDir()
      const buyer = await fakeBuyer((res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(partial)
        setTimeout(() => res.destroy(), 50)
      })
      const accounting = new GatewayAccounting(store, { holdUsdc: 1_000, settleGraceMs: 10 })
      const streamResume = new StreamResumeStore({ dir: join(dir, 'stream-resume'), graceMs: 10_000 })
      streamResume.prepare()
      const gateway = new GatewayServer({
        store,
        accounting,
        buyerPort: buyer.port,
        identityAddress: async () => null,
        spendFeedState: () => 'reporting' as const,
        refreshSpendFeed: async () => {},
        ...(resumable ? { streamResume } : {}),
      })
      try {
        const { secret } = store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null })
        const port = await gateway.start()
        const reply = postStreamOverHttp10(port, secret, '{"model":"open-model","stream":true,"messages":[{"role":"user","content":"hi"}]}')
        await assert.rejects(reply, (error: NodeJS.ErrnoException & { reply: string }) => error.code === 'ECONNRESET' && error.reply.endsWith(partial))
      } finally {
        await gateway.stop()
        await buyer.close()
        accounting.dispose()
        cleanup()
      }
    })
  }
})

test('an interrupted video create transfer preserves accepted job ownership and budget commitment while logging the transfer failure', async () => {
  const { store, cleanup } = tempDataDir()
  let releaseAbort!: () => void
  const abortGate = new Promise<void>((resolve) => { releaseAbort = resolve })
  const buyer = await fakeBuyer((res) => {
    res.writeHead(200, {
      'content-type': 'application/json',
      'x-antseed-request-id': 'buyer-req-video-cut',
      [VIDEO_PRICE_HEADER]: '250000',
    })
    res.write(JSON.stringify({ queue_id: 'job-interrupted-1' }))
    void abortGate.then(() => {
      res.destroy()
    })
  })
  const accounting = new GatewayAccounting(store, { holdUsdc: 1_000, settleGraceMs: 10 })
  const gateway = new GatewayServer({
    store,
    accounting,
    buyerPort: buyer.port,
    identityAddress: async () => null,
    spendFeedState: () => 'reporting' as const,
    refreshSpendFeed: async () => {},
    buyerHasCapability: () => true,
  })
  try {
    const { key, secret } = store.createKey({ label: 'video-key', limits: { ...NO_LIMITS, daily: 1_000_000 }, expiresAt: null })
    const port = await gateway.start()
    const outcome = await postStreamThroughGateway(port, secret, () => releaseAbort(), {
      path: '/api/v1/video/queue',
      body: JSON.stringify({ model: 'seedance', prompt: 'An ant', duration: '8s' }),
      accept: 'application/json',
    })

    assert.equal(outcome.timedOut, false, 'video create request must not time out before receiving the accepted payload')
    assert.equal(outcome.statusCode, 200)
    assert.match(outcome.body, /job-interrupted-1/)
    assert.equal(outcome.endedCleanly, false)
    assert.equal(outcome.complete, false)
    assert.equal(outcome.failed, true)

    const recorded = await waitForFinishedRequest(store)
    assert.equal(recorded.status, 502)
    assert.equal(recorded.errorCode, 'upstream_stream_interrupted')
    assert.equal(store.findVideoJobCreator('job-interrupted-1'), key.id, 'request log must retain accepted video job creator')
    assert.equal(store.usageReport({}, null).totals.failedRequests, 1)

    const job = videoJobKey('venice-video', 'job-interrupted-1')
    assert.equal(accounting.videoJobOwner(job), key.id, 'accepted video job must keep its owner on interrupted HTTP transfer')
    assert.equal(accounting.videoJobHeldUsdc(job), 250_000, 'accepted video job must keep its budget commitment on interrupted HTTP transfer')
    assert.deepEqual(
      store.listVideoCommitments(Date.now()).map((row) => ({ job: row.job, keyId: row.keyId, amountUsdc: row.amountUsdc })),
      [{ job, keyId: key.id, amountUsdc: 250_000 }],
    )
  } finally {
    releaseAbort()
    await gateway.stop()
    await buyer.close()
    accounting.dispose()
    cleanup()
  }
})

test('a client that left takes up a finished stream again, and gets a new one when its seller did not finish', { timeout: 30_000 }, async (t) => {
  const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'open-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  // A space: enough to send the headers on, and still no answer.
  const opening = chunk({ role: 'assistant', content: ' ' })
  const half = chunk({ content: 'half' })
  const whole = half + chunk({}, 'stop') + 'data: [DONE]\n\n'
  const error = 'event: error\ndata: {"type":"error","error":{"type":"api_error","message":"upstream failed"}}\n\n'
  const lost = () => new Error('Connection to seller closed during request')
  const event = (type: string, value: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`
  const created = event('response.created', { response: { id: 'r1', status: 'in_progress' } })
  const text = event('response.output_text.delta', { delta: 'half' })
  const usage = 'data: {"choices":[],"usage":{"completion_tokens":10}}\n\n'
  const completed = event('response.completed', { response: { status: 'completed', output: [] } })
  const native = { path: '/v1/responses', seller: 'openai-responses', first: created } as const
  const cases: Array<{ label: string; path?: string; seller?: ServiceApiProtocol; first?: string; rest: string; throws?: () => Error; kept?: boolean }> = [
    { label: 'native, whole', rest: whole, kept: true },
    { label: 'native, half', rest: half },
    { label: 'native, an error event', rest: half + error },
    ...['null', '{}', '[]', '""'].flatMap((empty) => ['/v1/chat/completions', '/v1/messages'].map((path) => (
      { label: `an error of ${empty} before the end, ${path}`, path, rest: whole.replace(half, `${half}data: {"error":${empty}}\n\n`) }))),
    { label: 'native, connection lost', rest: half, throws: lost },
    { label: 'native, a worker stream the buyer rejected', rest: half + error, throws: () => peerFault('failed verification', 'peer-protocol-violation') },
    { label: 'native, a first event with no blank line after it', first: ': keepalive\n\n', rest: half.trimEnd() },
    { label: 'native, only keepalives and a retry time', first: ': keepalive\n\n', rest: 'retry: 1000\n\n' },
    { label: 'native Responses, only its first event', ...native, rest: '' },
    { label: 'native Responses, a usage chunk and [DONE]', ...native, rest: text + usage + 'data: [DONE]\n\n', throws: lost },
    { label: 'native Responses, tool arguments after the end', ...native, rest: text + completed + event('response.function_call_arguments.delta', { delta: 'tail' }), throws: lost },
    { label: 'translated, more text after the finish reason', path: '/v1/messages', rest: half + chunk({}, 'stop') + chunk({ content: 'tail' }) },
    { label: 'translated, more text after the finish reason, connection lost', path: '/v1/messages', rest: half + chunk({}, 'stop') + chunk({ content: 'tail' }), throws: lost },
    { label: 'native, a first event cut between its lines', first: ': keepalive\n\n', rest: 'data: {"choices":[\ndata: {"index":0,"delta":{"content":"half"}}' },
    { label: 'native, a chunk cut after [DONE], connection lost', rest: whole + half.slice(0, -10), throws: lost },
    { label: 'native, another format', first: ': keepalive\n\n', rest: 'data: {"type":"message","data":"half"}\n\n', kept: true },
    { label: 'translated, text with no blank line after it past the finish reason', path: '/v1/messages', rest: half + chunk({}, 'stop') + chunk({ content: 'tail' }).trimEnd() },
    { label: 'translated, the same, connection lost', path: '/v1/messages', rest: half + chunk({}, 'stop') + chunk({ content: 'tail' }).trimEnd(), throws: lost },
    { label: 'translated from Responses, the same', ...native, path: '/v1/chat/completions', rest: text + completed + text.trimEnd() },
    { label: 'translated, a content filter reason twice', path: '/v1/messages', rest: half + chunk({}, 'content_filter') + chunk({}, 'content_filter') + 'data: [DONE]\n\n', kept: true },
    { label: 'translated, whole', path: '/v1/messages', rest: whole, kept: true },
    { label: 'translated, half', path: '/v1/messages', rest: half },
    { label: 'translated, an error event', path: '/v1/messages', rest: half + error },
    { label: 'translated to Responses, nothing in it', path: '/v1/responses', rest: chunk({}, 'stop') + 'data: [DONE]\n\n' },
  ]
  for (const { label, path = '/v1/chat/completions', seller = 'openai-chat-completions', first = opening, rest, throws, kept = false } of cases) {
    await t.test(label, async () => {
      const { store, dir, cleanup } = tempDataDir()
      const peer = { peerId: 'b'.repeat(40), lastSeen: Date.now(), providers: ['openai'], providerServiceApiProtocols: { openai: { services: { 'open-model': [seller] } } } } as unknown as PeerInfo
      let calls = 0
      let release!: () => void
      const clientLeft = new Promise<void>((resolve) => { release = resolve })
      const proxy = new BuyerProxy({
        port: 0,
        dataDir: join(dir, 'buyer'),
        node: {
          router: { allowsPeerForPolicy: () => true, onResult: () => {} },
          sendRequestStream: async (_peer: PeerInfo, sent: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
            calls += 1
            const head = { requestId: sent.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array() }
            const send = (text: string, done = false) => callbacks.onResponseChunk?.({ requestId: sent.requestId, data: Buffer.from(text), done })
            callbacks.onResponseStart?.(head, { streaming: true })
            send(first)
            if (calls === 1) await clientLeft
            send(calls === 1 ? rest : (seller === 'openai-responses' ? text + completed : whole).replace('half', 'fresh'))
            if (calls === 1 && throws) throw throws()
            send('', true)
            return { ...head, body: Buffer.from(rest) }
          },
        } as never,
      })
      ;(proxy as any)._getPeers = async () => [peer]
      ;(proxy as any)._cacheLastUpdatedAtMs = Date.now()
      const buyer = http.createServer((req, res) => { void (proxy as any)._handleRequest(req, res) })
      await new Promise<void>((resolve) => buyer.listen(0, '127.0.0.1', resolve))
      const accounting = new GatewayAccounting(store, { holdUsdc: 1_000, settleGraceMs: 10 })
      const streamResume = new StreamResumeStore({ dir: join(dir, 'stream-resume'), graceMs: 10_000 })
      streamResume.prepare()
      const logs: string[] = []
      const gateway = new GatewayServer({
        store,
        accounting,
        buyerPort: (buyer.address() as { port: number }).port,
        identityAddress: async () => null,
        spendFeedState: () => 'reporting' as const,
        refreshSpendFeed: async () => {},
        streamResume,
        onLog: (line) => { logs.push(line) },
      })
      const body = JSON.stringify(path === '/v1/responses'
        ? { model: 'open-model', stream: true, input: 'hi' }
        : { model: 'open-model', stream: true, max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] })
      try {
        const { secret } = store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null })
        const port = await gateway.start()
        await new Promise<void>((resolve) => {
          const req = http.request({ hostname: '127.0.0.1', port, path, method: 'POST', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', accept: 'text/event-stream' } }, () => {
            req.destroy()
            resolve()
          })
          req.on('error', () => {})
          req.end(body)
        })
        for (let i = 0; i < 200 && !logs.some((line) => line.includes('kept for its retry')); i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
        assert.ok(logs.some((line) => line.includes('kept for its retry')), 'the answer goes on without its client')
        release()
        // A kept answer is logged once it is fetched, a failed one at once.
        if (!kept) {
          const recorded = await waitForFinishedRequest(store)
          assert.equal(recorded.status, 502)
          assert.equal(recorded.errorCode, 'upstream_stream_interrupted')
          assert.equal(streamResume.size, 0)
        }
        const retry = await postStreamThroughGateway(port, secret, undefined, { path, body })
        assert.equal(retry.statusCode, 200)
        assert.equal(retry.endedCleanly, true)
        assert.equal(calls, kept ? 1 : 2)
        assert.match(retry.body, kept ? /half/ : /fresh/)
      } finally {
        release()
        await gateway.stop()
        buyer.closeAllConnections()
        await new Promise<void>((resolve) => buyer.close(() => resolve()))
        accounting.dispose()
        cleanup()
      }
    })
  }
})
