import assert from 'node:assert/strict'
import { once } from 'node:events'
import * as http from 'node:http'
import * as net from 'node:net'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { STREAM_ERROR_CODE_TRAILER, STREAM_ERROR_TRAILER_HEADER } from '../http/stream-interruption.js'
import { ROUTE_SELECTION_HEADER, encodeServedSelection, type ServedSelection } from '../proxy/route-selection.js'
import { GATEWAY_CONTROL_HEADER, decodePolicyHeader } from '../routing-policy/policy.js'
import { GatewayAccounting } from './accounting.js'
import { tempDataDir, waitFor } from './console-api/test-support.js'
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

/** A gateway that sells `FILE`, in front of a buyer and a facilitator whose answers a test can replace. */
async function sell(t: TestContext, daily: number | null = null) {
  const { dir, store, cleanup } = tempDataDir()
  const { key, secret } = store.createKey({ label: 'Sold requests', buyerIdentity: 'team-a', limits: { daily, monthly: null, total: null }, expiresAt: null })
  const paid = new Set<string>()
  const capabilities = ['free-only-routing']
  const answers: Record<'preview' | 'buyer' | 'supported' | 'verify' | 'settle', Answer> = {
    // The sellers that the buyer could ask.
    preview: (res) => json(res, 200, { protocol: 'openai-chat-completions', candidates: [{ eligible: false }, { eligible: true }] }),
    buyer: (res) => json(res, 200, { choices: [{ message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' }] }),
    supported: (res) => json(res, 200, { kinds: [{ x402Version: 2, scheme: 'exact', network: 'canton:mainnet', extra: { ...FEE, carriages: ['inline'] } }] }),
    // Everyone pays once, unless a test says who pays.
    verify: (res, _req, body) => json(res, 200, { isValid: true, payer: `payer-of-${JSON.parse(body).paymentPayload.payload.hash}` }),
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
  const spendFeed: { state: SpendFeedState; refresh: () => Promise<void> } = { state: 'reporting', refresh: async () => {} }
  const listen = async (answer: Answer): Promise<http.Server> => {
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      answer(res, req, Buffer.concat(chunks).toString('utf8'))
    })
    await once(server.listen(0, '127.0.0.1'), 'listening')
    return server
  }
  const portOf = (server: http.Server): number => (server.address() as net.AddressInfo).port
  const buyer = await listen((res, req, body) => {
    if (req.method === 'POST') {
      served.push({ path: req.url!, headers: req.headers, body })
      answers.buyer(res, req, body)
    } else if (req.headers[GATEWAY_CONTROL_HEADER] !== 'secret') json(res, 401, {})
    else if (req.url!.startsWith('/_antseed/route-preview')) answers.preview(res, req, body)
    else json(res, 200, { capabilities })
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
      refreshSpendFeed: () => spendFeed.refresh(),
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
  const connect = () => net.connect(port, '127.0.0.1')
  const triesLeft = (payment: string) => store.database.prepare('SELECT tries_left FROM request_payments WHERE transaction_id = ?').pluck().get(`update-of-${payment}`)
  return { store, key, secret, paid, capabilities, answers, buyerServer: buyer, alerted, logged, served, settled, spendFeed, restart, connect, open, ask, holdBack, triesLeft }
}

test('a request without an API key is answered once its payment on Canton settles', async (t) => {
  const { store, secret, answers, logged, served, settled, ask } = await sell(t)
  const { verify } = answers
  const asked = await ask(null)
  assert.equal(asked.status, 402)
  assert.equal(asked.headers['x-should-retry'], undefined)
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
    assert.ok(logged.some((message) => message.endsWith(`reason=${error}`)))
  }
  answers.verify = verify
  assert.equal(settled.length, 0)
  assert.equal(served.length, 0)

  const paid = await ask('tx-1')
  assert.equal(paid.status, 200)
  assert.deepEqual(paid.receipt, receiptOf('tx-1'))
  // For the operator, when a client has to ask for its money. A receipt need not say who paid.
  assert.ok(logged.includes(`gateway sold a request: tag=${paid.headers['x-antseed-gateway-tag']} model=deepseek-v4-flash payer=payer-of-tx-1 tx=update-of-tx-1`))
  assert.deepEqual(store.listRequests({}).map(({ tag, model, status }) => [tag, model, status]), [[paid.headers['x-antseed-gateway-tag'], 'deepseek-v4-flash', 200]])
  assert.deepEqual(settled[0]!.paymentRequirements, asked.required!.accepts[0])
  assert.equal((await ask('tx-1')).status, 402)
  assert.equal(served.length, 1)

  // A request with a key does not pay, and one with a wrong key is still refused.
  assert.equal((await ask('tx-2', {}, { authorization: `Bearer ${secret}` })).status, 200)
  assert.equal(served[1]!.headers['payment-signature'], undefined)
  assert.equal((await ask('tx-2', {}, { authorization: 'Bearer wrong' })).status, 401)
  assert.equal(settled.length, 1)
})

test('a seller gets only what was checked, and the client nothing about the seller', async (t) => {
  const { answers, served, ask } = await sell(t)
  const { buyer } = answers
  answers.buyer = (res, ...rest) => {
    res.setHeader('x-antseed-estimated-cost-usd', '0.000100')
    buyer(res, ...rest)
  }
  const twice = '{"model":"deepseek-v4-flash","messages":[{"role":"user","content":"Hello"}],"max_tokens":100000,"max_tokens":5}'
  const { status, headers } = await ask('tx-1', twice, { 'content-type': 'text/json', 'content-encoding': 'gzip', accept: 'text/event-stream', originator: 'codex' })
  assert.equal(status, 200)
  assert.deepEqual(Object.keys(headers).filter((name) => name.startsWith('x-antseed-')), ['x-antseed-gateway-tag'])
  assert.equal(served[0]!.path, '/v1/chat/completions')
  assert.equal(served[0]!.body, twice.replace('"max_tokens":100000,', ''))
  assert.equal(served[0]!.headers['content-type'], 'application/json')
  assert.equal(served[0]!.headers['x-antseed-system-proxy-source'], 'public-tunnel')
  for (const name of ['content-encoding', 'accept', 'originator', 'payment-signature']) assert.equal(served[0]!.headers[name], undefined)
})

test('a client learns what to change in a request that failed, and only the operator the rest', async (t) => {
  const { store, answers, ask } = await sell(t)
  let payments = 0
  /** Lets a request fail: what its client is told, and what the request log says. */
  const fail = async (answer: Answer) => {
    answers.buyer = answer
    payments += 1
    const { status, headers, error } = await ask(`tx-${payments}`)
    const { errorCode, errorMessage } = store.getRequest(String(headers['x-antseed-gateway-tag']))!
    return { status, error, logged: { code: errorCode, message: errorMessage ?? '' } }
  }
  const requestFailed = { code: 'request_failed', message: 'The request failed. Send it again, with the same PAYMENT-SIGNATURE, which buys up to 5 tries.', type: 'api_error' }
  for (const [status, fault, sent, told] of [
    [400, 'peer', { code: 'context_length_exceeded', message: 'Send at most 8192 tokens' }, { code: 'context_length_exceeded', message: 'Send at most 8192 tokens' }],
    // The buyer words what it does not know anew, for whoever picks its sellers.
    [422, 'peer', { code: 'bad_sampling', message: 'Try another peer', peer_message: 'Send no top_p' }, { code: 'bad_sampling', message: 'Send no top_p' }],
    [422, 'peer', { code: 'bad_sampling', message: 'Try another peer', peer_message: 'x'.repeat(1000) }, { code: 'bad_sampling', message: 'x'.repeat(500) }],
    [422, 'peer', { code: 'bad_sampling', message: 'Send no top_p', peer_message: { text: 'x' } }, { code: 'bad_sampling', message: 'Send no top_p' }],
    [413, 'peer', { code: 'request_too_large', message: '' }, null],
    [422, 'buyer', { code: 'antseed_buyer_fault', message: 'Seller aaaa needs more than maxPerRequestUsdc=300000' }, null],
    [400, null, { code: 'unknown_buyer_identity', message: 'No identity team-a' }, null],
    [429, 'peer', { code: 'free_tier_exhausted', message: 'Stake in the pool of this seller' }, null],
  ] as const) {
    const failed = await fail((res) => {
      if (fault) res.setHeader('x-antseed-fault-attribution', fault)
      json(res, status, { error: sent })
    })
    assert.deepEqual(failed, { status, error: told ? { ...told, type: 'invalid_request_error' } : requestFailed, logged: { code: sent.code, message: sent.message } })
  }
  // The buyer goes away before it answers, or in the middle of its answer.
  for (const [answer, code] of [
    [(res) => res.destroy(), 'buyer_unavailable'],
    [(res) => res.writeHead(200, { 'content-type': 'application/json' }).write('{', () => res.destroy()), 'upstream_stream_interrupted'],
  ] as Array<[Answer, string]>) {
    const { status, error, logged } = await fail(answer)
    assert.deepEqual([status, error, logged.code], [502, requestFailed, code])
  }
})

test('a payment whose request failed buys another try at the same price, also after a restart', async (t) => {
  const { store, key, answers, alerted, settled, restart, ask, holdBack } = await sell(t)
  const { buyer, supported } = answers
  // A seller wants more than the gateway pays: that is not for the client to pay.
  answers.buyer = (res) => json(res, 402, { error: 'payment_required', peerId: 'a'.repeat(40) })
  const failed = await ask('tx-1')
  assert.equal(failed.status, 503)
  assert.equal(failed.error.code, 'sold_out')
  // An SDK that tried again by itself would sign another payment.
  assert.equal(failed.headers['x-should-retry'], 'false')
  assert.equal((await ask('tx-1', { model: 'glm-5' })).status, 402)
  assert.equal(settled.length, 2)
  // Nor when the gateway is out of credits, and the operator is told.
  assert.deepEqual(alerted, [])
  answers.buyer = (res) => json(res, 402, { error: { code: 'antseed_buyer_fault', param: 'insufficient_deposits', message: 'You are out of Antseed credits' } })
  assert.equal((await ask('tx-1')).error.code, 'sold_out')
  assert.deepEqual(alerted, [key.id])

  // The payment outlives the request log, and a restart, and it needs no facilitator any more.
  assert.equal(await store.pruneRequests(Date.now() + 1), 2)
  await restart()
  answers.buyer = buyer
  answers.supported = (res) => res.destroy()
  const forwarded = holdBack('buyer')
  const again = ask('tx-1')
  const answer = await forwarded
  assert.equal((await ask('tx-1')).status, 503)
  answer()
  const { status, receipt } = await again
  assert.equal(status, 200)
  assert.deepEqual(receipt, receiptOf('tx-1'))
  answers.supported = supported
  await restart()
  assert.equal((await ask('tx-1')).status, 402)
  assert.equal(settled.length, 2)
})

test('a payment buys five tries at most, also across restarts', async (t) => {
  const { answers, served, settled, restart, open, ask, holdBack, triesLeft } = await sell(t)
  const { preview } = answers
  const left: unknown[] = []
  answers.buyer = (res) => {
    left.push(triesLeft('tx-1'))
    json(res, 502, {})
  }
  for (let tries = 0; tries < 4; tries += 1) {
    assert.equal((await ask('tx-1')).error.code, 'request_failed')
    // One that is refused before the buyer gets it does not count.
    answers.preview = (res) => json(res, 200, { protocol: 'openai-chat-completions', candidates: [] })
    assert.equal((await ask('tx-1')).error.code, 'sold_out')
    answers.preview = preview
    await restart()
  }
  // The others count before the buyer gets them: a seller may be paid for one that the gateway does not live to see answered.
  assert.deepEqual(left, [4, 3, 2, 1])
  const reached = holdBack('buyer')
  open('tx-1').on('error', () => {})
  await reached
  await restart()
  assert.equal((await ask('tx-1')).required!.error, 'duplicate_settlement')
  assert.equal(served.length, 5)
  assert.equal(settled.length, 1)
})

test('an answer that breaks off, or is an error, never looks whole, and does not use its payment', async (t) => {
  const { store, answers, logged, settled, open, ask, triesLeft } = await sell(t)
  const { buyer } = answers
  let payments = 0
  /** `left`: the tries that the payment had left when its client got the last part. */
  const stream = async (start: string, finish: (res: http.ServerResponse) => unknown, headers: http.OutgoingHttpHeaders = { trailer: STREAM_ERROR_TRAILER_HEADER }) => {
    answers.buyer = (res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', ...headers }).write(start)
      setTimeout(() => finish(res), 20)
    }
    const [res] = await once(open(`tx-${payments}`, { stream: true }), 'response') as [http.IncomingMessage]
    assert.equal(res.statusCode, 200)
    let text = ''
    let left: unknown
    res.setEncoding('utf8').on('data', (chunk) => {
      text += chunk
      left = triesLeft(`tx-${payments}`)
    })
    await new Promise((resolve) => res.on('error', () => {}).on('close', resolve))
    return { complete: res.complete, text, left }
  }
  const hel = event({ content: 'Hel' })
  const lo = event({ content: 'lo' }) + event({}, 'stop')
  const sendAgain = async () => {
    assert.deepEqual(await stream(hel, (res) => res.end(lo)), { complete: true, text: hel + lo, left: 0 })
    assert.equal((await ask(`tx-${payments}`)).status, 402)
  }
  for (const [start, fail, headers] of [
    [hel, (res) => res.destroy()],
    [hel + lo, (res) => {
      res.addTrailers({ [STREAM_ERROR_CODE_TRAILER]: 'seller_failed' })
      res.end()
    }],
    // The buyer ends a stream that it did not translate as if it were whole.
    [hel, (res) => res.end()],
    [hel.slice(0, 20), (res) => res.end()],
    [hel, (res) => res.end(lo.trimEnd())],
    [hel, (res) => res.end(), { 'content-length': hel.length }],
    [hel, (res) => res.end('event: error\ndata: {"error":{"message":"The provider failed"}}\n\ndata: [DONE]\n\n')],
    [hel, (res) => res.end(event({}, 'error') + 'data: [DONE]\n\n')],
    // Errors in other formats, with and without a part of the answer.
    [hel + lo, (res) => res.end('data: {"error":"overloaded"}\n\n')],
    [hel, (res) => res.end('data: {"object":"error","message":"overloaded"}\n\ndata: [DONE]\n\n')],
    [hel, (res) => res.end('data: {"type":"error","message":"overloaded"}\n\ndata: [DONE]\n\n')],
    ['data: {"detail":"overloaded"}\n\n', (res) => res.end('data: [DONE]\n\n')],
    [': waiting\n\n', (res) => res.end()],
    // More than the gateway holds back.
    [hel, (res) => res.end(lo + ': waiting\n\n'.repeat(500_000))],
  ] as Array<[string, (res: http.ServerResponse) => unknown, http.OutgoingHttpHeaders?]>) {
    payments += 1
    const { complete, text } = await stream(start, fail, headers)
    assert.equal(complete, false)
    // Unless the buyer drops it, which is the first one, its client is told.
    assert.equal(/\n\ndata: {"error":{.*"code":"request_failed"}}\n\n$/.test(text), payments > 1)
    await sendAgain()
  }
  // A provider can fail with status 200, also when a part of its answer is there.
  const error = { message: 'The provider failed' }
  const choice = { message: { role: 'assistant', content: 'Hel' }, finish_reason: 'stop' }
  for (const failure of [{ error }, { choices: [] }, { error, choices: [choice] }, { choices: [{ ...choice, error }] }, { choices: [{ ...choice, finish_reason: 'error' }] }]) {
    answers.buyer = (res) => json(res, 200, failure)
    payments += 1
    const { status, error } = await ask(`tx-${payments}`)
    assert.deepEqual([status, error.code], [502, 'request_failed'])
    await sendAgain()
  }
  // Nor does a client get a whole answer when the gateway cannot record that its payment is used.
  for (const streamed of [true, false]) {
    payments += 1
    store.database.exec("CREATE TRIGGER full BEFORE UPDATE ON request_payments WHEN NEW.tries_left = 0 BEGIN SELECT RAISE(ABORT, 'disk full'); END")
    if (streamed) {
      const { complete, text } = await stream(hel, (res) => res.end(lo))
      assert.equal(complete, false)
      assert.ok(!text.includes('stop') && text.includes('request_failed'))
    } else {
      answers.buyer = buyer
      assert.equal((await ask(`tx-${payments}`)).error.code, 'request_failed')
    }
    assert.match(logged.at(-1)!, /could not record the payment: disk full/)
    store.database.exec('DROP TRIGGER full')
    await sendAgain()
  }
  // An answer that is whole can be empty, end without a reason, or have no blank lines between its events.
  for (const whole of [event({}, 'stop'), hel + 'data: [DONE]\n\n', `${(hel + lo).replaceAll('\n\n', '\n')}\n`]) {
    payments += 1
    assert.deepEqual(await stream(whole, (res) => res.end()), { complete: true, text: whole, left: 0 })
    assert.equal((await ask(`tx-${payments}`)).status, 402)
  }
  assert.equal(settled.length, payments)
  assert.equal(store.listRequests({ status: 'ok' }).length, payments)
})

test('a seller waits for a client that reads a long stream slowly', async (t) => {
  const { answers, open } = await sell(t)
  // More than the connections on its way can hold.
  const events = [...Array(64).fill(event({ content: 'x'.repeat(1024 * 1024) })), event({}, 'stop')]
  let sent = 0
  answers.buyer = async (res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const next of events) {
      sent += 1
      if (!res.write(next)) await once(res, 'drain')
    }
    res.end()
  }
  const [res] = await once(open('tx-1', { stream: true }), 'response') as [http.IncomingMessage]
  let before: number
  do {
    before = sent
    await new Promise((resolve) => setTimeout(resolve, 300))
  } while (sent > before)
  assert.ok(sent < events.length / 2, `${sent} of ${events.length} were sent`)
  let bytes = 0
  for await (const chunk of res) bytes += (chunk as Buffer).length
  assert.equal(bytes, events.join('').length)
})

test('a client that leaves before its request is sent keeps its payment, one that leaves later has used it', async (t) => {
  const { answers, buyerServer, logged, served, settled, spendFeed, restart, open, ask, holdBack, triesLeft } = await sell(t, 100_000_000)
  const { buyer, settle } = answers
  const leave = async (req: http.ClientRequest) => {
    req.on('error', () => {})
    req.destroy()
    // Another round trip: by then the gateway has seen the first client leave.
    await ask(null)
  }
  // It pays only when it is still there after the check.
  for (const [step, payment] of [['verify', 'tx-0'], ['settle', 'tx-1']] as const) {
    const reached = holdBack(step)
    const leaving = open(payment)
    const answer = await reached
    await leave(leaving)
    answer()
    await ask(null)
  }

  // Once it is paid, it waits for a buyer that is restarting: before it is sent, or when the buyer refused it.
  answers.settle = (...args) => {
    answers.settle = settle
    spendFeed.state = 'unreachable'
    settle(...args)
  }
  const unsent = open('tx-2')
  await waitFor(() => logged.some((message) => message.includes('update-of-tx-2')))
  await leave(unsent)
  spendFeed.state = 'reporting'
  const { port } = buyerServer.address() as net.AddressInfo
  const settling = holdBack('settle')
  const refused = open('tx-7')
  const settleNow = await settling
  await new Promise((resolve) => buyerServer.close(resolve))
  settleNow()
  await waitFor(() => logged.some((message) => message.includes('until the buyer is back')))
  await leave(refused)
  await once(buyerServer.listen(port, '127.0.0.1'), 'listening')
  assert.equal(served.length, 0)
  for (const payment of ['tx-1', 'tx-2', 'tx-7']) {
    assert.equal(triesLeft(payment), 5)
    assert.equal((await ask(payment)).status, 200)
  }

  const stream = async (payment: string, last = '') => {
    const streaming = new Promise<http.IncomingMessage>((resolve) => {
      answers.buyer = (res, req) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' }).write(event({ content: 'Hel' }) + last)
        resolve(req)
      }
    })
    const late = open(payment, { stream: true })
    const [upstream, [res]] = await Promise.all([streaming, once(late, 'response')])
    await once(res, 'data')
    late.on('error', () => {})
    answers.buyer = buyer
    return { late, upstream }
  }
  // An SDK closes the connection when it reads an error.
  const failure = 'event: error\ndata: {"error":{"message":"The provider failed"}}\n\n'
  for (const [payment, last, next] of [['tx-3', '', 402], ['tx-4', failure, 200]] as const) {
    const { late, upstream } = await stream(payment, last)
    await Promise.all([once(upstream.socket, 'close'), leave(late)])
    assert.equal((await ask(payment, { stream: true })).status, next)
  }
  // The gateway reads an error of the buyer to its end before it answers.
  const failing = new Promise<http.IncomingMessage>((resolve) => {
    answers.buyer = (res, req) => {
      res.writeHead(503, { 'content-type': 'application/json' }).write('{')
      resolve(req)
    }
  })
  const unanswered = open('tx-6')
  const upstream = await failing
  await ask(null)
  answers.buyer = buyer
  await Promise.all([once(upstream.socket, 'close'), leave(unanswered)])
  assert.equal((await ask('tx-6')).status, 200)

  // When the gateway stops first, the payment still buys the request, unless the gateway had the whole answer.
  await stream('tx-5')
  await restart()
  assert.equal((await ask('tx-5', { stream: true })).status, 200)
  answers.buyer = (res) => json(res, 200, { choices: [{ message: { content: 'x'.repeat(4_000_000) } }] })
  const slow = open('tx-8')
  await once(slow.on('error', () => {}), 'response')
  await restart()
  assert.equal((await ask('tx-8')).status, 402)
  assert.deepEqual(settled.map(({ paymentPayload }) => paymentPayload.payload.hash), ['tx-1', 'tx-2', 'tx-7', 'tx-3', 'tx-4', 'tx-6', 'tx-5', 'tx-8'])
})

test('a request behind another one on its connection is not paid before it can be answered', async (t) => {
  const { settled, connect, ask, holdBack } = await sell(t)
  const body = JSON.stringify({ model: 'glm-5', messages: [{ role: 'user', content: 'Hello' }], max_tokens: 5 })
  const request = (payment: string) => ['POST /v1/chat/completions HTTP/1.1', 'host: localhost', 'content-type: application/json', `content-length: ${body.length}`,
    `payment-signature: ${encodeHeaderJson({ x402Version: 2, payload: { hash: payment } })}`, '', body].join('\r\n')
  // The gateway closes a connection after the answer of a seller.
  const closing = connect().resume()
  const reached = holdBack('buyer')
  closing.write(request('tx-1') + request('tx-2'))
  const answer = await reached
  await new Promise((resolve) => setTimeout(resolve, 50))
  answer()
  await once(closing, 'close')
  assert.equal(settled.length, 1)
  assert.equal((await ask('tx-2', { model: 'glm-5' })).status, 200)
  // It goes on after a refusal.
  const waiting = connect().resume()
  waiting.write(request('tx-1') + request('tx-3'))
  await once(waiting, 'close')
  assert.equal(settled.length, 3)
})

test('a payment with an unknown outcome is answered 503, never 402', async (t) => {
  const { paid, answers, served, settled, logged, restart, ask } = await sell(t)
  const { verify, settle } = answers
  const unknown = async (payment: string) => {
    const { status, error } = await ask(payment)
    assert.equal(status, 503)
    assert.equal(error.code, 'payment_unavailable')
  }
  // One payer could take the room of all others if the facilitator did not say who pays.
  for (const [status, answer] of [[429, { error: 'rate limited' }], [200, { isValid: true }]] as const) {
    answers.verify = (res) => json(res, status, answer)
    await unknown('tx-0')
  }
  assert.match(logged.at(-1)!, /names no payer$/)
  assert.equal(settled.length, 0)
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
  const { paid, answers, served, ask, holdBack } = await sell(t)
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
  // Nor one that another request uses while it is checked.
  const checked = holdBack('verify')
  const late = ask('tx-3')
  const pass = await checked
  assert.equal((await ask('tx-3')).status, 200)
  pass()
  assert.equal((await late).required!.error, 'duplicate_settlement')
  assert.equal(served.length, 2)
})

test('the number of payments with the facilitator is limited', async (t) => {
  const { secret, answers, ask } = await sell(t)
  const { settle } = answers
  answers.settle = (res) => res.destroy()
  assert.equal((await ask('tx-checked')).status, 503)
  answers.settle = settle
  for (const { step, refusal, expectedReason } of [
    { step: 'verify', refusal: { isValid: false, invalidReason: 'invalid_exact_canton_signature' }, expectedReason: 'invalid_exact_canton_signature' },
    { step: 'settle', refusal: { success: false, errorReason: 'invalid_exact_canton_insufficient_funds' }, expectedReason: 'invalid_exact_canton_insufficient_funds' },
  ] as const) {
    const working = answers[step]
    const waiting: http.ServerResponse[] = []
    const stalled = new Promise<void>((resolve) => { answers[step] = (res) => { if (waiting.push(res) === 32) resolve() } })
    const refused = Array.from({ length: 32 }, (_, index) => ask(`tx-${index}`))
    await stalled
    assert.equal((await ask('tx-32')).status, 503)
    assert.equal((await ask(null)).status, 402)
    assert.equal((await ask(null, {}, { authorization: `Bearer ${secret}` })).status, 200)
    // Payments that are being checked don't keep out one that has passed the check.
    if (step === 'verify') assert.equal((await ask('tx-checked')).status, 200)
    answers[step] = (res) => json(res, 200, refusal)
    for (const res of waiting) json(res, 200, refusal)
    // The one that found no place was not sent, so its refusal is final too.
    for (const { required } of [...await Promise.all(refused), await ask('tx-32')]) assert.equal(required!.error, expectedReason)
    answers[step] = working
  }
})

test('requests share one lookup of the facilitator, repeated after ten minutes, or a second after it failed', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { answers, ask } = await sell(t)
  let lookups = 0
  const askAtOnce = async (status: number, extra: object) => {
    answers.supported = (res) => {
      lookups += 1
      setTimeout(() => json(res, status, { kinds: [{ scheme: 'exact', network: 'canton:mainnet', extra }] }), 50)
    }
    const asked = await Promise.all(Array.from({ length: 8 }, () => ask(null)))
    // Once more, now that the lookup is done.
    return new Set([...asked, await ask(null)].map(({ status, required }) => required?.accepts[0]!.extra['feePayer'] ?? status))
  }
  assert.deepEqual(await askAtOnce(502, FEE), new Set([503]))
  t.mock.timers.tick(1_000)
  assert.deepEqual(await askAtOnce(200, { feePayer: FEE.feePayer }), new Set([503]))
  t.mock.timers.tick(1_000)
  assert.deepEqual(await askAtOnce(200, FEE), new Set([FEE.feePayer]))
  t.mock.timers.tick(599_000)
  assert.equal((await ask(null)).status, 402)
  assert.equal(lookups, 3)
  // Its last answer holds while it cannot be asked.
  t.mock.timers.tick(1_000)
  assert.deepEqual(await askAtOnce(502, FEE), new Set([FEE.feePayer]))
  t.mock.timers.tick(1_000)
  assert.deepEqual(await askAtOnce(200, { ...FEE, feePayer: 'facilitator-2::1220cc' }), new Set(['facilitator-2::1220cc']))
  assert.equal(lookups, 5)
})

test('a request that can cost more than its price, or that no seller would answer, is refused before it is paid', async (t) => {
  const { settled, ask } = await sell(t)
  for (const [body, headers] of [
    [{ model: 'kimi-k2.6' }],
    [{ service: 'kimi-k2.6' }],
    [{ n: 3 }],
    [{ max_tokens: 501 }],
    [{ max_tokens: undefined }],
    [{ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/large.png' } }] }] }],
    // 2,000 bytes that are not UTF-8 would reach a seller as 6,000.
    [Buffer.from(JSON.stringify({ model: 'deepseek-v4-flash', messages: [{ role: 'user', content: '\xff'.repeat(2000) }], max_tokens: 5 }), 'latin1')],
    [{ messages: [] }],
    [{ messages: [{ role: 'tool', content: 'Hello' }] }],
    [{ temperature: -1 }],
    [{ top_p: 2 }],
    [{}, { 'x-antseed-pin-peer': 'a'.repeat(40) }],
  ] as Array<[object, http.OutgoingHttpHeaders?]>) {
    const { status, error } = await ask('tx-1', body, headers)
    assert.equal(status, 400)
    assert.equal(error.code, 'request_not_sold')
  }
  assert.equal((await ask('tx-1', { messages: [{ role: 'user', content: 'x'.repeat(4000) }] })).status, 413)
  assert.equal(settled.length, 0)
})

test('nobody else gets the room of a request that is being paid for, so whoever pays is served', async (t) => {
  const { store, key, secret, answers, logged, settled, spendFeed, open, ask, holdBack } = await sell(t)
  const othersRefused = async () => {
    const { status, error, receipt } = await ask('tx-0')
    assert.deepEqual([status, error.code, receipt], [503, 'sold_out', null])
    assert.equal((await ask(null, {}, { authorization: `Bearer ${secret}` })).error.code, 'spend_limit_reached')
  }
  // Room for one request.
  store.updateWorkspace(key.workspaceId, { limits: { daily: 300_000 } })
  const settling = holdBack('settle')
  const first = ask('tx-1')
  const settle = await settling
  await othersRefused()
  // Nor while it is paid, and waits for a buyer that is restarting.
  let refresh = () => {}
  const refreshed = new Promise<void>((resolve) => { refresh = resolve })
  spendFeed.refresh = () => refreshed
  spendFeed.state = 'unreachable'
  settle()
  await waitFor(() => logged.some((message) => message.includes('update-of-tx-1')))
  spendFeed.state = 'reporting'
  await othersRefused()
  refresh()
  assert.equal((await first).status, 200)
  // Its seller may still ask for its money.
  await othersRefused()
  assert.equal(settled.length, 1)

  // Room for one more. A request that never reaches the buyer leaves none of it held.
  store.updateWorkspace(key.workspaceId, { limits: { daily: 600_000 } })
  const { settle: settleNow } = answers
  answers.settle = (res) => json(res, 200, { success: false, errorReason: 'invalid_exact_canton_insufficient_funds' })
  assert.equal((await ask('tx-2')).status, 402)
  answers.settle = (res) => json(res, 503, { error: 'busy' })
  assert.equal((await ask('tx-3')).error.code, 'payment_unavailable')
  answers.settle = settleNow
  const reached = holdBack('settle')
  const leaving = open('tx-4')
  const answer = await reached
  leaving.on('error', () => {}).destroy()
  await ask(null)
  answer()
  await waitFor(() => logged.some((message) => message.includes('update-of-tx-4')))
  assert.equal((await ask('tx-4')).status, 200)
  await othersRefused()
})

test('nobody pays for a request that may cost more than a limit has left', async (t) => {
  const { store, key, secret, logged, settled, ask, holdBack } = await sell(t)
  // A request may cost $0.30, and $0.10 is spent.
  store.recordLedgerEntry({ kind: 'spend', keyId: key.id, buyerIdentity: 'team-a', amountUsdc: 100_000, externalRef: 'spend:1', createdAt: Date.now() })
  for (const [index, limit] of [
    (daily: number | null) => store.updateKey(key.id, { limits: { daily, monthly: null, total: null } }),
    (daily: number | null) => store.updateWorkspace(key.workspaceId, { limits: { daily } }),
  ].entries()) {
    limit(399_999 + index * 300_000)
    assert.equal((await ask(`tx-${index}`)).error.code, 'sold_out')
    assert.match(logged.at(-1)!, /a spend limit has too little left$/)
    assert.equal(settled.length, index)
    limit(400_000 + index * 300_000)
    assert.equal((await ask(`tx-${index}`)).status, 200)
    limit(null)
  }
  // A request with a key can still go over a limit, but does not keep out one that is being paid for.
  store.updateWorkspace(key.workspaceId, { limits: { daily: 1_100_000 } })
  const settling = holdBack('settle')
  const paying = ask('tx-2')
  const settle = await settling
  assert.equal((await ask(null, {}, { authorization: `Bearer ${secret}` })).status, 200)
  settle()
  assert.equal((await paying).status, 200)
})

test('room that is being paid for is not sold again, and one payer can only take a part of it', async (t) => {
  // Room for six.
  const { answers, ask } = await sell(t, 1_800_000)
  const { settle } = answers
  // Copies of a used payment pass this check too.
  answers.verify = (res, _req, body) => json(res, 200, { isValid: true, payer: JSON.parse(body).paymentPayload.payload.hash[0] })
  // These were sent before, with an unknown outcome, and are not checked again.
  answers.settle = (res) => json(res, 429, {})
  for (const payment of ['a-1', 'a-5']) assert.equal((await ask(payment)).status, 503)
  const settling: Array<() => unknown> = []
  answers.settle = (...args) => settling.push(() => settle(...args))
  const paying: Array<ReturnType<typeof ask>> = []
  for (const [payment, sold] of [['a-1', true], ['a-2', true], ['a-3', true], ['a-4', true], ['a-5', false], ['b-1', true], ['c-1', true], ['d-1', false]] as const) {
    const asked = ask(payment)
    if (sold) {
      paying.push(asked)
      await waitFor(() => settling.length === paying.length)
    } else {
      assert.equal((await asked).error.code, 'sold_out')
    }
  }
  for (const answer of settling) answer()
  // Everyone who paid is served.
  assert.deepEqual((await Promise.all(paying)).map(({ status }) => status), paying.map(() => 200))
  assert.equal(settling.length, paying.length)
})

test('of five requests at once a payer gets four, and more once they are answered or cancelled', async (t) => {
  // Room for ten.
  const { answers, spendFeed, open, ask, holdBack } = await sell(t, 3_000_000)
  answers.verify = (res) => json(res, 200, { isValid: true, payer: 'a' })
  let waiting = 0
  let refresh = () => {}
  const refreshed = new Promise<void>((resolve) => { refresh = resolve })
  spendFeed.refresh = () => {
    waiting += 1
    return refreshed
  }
  spendFeed.state = 'unreachable'
  const asked = [1, 2, 3, 4, 5].map((payment) => ask(`tx-${payment}`))
  await waitFor(() => waiting === asked.length)
  spendFeed.state = 'reporting'
  refresh()
  assert.deepEqual((await Promise.all(asked)).map(({ status }) => status).sort(), [200, 200, 200, 200, 503])
  for (const payment of ['tx-6', 'tx-7', 'tx-8', 'tx-9']) {
    const reached = holdBack('buyer')
    const cancelled = open(payment)
    await reached
    cancelled.on('error', () => {}).destroy()
    await ask(null)
  }
  assert.equal((await ask('tx-10')).status, 200)
})

test('a payer gets no more than four requests at once from free sellers either', async (t) => {
  const { answers, logged, settled, ask } = await sell(t, 0)
  const { settle, verify } = answers
  answers.verify = (res) => json(res, 200, { isValid: true, payer: 'a' })
  const settling: Array<() => unknown> = []
  answers.settle = (...args) => settling.push(() => settle(...args))
  const paying = [1, 2, 3, 4].map((payment) => ask(`tx-${payment}`))
  await waitFor(() => settling.length === paying.length)
  answers.settle = settle
  assert.equal((await ask('tx-5')).error?.code, 'sold_out')
  assert.match(logged.at(-1)!, /^gateway cannot sell a request: a has 4 other requests/)
  assert.equal(settled.length, 4)
  for (const answer of settling) answer()
  assert.deepEqual((await Promise.all(paying)).map(({ status }) => status), [200, 200, 200, 200])
  assert.equal((await ask('tx-5')).status, 200)
  // Others are served meanwhile, and a failed request counts for a while.
  answers.buyer = (res) => json(res, 502, {})
  for (const code of [...Array(4).fill('request_failed'), 'sold_out']) assert.equal((await ask('tx-6')).error.code, code)
  answers.verify = verify
  assert.equal((await ask('tx-7')).error.code, 'request_failed')
})

test('a failed request holds its room for a while too, and a payer can only have four of them', async (t) => {
  // Room for six.
  const { answers, served, ask } = await sell(t, 1_800_000)
  const { buyer } = answers
  // A seller that was asked before this one, and gave an empty answer, may still ask for its money.
  answers.buyer = (res) => json(res, 502, { error: { code: 'model_not_found' } })
  for (let tries = 0; tries < 4; tries += 1) assert.equal((await ask('tx-1')).status, 502)
  assert.equal((await ask('tx-1')).error.code, 'sold_out')
  assert.equal(served.length, 4)
  answers.buyer = buyer
  for (const payment of ['tx-2', 'tx-3']) assert.equal((await ask(payment)).status, 200)
  assert.equal((await ask('tx-4')).error.code, 'sold_out')
})

test('the buyer looks for a seller only for a payment that can buy an answer', async (t) => {
  const { answers, ask } = await sell(t)
  const { preview } = answers
  let previews = 0
  answers.preview = (...args) => {
    previews += 1
    return preview(...args)
  }
  assert.equal((await ask('tx-1')).status, 200)
  assert.equal((await ask('tx-1')).required!.error, 'duplicate_settlement')
  assert.equal(previews, 1)
  answers.buyer = (res) => json(res, 502, {})
  for (const code of [...Array(4).fill('request_failed'), 'sold_out']) assert.equal((await ask('tx-2')).error.code, code)
  assert.equal(previews, 5)
})

test('nobody pays while requests cannot be served, and only the operator learns why', async (t) => {
  const { store, key, answers, logged, settled, spendFeed, ask } = await sell(t)
  const { preview } = answers
  const refused = async (reason: RegExp) => {
    const { status, error, receipt } = await ask('tx-1')
    assert.deepEqual([status, error.code, receipt], [503, 'sold_out', null])
    assert.match(logged.at(-1)!, reason)
  }
  spendFeed.state = 'unauthorized'
  await refused(/control secret/)
  spendFeed.state = 'reporting'
  // The only seller that the key allows is away.
  const allowedPeerIds = ['a'.repeat(40)]
  store.updateKey(key.id, { routingPolicy: { allowedPeerIds } })
  let asked: unknown
  answers.preview = (res, req) => {
    asked = [req.url, decodePolicyHeader(String(req.headers['x-antseed-routing-policy']))]
    json(res, 200, { protocol: 'openai-chat-completions', candidates: [{ eligible: false }] })
  }
  await refused(/no seller/)
  assert.deepEqual(asked, ['/_antseed/route-preview?model=deepseek-v4-flash&protocol=openai-chat-completions', { allowedPeerIds }])
  // An older buyer has no preview, or one that ignores the protocol.
  for (const [status, preview, reason] of [
    [404, {}, /route preview.*404/],
    [200, { candidates: [{ eligible: true }] }, /too old.*update it$/],
  ] as const) {
    answers.preview = (res) => json(res, status, preview)
    assert.equal((await ask('tx-1')).error.code, 'payment_unavailable')
    assert.match(logged.at(-1)!, reason)
  }
  answers.preview = preview
  store.updateKey(key.id, { routingPolicy: { allowedModels: ['glm-5'] } })
  await refused(/not allowed/)
  store.updateKey(key.id, { routingPolicy: null })
  store.updateKey(key.id, { expiresAt: Date.now() - 1 })
  await refused(/expired/)
  store.revokeKey(key.id)
  await refused(/revoked/)
  assert.equal(settled.length, 0)
})

test('nobody else pays for a model for a minute once the buyer has no credits for its first seller', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { answers, logged, settled, ask, triesLeft } = await sell(t)
  const { buyer } = answers
  const outOfCredits = { code: 'antseed_buyer_fault', param: 'insufficient_deposits', message: 'You are out of Antseed credits' }
  /** Fails the next request, which `attempt` sellers have failed before. */
  const failNext = (attempt: number, status: number, error: object): void => {
    answers.buyer = (res) => {
      answers.buyer = buyer
      const selection: ServedSelection = {
        attempt, rank: attempt + 1, of: 2, pick: 'order', ordering: 'trust', routeChainPosition: null,
        expectedCostUsd: 0, expectedPriceUsd: null, expectedSeconds: 0, successRate: 1, observations: 0, record: 'none',
        firstTokenMs: null, tokensPerSecond: null, lastSuccessAt: null, lastFailureAt: null, lastFailureReason: null, failing: false, coolingDown: false, stale: true,
        sharesTraffic: false, trafficShare: null, poolSize: 0, channel: null, inFlight: 0, maxConcurrency: null,
      }
      res.setHeader(ROUTE_SELECTION_HEADER, encodeServedSelection(selection))
      json(res, status, { error })
    }
  }
  // A client can make sellers refuse its request, and must not end the sale for the others.
  failNext(0, 400, { message: 'Unknown role: developer' })
  assert.equal((await ask('tx-1')).status, 400)
  failNext(1, 402, outOfCredits)
  assert.equal((await ask('tx-1')).error.code, 'sold_out')
  assert.equal(triesLeft('tx-1'), 3)
  assert.equal((await ask('tx-1')).status, 200)
  failNext(0, 402, outOfCredits)
  assert.equal((await ask('tx-2')).error.code, 'sold_out')
  // No seller could be paid for it.
  assert.equal(triesLeft('tx-2'), 5)
  assert.equal((await ask('tx-3', { model: 'glm-5' })).status, 200)
  t.mock.timers.tick(59_000)
  assert.equal((await ask('tx-4')).error.code, 'sold_out')
  assert.match(logged.at(-1)!, /out of credits/)
  assert.equal(settled.length, 3)
  t.mock.timers.tick(1_000)
  for (const payment of ['tx-2', 'tx-4']) assert.equal((await ask(payment)).status, 200)
})

test('what the operator changes while a payment settles applies to its request, which can be sent again', async (t) => {
  // Room for three.
  const { store, key, answers, served, settled, ask } = await sell(t, 900_000)
  const { settle } = answers
  const askWhile = (change: () => unknown, payment: string) => {
    answers.settle = (...args) => {
      answers.settle = settle
      change()
      settle(...args)
    }
    return ask(payment)
  }
  for (const [payment, change] of [
    ['tx-1', { routingPolicy: { allowedModels: ['glm-5'] } }],
    ['tx-2', { expiresAt: Date.now() - 1 }],
  ] as Array<[string, Parameters<GatewayStore['updateKey']>[1]]>) {
    const { status, error, receipt } = await askWhile(() => store.updateKey(key.id, change), payment)
    assert.deepEqual([status, error.code, receipt], [503, 'sold_out', receiptOf(payment)])
    store.updateKey(key.id, { routingPolicy: null, expiresAt: null })
    assert.equal((await ask(payment)).status, 200)
  }
  // A key that may not spend any more only gets the answers of free sellers.
  assert.equal((await askWhile(() => store.updateKey(key.id, { limits: { daily: 0, monthly: null, total: null } }), 'tx-3')).status, 200)
  assert.deepEqual(served.map(({ headers }) => headers['x-antseed-routing-policy'] !== undefined), [false, false, true])
  assert.equal((await askWhile(() => store.revokeKey(key.id), 'tx-4')).error.code, 'sold_out')
  assert.equal(served.length, 3)
  assert.equal(settled.length, 4)
})

test('a key that may not spend sells the answers of free sellers, however long a payment takes to settle', async (t) => {
  const { capabilities, answers, buyerServer, served, settled, ask } = await sell(t, 0)
  // An older buyer would pay other sellers too, so nobody pays for its answers.
  const known = capabilities.splice(0)
  assert.equal((await ask('tx-1')).error.code, 'sold_out')
  assert.equal(settled.length, 0)
  capabilities.push(...known)
  const { settle } = answers
  answers.settle = (...args) => {
    // As the buyer does with a connection that is idle for some seconds.
    buyerServer.closeIdleConnections()
    setTimeout(() => settle(...args), 20)
  }
  assert.equal((await ask('tx-1')).status, 200)
  assert.match(String(served[0]!.headers['x-antseed-routing-policy']), /./)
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
    assert.throws(() => read({ ...FILE, payTo: '<your Canton party ID>' }), /party.*payTo/s)
    assert.throws(() => read({ ...FILE, prices: { 'deepseek-v4-flash': '1 cent' } }), /1 cent/)
    assert.throws(() => read({ ...FILE, prices: { 'deepseek-v4-flash': '0' } }), /prices/)
    for (const name of ['', ' ', ' glm-5', 'glm-5@seller']) assert.throws(() => read({ ...FILE, prices: { [name]: '0.01' } }), /prices/)
  } finally {
    cleanup()
  }
})
