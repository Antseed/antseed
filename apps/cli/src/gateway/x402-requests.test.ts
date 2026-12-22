import assert from 'node:assert/strict'
import { once } from 'node:events'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { STREAM_ERROR_CODE_TRAILER, STREAM_ERROR_TRAILER_HEADER } from '../http/stream-interruption.js'
import { GatewayAccounting } from './accounting.js'
import { tempDataDir } from './console-api/test-support.js'
import { GatewayServer } from './server.js'
import type { SpendFeedState } from './spend-feed.js'
import { GatewayStore } from './store.js'
import { StreamResumeStore } from './stream-resume.js'
import { X402Requests, readX402Requests } from './x402-requests.js'
import { decodeHeaderJson, encodeHeaderJson, type PaymentRequired, type SettlementResponse } from './x402.js'

const FILE = {
  keyId: 'key-1',
  facilitator: 'https://facilitator.example.com',
  network: 'canton:mainnet',
  payTo: 'operator::1220aa',
  token: { id: 'USDCx', admin: 'usdc-admin::1220bb' },
  prices: { 'deepseek-v4-flash': '0.01', 'glm-5': '0.05' },
  maxInputBytes: 4000,
  maxOutputTokens: 500,
}
const FEE = { feePayer: 'facilitator::1220cc', synchronizerId: 'global-domain::1220dd' }
const receiptOf = (payment: string) => ({ success: true, transaction: `update-of-${payment}`, network: 'canton:mainnet', payer: 'payer::1220ee' })

type Answer = (res: http.ServerResponse, req: http.IncomingMessage, body: string) => unknown

function json(res: http.ServerResponse, status: number, body: object): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
}

const event = (delta: object, finish_reason: string | null = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 3_000
  while (!check()) {
    assert.ok(Date.now() < deadline, 'timed out')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** A gateway that sells `FILE`, in front of a buyer and a facilitator whose answers a test can replace. */
async function sell(t: TestContext, daily: number | null = null) {
  const { dir, store, cleanup } = tempDataDir()
  const { key, secret } = store.createKey({ label: 'Sold requests', buyerIdentity: 'team-a', limits: { daily, monthly: null, total: null }, expiresAt: null })
  const paid = new Set<string>()
  const capabilities = ['free-only-routing']
  const answers: Record<'buyer' | 'supported' | 'verify' | 'settle', Answer> = {
    // The gateway also asks its buyer what it can do.
    buyer: (res) => json(res, 200, { capabilities, choices: [{ message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' }] }),
    supported: (res) => json(res, 200, { kinds: [{ x402Version: 2, scheme: 'exact', network: 'canton:mainnet', extra: { ...FEE, carriages: ['inline'] } }] }),
    verify: (res) => json(res, 200, { isValid: true }),
    // Like the Canton ledger, it settles a payment once.
    settle: (res, _req, body) => {
      const { hash } = JSON.parse(body).paymentPayload.payload
      json(res, 200, paid.has(hash) ? { ...receiptOf(hash), success: false, errorReason: 'invalid_exact_canton_payment_already_settled' } : receiptOf(hash))
      paid.add(hash)
    },
  }
  const alerted: string[] = []
  const logged: string[] = []
  const served: Array<{ path: string; headers: http.IncomingHttpHeaders; body: string }> = []
  const settled: Array<{ paymentPayload: { payload: { hash: string } }; paymentRequirements: object }> = []
  const spendFeed: { state: SpendFeedState; refreshed?: Promise<void> } = { state: 'reporting' }
  const listen = async (answer: Answer): Promise<http.Server> => {
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      answer(res, req, Buffer.concat(chunks).toString('utf8'))
    })
    await once(server.listen(0, '127.0.0.1'), 'listening')
    return server
  }
  const portOf = (server: http.Server): number => (server.address() as AddressInfo).port
  const buyer = await listen((res, req, body) => {
    if (req.method === 'POST') served.push({ path: req.url!, headers: req.headers, body })
    answers.buyer(res, req, body)
  })
  const facilitator = await listen((res, req, body) => {
    if (req.url === '/settle') settled.push(JSON.parse(body))
    answers[req.url!.slice(1) as 'supported' | 'verify' | 'settle'](res, req, body)
  })
  const file = join(dir, 'x402-requests.json')
  writeFileSync(file, JSON.stringify({ ...FILE, keyId: key.id, facilitator: `http://127.0.0.1:${portOf(facilitator)}` }))
  let port = 0
  const start = async () => {
    const store = new GatewayStore(dir)
    const accounting = new GatewayAccounting(store, { holdUsdc: 300_000 })
    const gateway = new GatewayServer({
      store,
      accounting,
      buyerPort: portOf(buyer),
      identityAddress: async () => null,
      controlSecret: 'secret',
      buyerHasCapability: (capability) => capabilities.includes(capability),
      spendFeedState: () => spendFeed.state,
      refreshSpendFeed: async () => spendFeed.refreshed,
      alerts: { limitRefused: () => {}, outOfCredits: ({ id }) => alerted.push(id) },
      streamResume: new StreamResumeStore({ dir: join(dir, 'stream-resume') }),
      x402Requests: new X402Requests(readX402Requests(file), store),
      shutdownDrainMs: 50,
      onLog: (message) => logged.push(message),
    })
    port = await gateway.start()
    return async () => {
      await gateway.stop()
      // As in the runtime, the store closes a moment later, when the connections that were cut have closed.
      await new Promise((resolve) => setTimeout(resolve, 20))
      accounting.dispose()
      store.close()
    }
  }
  let stop = await start()
  const restart = async () => {
    await stop()
    stop = await start()
  }
  t.after(async () => {
    await stop()
    for (const server of [buyer, facilitator]) server.closeAllConnections()
    await Promise.all([buyer, facilitator].map((server) => new Promise((resolve) => server.close(resolve))))
    cleanup()
  })
  /** Sends a request without a key. `payment` names the transaction that its PAYMENT-SIGNATURE of over 16 KiB carries. */
  const open = (payment: string | null, body: object | string | Buffer = {}, headers: http.OutgoingHttpHeaders = {}): http.ClientRequest => {
    const signature = payment && encodeHeaderJson({ x402Version: 2, payload: { hash: payment, transaction: 'x'.repeat(12 * 1024) } })
    const req = http.request({ port, path: '/v1/chat/completions?beta=true', method: 'POST', headers: { 'content-type': 'application/json', ...(signature ? { 'payment-signature': signature } : {}), ...headers } })
    req.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify({ model: 'deepseek-v4-flash', messages: [{ role: 'user', content: 'Hello' }], max_tokens: 500, ...body }))
    return req
  }
  const ask = async (...args: Parameters<typeof open>) => {
    const [res] = await once(open(...args), 'response') as [http.IncomingMessage]
    const chunks: Buffer[] = []
    for await (const chunk of res) chunks.push(chunk as Buffer)
    const header = <T>(name: string): T | null => decodeHeaderJson<T>(String(res.headers[name] ?? ''))
    return { status: res.statusCode, headers: res.headers, error: JSON.parse(Buffer.concat(chunks).toString('utf8')).error, required: header<PaymentRequired>('payment-required'), receipt: header<SettlementResponse>('payment-response') }
  }
  /** Keeps the next answer of a server back; resolves to the function that sends it. */
  const holdBack = (step: keyof typeof answers) => new Promise<() => void>((resolve) => {
    const answer = answers[step]
    answers[step] = (...args) => {
      answers[step] = answer
      resolve(() => answer(...args))
    }
  })
  return { store, key, secret, paid, capabilities, answers, buyerServer: buyer, alerted, logged, served, settled, spendFeed, restart, open, ask, holdBack }
}

test('a request without an API key is answered once its payment on Canton settles', async (t) => {
  const { secret, answers, served, settled, ask } = await sell(t)
  const { verify } = answers
  const asked = await ask(null)
  assert.equal(asked.status, 402)
  assert.deepEqual(asked.required!.accepts, [{
    scheme: 'exact',
    network: 'canton:mainnet',
    amount: '100000000',
    asset: 'USDCx',
    payTo: FILE.payTo,
    maxTimeoutSeconds: 60,
    extra: { assetTransferMethod: 'transfer-factory', paymentFlow: 'upfront', ...FEE, instrumentId: FILE.token, executeBeforeSeconds: 120 },
  }])
  assert.equal((await ask(null, {}, { 'payment-signature': 'not a payment' })).required!.error, 'invalid_payload')
  for (const [status, answer, error] of [
    [200, { isValid: false, invalidReason: 'invalid_exact_canton_signature' }, 'invalid_exact_canton_signature'],
    [400, { error: 'paymentPayload.accepted is required' }, 'invalid_payload'],
  ] as const) {
    answers.verify = (res) => json(res, status, answer)
    assert.equal((await ask('tx-1')).required!.error, error)
  }
  answers.verify = verify
  assert.equal(settled.length, 0)
  assert.equal(served.length, 0)

  const paid = await ask('tx-1')
  assert.equal(paid.status, 200)
  assert.deepEqual(paid.receipt, receiptOf('tx-1'))
  assert.deepEqual(settled[0]!.paymentRequirements, asked.required!.accepts[0])
  assert.equal((await ask('tx-1')).status, 402)
  assert.equal(served.length, 1)

  // A request with a key does not pay, and one with a wrong key is still refused.
  assert.equal((await ask('tx-2', {}, { authorization: `Bearer ${secret}` })).status, 200)
  assert.equal(served[1]!.headers['payment-signature'], undefined)
  assert.equal((await ask('tx-2', {}, { authorization: 'Bearer wrong' })).status, 401)
  assert.equal(settled.length, 1)
})

test('a payment whose request failed buys one more try at the same price, also after a restart', async (t) => {
  const { key, answers, alerted, settled, restart, ask } = await sell(t)
  const { buyer } = answers
  // The gateway is out of credits: the operator is told, and the client is not asked to pay again.
  const outOfCredits = { code: 'antseed_buyer_fault', param: 'insufficient_deposits', message: 'You are out of Antseed credits' }
  answers.buyer = (res) => json(res, 402, { error: outOfCredits })
  const failed = await ask('tx-1')
  assert.equal(failed.status, 503)
  assert.deepEqual(failed.error, outOfCredits)
  assert.deepEqual(alerted, [key.id])
  assert.equal((await ask('tx-1', { model: 'glm-5' })).status, 402)
  assert.equal(settled.length, 2)

  await restart()
  const forwarded = new Promise<() => void>((resolve) => { answers.buyer = (...args) => resolve(() => buyer(...args)) })
  const again = ask('tx-1')
  const answer = await forwarded
  assert.equal((await ask('tx-1')).status, 503)
  answer()
  const { status, receipt } = await again
  assert.equal(status, 200)
  assert.deepEqual(receipt, receiptOf('tx-1'))
  await restart()
  assert.equal((await ask('tx-1')).status, 402)
  assert.equal(settled.length, 2)
})

test('an answer that breaks off, or is an error, does not use its payment', async (t) => {
  const { store, answers, settled, open, ask } = await sell(t)
  const stream = async (start: string, finish: (res: http.ServerResponse) => unknown) => {
    answers.buyer = (res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', trailer: STREAM_ERROR_TRAILER_HEADER }).write(start)
      setTimeout(() => finish(res), 20)
    }
    const [res] = await once(open('tx-1', { stream: true }), 'response') as [http.IncomingMessage]
    await new Promise((resolve) => res.on('error', () => {}).on('close', resolve).resume())
    return res.statusCode
  }
  const hel = event({ content: 'Hel' })
  for (const [start, fail] of [
    [hel, (res) => res.destroy()],
    [hel, (res) => {
      res.addTrailers({ [STREAM_ERROR_CODE_TRAILER]: 'seller_failed' })
      res.end()
    }],
    // The buyer ends a stream that it did not translate as if it were whole.
    [hel, (res) => res.end()],
    [hel, (res) => res.end('event: error\ndata: {"error":{"message":"The provider failed"}}\n\ndata: [DONE]\n\n')],
    [': waiting\n\n', (res) => res.end()],
  ] as Array<[string, (res: http.ServerResponse) => unknown]>) assert.equal(await stream(start, fail), 200)
  // A provider can fail with status 200, also when a part of its answer is there.
  const error = { message: 'The provider failed' }
  const choice = { message: { role: 'assistant', content: 'Hel' }, finish_reason: 'stop' }
  for (const failure of [{ error }, { choices: [] }, { error, choices: [choice] }, { choices: [{ ...choice, error }] }, { choices: [{ ...choice, finish_reason: 'error' }] }]) {
    answers.buyer = (res) => json(res, 200, failure)
    assert.equal((await ask('tx-1')).status, 200)
  }
  assert.equal(await stream(hel, (res) => res.end(event({ content: 'lo' }) + event({}, 'stop'))), 200)
  assert.equal((await ask('tx-1')).status, 402)
  assert.equal(settled.length, 1)
  assert.equal(store.listRequests({ status: 'ok' }).length, 1)
})

test('a client that leaves before its request is sent keeps its payment, one that leaves later has used it', async (t) => {
  const { answers, buyerServer, logged, served, settled, restart, open, ask } = await sell(t)
  const { buyer, settle } = answers
  const leave = async (req: http.ClientRequest) => {
    req.on('error', () => {})
    req.destroy()
    // Another round trip: by then the gateway has seen the first client leave.
    await ask(null)
  }
  const settling = new Promise<() => void>((resolve) => { answers.settle = (...args) => resolve(() => settle(...args)) })
  const early = open('tx-1')
  const finishSettling = await settling
  await leave(early)
  finishSettling()
  answers.settle = settle
  await ask(null)
  assert.equal(served.length, 0)

  // Once it is paid, it waits for a buyer that is restarting.
  const { port } = buyerServer.address() as AddressInfo
  await new Promise((resolve) => buyerServer.close(resolve))
  const waiting = open('tx-1')
  await waitFor(() => logged.some((message) => message.includes('until the buyer is back')))
  await leave(waiting)
  await once(buyerServer.listen(port, '127.0.0.1'), 'listening')
  assert.equal((await ask('tx-1')).status, 200)
  assert.equal(settled.length, 1)

  const stream = async (payment: string, status = 200) => {
    const streaming = new Promise<http.IncomingMessage>((resolve) => {
      answers.buyer = (res, req) => {
        res.writeHead(status, { 'content-type': 'text/event-stream' }).write(event({ content: 'Hel' }))
        resolve(req)
      }
    })
    const late = open(payment, { stream: true })
    const [upstream] = await Promise.all([streaming, once(late, 'response')])
    late.on('error', () => {})
    answers.buyer = buyer
    return { late, upstream }
  }
  for (const [payment, status, next] of [['tx-2', 200, 402], ['tx-3', 503, 200]] as const) {
    const { late, upstream } = await stream(payment, status)
    await Promise.all([once(upstream.socket, 'close'), leave(late)])
    assert.equal((await ask(payment, { stream: true })).status, next)
  }
  // The gateway reads a 402 of the buyer to its end before it answers.
  const failing = new Promise<http.IncomingMessage>((resolve) => {
    answers.buyer = (res, req) => {
      res.writeHead(402, { 'content-type': 'application/json' }).write('{')
      resolve(req)
    }
  })
  const unanswered = open('tx-7')
  const upstream = await failing
  await ask(null)
  answers.buyer = buyer
  await Promise.all([once(upstream.socket, 'close'), leave(unanswered)])
  assert.equal((await ask('tx-7')).status, 200)

  // When the gateway stops first, the payment still buys the request.
  await stream('tx-4')
  await restart()
  assert.equal((await ask('tx-4', { stream: true })).status, 200)
})

test('a payment with an unknown outcome is answered 503, never 402', async (t) => {
  const { paid, answers, served, restart, ask } = await sell(t)
  const { verify, settle } = answers
  const unknown = async (payment: string) => {
    const { status, error } = await ask(payment)
    assert.equal(status, 503)
    assert.equal(error.code, 'payment_unavailable')
  }
  answers.verify = (res) => json(res, 429, { error: 'rate limited' })
  await unknown('tx-0')
  answers.verify = verify

  const refusal = { success: false, errorReason: 'invalid_exact_canton_insufficient_funds' }
  const lost: Answer[] = [
    (res) => json(res, 200, { success: false, errorReason: 'settlement_pending' }),
    (res) => json(res, 200, { success: false, errorReason: 'unexpected_settle_error' }),
    (res) => json(res, 200, { success: false, errorReason: null }),
    (res) => json(res, 200, { success: true, transaction: '' }),
    (res) => json(res, 400, { errorReason: 'rate_limited' }),
    (res) => json(res, 429, refusal),
    (res) => json(res, 500, refusal),
    (res) => res.destroy(),
  ]
  for (const [index, answer] of lost.entries()) {
    const payment = `tx-${index}`
    // It settles all the same.
    paid.add(payment)
    answers.settle = answer
    await unknown(payment)
    // The ledger refuses a payment that it has executed, and a facilitator need not know why, or in which transaction.
    for (const errorReason of ['invalid_exact_canton_execute_failed', 'invalid_exact_canton_payment_already_settled']) {
      answers.settle = (res) => json(res, 200, { success: false, errorReason, transaction: '' })
      await unknown(payment)
    }
  }
  assert.equal(served.length, 0)

  await restart()
  answers.settle = settle
  // By now a payment would not pass a check.
  answers.verify = (res) => json(res, 200, { isValid: false, invalidReason: 'invalid_exact_canton_expired' })
  for (const index of lost.keys()) {
    const { status, receipt } = await ask(`tx-${index}`)
    assert.equal(status, 200)
    assert.deepEqual(receipt, receiptOf(`tx-${index}`))
    assert.equal((await ask(`tx-${index}`)).status, 402)
  }
  assert.equal(served.length, lost.length)
})

test('one ledger transaction buys one request, whatever header it comes in', async (t) => {
  const { paid, answers, served, ask } = await sell(t)
  const { settle } = answers
  const askWith = (payment: object) => ask(null, {}, { 'payment-signature': encodeHeaderJson({ payload: { hash: 'tx-1' }, ...payment }) })
  assert.equal((await ask('tx-1')).status, 200)
  answers.settle = (res) => json(res, 503, { error: 'rate limited' })
  assert.equal((await askWith({ x402Version: 2 })).status, 503)
  answers.settle = settle
  assert.equal((await askWith({ x402Version: 2 })).status, 402)
  // Not even when the facilitator reports the settlement once more.
  answers.settle = (res) => json(res, 200, receiptOf('tx-1'))
  assert.equal((await askWith({ x402Version: 3 })).required!.error, 'duplicate_settlement')
  // One that bought something elsewhere buys nothing here.
  answers.settle = settle
  paid.add('tx-2')
  for (let tries = 0; tries < 2; tries += 1) assert.equal((await ask('tx-2')).status, 402)
  assert.equal(served.length, 1)
})

test('payments being checked hold none of the budget, and their number is limited', async (t) => {
  const { store, key, secret, answers, settled, ask } = await sell(t)
  // Room for one request at a time.
  store.updateWorkspace(key.workspaceId, { limits: { daily: 300_000 } })
  const waiting: http.ServerResponse[] = []
  const stalled = new Promise<void>((resolve) => { answers.verify = (res) => { if (waiting.push(res) === 32) resolve() } })
  const refused = Array.from({ length: 32 }, (_, index) => ask(`tx-${index}`))
  await stalled
  assert.equal((await ask('tx-32')).status, 503)
  assert.equal((await ask(null)).status, 402)
  assert.equal((await ask(null, {}, { authorization: `Bearer ${secret}` })).status, 200)

  answers.verify = (res) => json(res, 200, { isValid: false, invalidReason: 'invalid_exact_canton_signature' })
  for (const res of waiting) answers.verify(res, res.req, '')
  for (const { status } of await Promise.all(refused)) assert.equal(status, 402)
  assert.equal((await ask('tx-32')).required!.error, 'invalid_exact_canton_signature')
  assert.equal(settled.length, 0)
})

test('a request that can cost more than its price is refused before it is paid', async (t) => {
  const { settled, ask } = await sell(t)
  for (const [body, headers] of [
    [{ model: 'kimi-k2.6' }],
    [{ service: 'kimi-k2.6' }],
    [{ n: 3 }],
    [{ max_tokens: 501 }],
    [{ max_tokens: undefined }],
    [{ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/large.png' } }] }] }],
    [{}, { 'x-antseed-pin-peer': 'a'.repeat(40) }],
  ] as Array<[object, http.OutgoingHttpHeaders?]>) {
    const { status, error } = await ask('tx-1', body, headers)
    assert.equal(status, 400)
    assert.equal(error.code, 'request_not_sold')
  }
  assert.equal((await ask('tx-1', { messages: [{ role: 'user', content: 'x'.repeat(4000) }] })).status, 413)
  assert.equal(settled.length, 0)
})

test('a request its key has no budget for is refused before it is paid', async (t) => {
  const { store, key, settled, ask } = await sell(t, 1_000_000)
  store.recordLedgerEntry({ kind: 'spend', keyId: key.id, buyerIdentity: key.buyerIdentity, amountUsdc: 1_000_000, externalRef: 'spent', createdAt: Date.now() })
  const { required, error } = await ask('tx-1')
  assert.equal(error.code, 'spend_limit_reached')
  assert.equal(required, null)
  assert.equal(settled.length, 0)
})

test('readX402Requests names what is wrong with its file', () => {
  const { dir, cleanup } = tempDataDir()
  const file = join(dir, 'x402-requests.json')
  const read = (value: object) => {
    writeFileSync(file, JSON.stringify(value))
    return readX402Requests(file)
  }
  try {
    assert.deepEqual(read(FILE).prices, { 'deepseek-v4-flash': 10_000, 'glm-5': 50_000 })
    assert.throws(() => read({ ...FILE, network: 'eip155:8453' }), /x402-requests\.json.*network/s)
    assert.throws(() => read({ ...FILE, payto: 'operator' }), /payto/)
    assert.throws(() => read({ ...FILE, prices: { 'deepseek-v4-flash': '1 cent' } }), /1 cent/)
    for (const name of ['', ' ', ' glm-5', 'glm-5@seller']) assert.throws(() => read({ ...FILE, prices: { [name]: '0.01' } }), /prices/)
  } finally {
    cleanup()
  }
})
