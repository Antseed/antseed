import assert from 'node:assert/strict'
import { once } from 'node:events'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import { writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { x402RequestsConfig } from '../cli/commands/gateway/shared.js'
import { SPEND_ATTRIBUTION_HEADER, type AttributedSpendEvent } from '../proxy/spend-attribution.js'
import { FREE_ONLY_PRICE_CAPS, GATEWAY_CONTROL_HEADER, decodePolicyHeader } from '../routing-policy/policy.js'
import { GatewayAccounting } from './accounting.js'
import { tempDataDir, waitFor } from './console-api/test-support.js'
import { GatewayServer } from './server.js'
import type { SpendFeedState } from './spend-feed.js'
import { GatewayStore, type RequestLogRow } from './store.js'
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
/** What a buyer says besides the sellers that it could ask: a request may cost $0.30, and a new payment channel takes up to $1 of its credits. */
const PREVIEW = { protocol: 'openai-chat-completions', maxPerRequestUsdc: '300000', maxReserveAmountUsdc: '1000000' }
const FREE_SELLER = { peerId: 'a'.repeat(40), eligible: true, inputUsdPerMillion: 0, outputUsdPerMillion: 0 }
const PAID_SELLER = { ...FREE_SELLER, inputUsdPerMillion: 0.3, outputUsdPerMillion: 1.2 }
/** For a payment that has bought an answer: the same request would get that one again. */
const OTHER_REQUEST = { max_tokens: 5 }
const receiptOf = (payment: string) => ({ success: true, transaction: `update-of-${payment}`, network: 'canton:mainnet', payer: 'payer::1220ee' })

type Answer = (res: http.ServerResponse, req: http.IncomingMessage, body: string) => unknown

function json(res: http.ServerResponse, status: number, body: object): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
}

/** A gateway that sells `FILE`, in front of a buyer and a facilitator whose answers a test can replace. */
async function sell(t: TestContext, daily: number | null = null, shutdownDrainMs = 50, listenHost = '127.0.0.1') {
  const { dir, store, cleanup } = tempDataDir()
  const { id: ownerMemberId } = store.createOwner({ label: 'Owner', email: null })
  const { key, secret: salesSecret } = store.createKey({ label: 'Sold requests', buyerIdentity: 'team-a', ownerMemberId, limits: { daily, monthly: null, total: null }, expiresAt: null })
  /** Of another key of the same member, which pays from another wallet. */
  const { secret } = store.createKey({ label: 'Other requests', buyerIdentity: 'team-b', ownerMemberId, limits: { daily: null, monthly: null, total: null }, expiresAt: null })
  const paid = new Set<string>()
  const capabilities = ['free-only-routing']
  const answers: Record<'preview' | 'buyer' | 'supported' | 'verify' | 'settle', Answer> = {
    // The sellers that the buyer could ask.
    preview: (res) => json(res, 200, { ...PREVIEW, candidates: [{ eligible: false }, PAID_SELLER] }),
    buyer: (res) => json(res, 200, { choices: [{ message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' }] }),
    supported: (res) => json(res, 200, { kinds: [
      { scheme: 'exact', network: 'canton:testnet', extra: { feePayer: 'tester::1220ff', synchronizerId: 'test-domain::1220ff' } },
      { scheme: 'upto', network: 'canton:mainnet' },
      { scheme: 'exact', network: 'canton:mainnet', extra: { ...FEE, carriages: ['inline'] } },
    ] }),
    // Everyone pays once, unless a test says who pays.
    verify: (res, _req, body) => json(res, 200, { isValid: true, payer: `payer-of-${JSON.parse(body).paymentPayload.payload.hash}` }),
    // Like the Canton ledger, it settles a payment once.
    settle: (res, _req, body) => {
      const { hash } = JSON.parse(body).paymentPayload.payload
      json(res, 200, paid.has(hash) ? { ...receiptOf(hash), success: false, errorReason: 'invalid_exact_canton_payment_already_settled' } : receiptOf(hash))
      paid.add(hash)
    },
  }
  /** What the buyer says about the wallet that pays for the key: by default, that it has credits for a hundred channels. */
  const wallet = { loaded: true, balance: { available: '100.000000' } as object | Promise<object>, reads: 0, channelRoom: {} as Record<string, number> }
  const logged: string[] = []
  const served: Array<{ path: string; headers: http.IncomingHttpHeaders; body: string }> = []
  const settled: Array<{ paymentPayload: { payload: { hash: string } }; paymentRequirements: object }> = []
  const spendFeed: { state: SpendFeedState; refresh: () => Promise<void> } = { state: 'reporting', refresh: async () => {} }
  const probe = { unsupported: false }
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
  const buyer = await listen(async (res, req, body) => {
    if (req.method === 'POST') {
      served.push({ path: req.url!, headers: req.headers, body })
      answers.buyer(res, req, body)
    } else if (req.headers[GATEWAY_CONTROL_HEADER] !== 'secret') json(res, 401, {})
    else if (!wallet.loaded && req.url!.endsWith('identity=team-a')) json(res, 404, { ok: false, error: 'Unknown buyer identity' })
    else if (req.url!.startsWith('/_antseed/route-preview')) answers.preview(res, req, body)
    else if (req.url === '/_antseed/balances?fresh=1&identity=team-a') {
      wallet.reads += 1
      json(res, 200, await wallet.balance)
    } else json(res, 200, { capabilities })
  })
  const facilitator = await listen((res, req, body) => {
    if (req.url === '/settle') settled.push(JSON.parse(body))
    answers[req.url!.slice(1) as 'supported' | 'verify' | 'settle'](res, req, body)
  })
  const file = join(dir, 'x402-requests.json')
  writeFileSync(file, JSON.stringify({ ...FILE, keyId: key.id, facilitator: `http://127.0.0.1:${portOf(facilitator)}` }))
  let port = 0
  let accounting!: GatewayAccounting
  const start = async () => {
    const store = new GatewayStore(dir)
    accounting = new GatewayAccounting(store, { holdUsdc: 300_000 })
    const gateway = new GatewayServer({
      store,
      accounting,
      listenHost,
      buyerPort: portOf(buyer),
      identityAddress: async () => null,
      controlSecret: 'secret',
      buyerPolicyUnsupported: () => probe.unsupported,
      buyerHasCapability: (capability) => capabilities.includes(capability),
      spendFeedState: () => spendFeed.state,
      refreshSpendFeed: () => spendFeed.refresh(),
      x402Requests: new X402Requests(readX402Requests(file), store, async () => new Map(Object.entries(wallet.channelRoom))),
      shutdownDrainMs,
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
    // While a test has them mocked, the gateway would never stop, and a failing test would hang.
    t.mock.timers.reset()
    await stop()
    for (const server of [buyer, facilitator]) server.closeAllConnections()
    await Promise.all([buyer, facilitator].map((server) => new Promise((resolve) => server.close(resolve))))
    cleanup()
  })
  /** Sends a request without a key. `payment` names the transaction that its PAYMENT-SIGNATURE of over 16 KiB carries. */
  const open = (payment: string | null, body: object | string | Buffer = {}, headers: http.OutgoingHttpHeaders = {}, path = '/v1/chat/completions?beta=true'): http.ClientRequest => {
    const signature = payment && encodeHeaderJson({ x402Version: 2, payload: { hash: payment, transaction: 'x'.repeat(12 * 1024) } })
    const req = http.request({ host: listenHost, port, path, method: 'POST', headers: { 'content-type': 'application/json', ...(signature ? { 'payment-signature': signature } : {}), ...headers } })
    req.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify({ model: 'deepseek-v4-flash', messages: [{ role: 'user', content: 'Hello' }], max_tokens: 500, ...body }))
    return req
  }
  const ask = async (...args: Parameters<typeof open>) => {
    const [res] = await once(open(...args), 'response') as [http.IncomingMessage]
    const chunks: Buffer[] = []
    for await (const chunk of res) chunks.push(chunk as Buffer)
    const answer = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const header = <T>(name: string): T | null => decodeHeaderJson<T>(String(res.headers[name] ?? ''))
    return { status: res.statusCode, headers: res.headers, answer, error: answer.error, required: header<PaymentRequired>('payment-required'), receipt: header<SettlementResponse>('payment-response') }
  }
  /** Keeps the next answer of a server back; resolves to the function that sends it. */
  const holdBack = (step: keyof typeof answers) => new Promise<() => void>((resolve) => {
    const answer = answers[step]
    answers[step] = (...args) => {
      answers[step] = answer
      resolve(() => answer(...args))
    }
  })
  const triesLeft = (payment: string) => store.database.prepare('SELECT tries_left FROM request_payments WHERE transaction_id = ?').pluck().get(`update-of-${payment}`)
  let seq = 0
  /** Tells the gateway what the buyer has signed for its last request: the cost of the answer, unless a test says something else. */
  const sign = (spend: Partial<AttributedSpendEvent> = {}) => accounting.ingest('boot', [{
    seq: ++seq,
    tag: String(served.at(-1)!.headers[SPEND_ATTRIBUTION_HEADER]),
    requestId: 'request',
    buyerIdentity: 'team-a',
    sellerPeerId: 'a'.repeat(40),
    amountUsdc: '10000',
    inputTokens: '10',
    cachedInputTokens: '0',
    outputTokens: '5',
    outputImages: '0',
    at: Date.now() - 1,
    ...spend,
  }])
  return { store, key, salesSecret, secret, paid, capabilities, answers, wallet, logged, served, settled, spendFeed, probe, restart, open, ask, holdBack, triesLeft, sign }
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
  }
  answers.verify = verify
  assert.equal(settled.length, 0)
  assert.equal(served.length, 0)

  const paid = await ask('tx-1')
  assert.deepEqual([paid.status, paid.answer.choices[0].message.content, paid.receipt], [200, 'Hello', receiptOf('tx-1')])
  assert.deepEqual(settled[0]!.paymentRequirements, asked.required!.accepts[0])
  // An SDK that tried again by itself would sign another payment.
  assert.equal(paid.headers['x-should-retry'], 'false')
  // For the operator, when a client asks for its money.
  const [{ tag, model, status }] = store.listRequests({ q: 'payer-of-tx-1' }) as [RequestLogRow]
  assert.deepEqual([model, status], ['deepseek-v4-flash', 200])
  assert.ok(logged.includes(`gateway sold a request: tag=${tag} payer=payer-of-tx-1 tx=update-of-tx-1`))
  assert.equal((await ask('tx-1', OTHER_REQUEST)).required!.error, 'duplicate_settlement')
  assert.equal(served.length, 1)

  // A request with a key needs no payment. One with a wrong key is still refused, and so is any other without one.
  assert.equal((await ask(null, {}, { authorization: `Bearer ${secret}`, 'x-antseed-gateway-sale': tag })).status, 200)
  assert.equal((await ask('tx-2', {}, { authorization: 'Bearer wrong' })).status, 401)
  assert.equal((await ask('tx-2', {}, {}, '/v1/messages')).status, 401)
  assert.equal(settled.length, 1)
})

test('a seller gets only what was checked, and the client nothing about the seller', async (t) => {
  const { answers, served, ask } = await sell(t)
  answers.buyer = (res) => res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'x-antseed-peer-id': 'a'.repeat(40) }).end('{"choices":[{"message":{"content":"Hello"}}]}')
  const twice = '{"model":"deepseek-v4-flash","messages":[{"role":"user","content":"Hello"}],"max_tokens":100000,"max_tokens":5}'
  const { status, headers } = await ask('tx-1', twice, { 'content-type': 'text/json', 'content-encoding': 'gzip', accept: 'text/event-stream', originator: 'codex' })
  assert.equal(status, 200)
  assert.equal(headers['content-type'], 'application/json; charset=utf-8')
  assert.deepEqual(Object.keys(headers).filter((name) => name.startsWith('x-antseed-')), [])
  assert.equal(served[0]!.path, '/v1/chat/completions')
  assert.equal(served[0]!.body, twice.replace('"max_tokens":100000,', ''))
  assert.equal(served[0]!.headers['content-type'], 'application/json')
  for (const name of ['content-encoding', 'accept', 'originator', 'payment-signature', 'x-antseed-gateway-sale', 'x-antseed-end-user']) assert.equal(served[0]!.headers[name], undefined)
})

test('a request that can cost more than its price, or that no seller would answer, is refused before it is paid', async (t) => {
  const { settled, ask } = await sell(t)
  for (const [body, headers] of [
    [{ model: 'kimi-k2.6' }],
    [{ service: 'kimi-k2.6' }],
    [{ n: 3 }],
    [{ stream: true }],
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
    assert.deepEqual([status, error.code], [400, 'request_not_sold'])
  }
  assert.equal((await ask('tx-1', { messages: [{ role: 'user', content: 'x'.repeat(4000) }] })).status, 413)
  assert.equal(settled.length, 0)
  assert.equal((await ask('tx-1', { stream: false })).status, 200)
})

test('requests share one lookup of the facilitator, repeated after ten minutes, or a second after it failed', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { answers, logged, ask } = await sell(t)
  let lookups = 0
  const askAtOnce = async (status: number, extra: object, network = 'canton:mainnet') => {
    answers.supported = (res, { method }) => {
      lookups += 1
      setTimeout(() => json(res, method === 'GET' ? status : 405, { kinds: [{ scheme: 'exact', network, extra }] }), 50)
    }
    const asked = await Promise.all(Array.from({ length: 8 }, () => ask(null)))
    // Once more, now that the lookup is done.
    return new Set([...asked, await ask(null)].map(({ status, required }) => required?.accepts[0]!.extra['feePayer'] ?? status))
  }
  for (const [failure, reason] of [
    [[502, FEE], /answered 502: no exact payments/],
    [[200, { feePayer: FEE.feePayer }], /names no feePayer or synchronizerId$/],
    [[200, { synchronizerId: FEE.synchronizerId }], /names no feePayer or synchronizerId$/],
    [[200, FEE, 'canton:testnet'], /answered 200: no exact payments on canton:mainnet$/],
  ] as Array<[Parameters<typeof askAtOnce>, RegExp]>) {
    assert.deepEqual(await askAtOnce(...failure), new Set([503]))
    assert.match(logged.at(-1)!, reason)
    t.mock.timers.tick(1_000)
  }
  assert.deepEqual(await askAtOnce(200, FEE), new Set([FEE.feePayer]))
  t.mock.timers.tick(599_000)
  assert.equal((await ask(null)).status, 402)
  assert.equal(lookups, 5)
  // Its last answer holds while it cannot be asked.
  t.mock.timers.tick(1_000)
  assert.deepEqual(await askAtOnce(502, FEE), new Set([FEE.feePayer]))
  t.mock.timers.tick(1_000)
  assert.deepEqual(await askAtOnce(200, { ...FEE, feePayer: 'facilitator-2::1220cc' }), new Set(['facilitator-2::1220cc']))
  assert.equal(lookups, 7)
})

test('a payment with an unknown outcome is answered 503, never 402', async (t) => {
  const { paid, answers, served, settled, logged, restart, ask } = await sell(t)
  const { verify, settle } = answers
  const unknown = async (payment: string) => {
    const { status, error } = await ask(payment)
    assert.deepEqual([status, error.code], [503, 'request_failed'])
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
    for (const [errorReason, transaction] of [['invalid_exact_canton_execute_failed', 'failed-update'], ['invalid_exact_canton_payment_already_settled', '']]) {
      answers.settle = (res) => json(res, 200, { success: false, errorReason, transaction })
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
    assert.deepEqual([status, receipt], [200, receiptOf(`tx-${index}`)])
    assert.equal((await ask(`tx-${index}`, OTHER_REQUEST)).status, 402)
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
  const { status, required, receipt } = await askWith({ x402Version: 3 })
  assert.deepEqual([status, required!.error, receipt!.success], [402, 'duplicate_settlement', false])
  // One that bought something elsewhere buys nothing here.
  answers.settle = settle
  paid.add('tx-2')
  for (let tries = 0; tries < 2; tries += 1) assert.equal((await ask('tx-2')).required?.error, 'invalid_exact_canton_payment_already_settled')
  assert.equal(served.length, 1)
  // Nor do two requests at once share a payment.
  const checking = holdBack('verify')
  const first = ask('tx-3')
  const pass = await checking
  assert.equal((await ask('tx-3')).status, 503)
  pass()
  assert.equal((await first).status, 200)
  assert.equal(served.length, 2)
})

test('a payment whose request failed buys it again at the same price, also after a restart', async (t) => {
  const { store, answers, logged, settled, restart, ask, holdBack } = await sell(t, null, 5_000)
  const { buyer, supported } = answers
  answers.buyer = (res) => json(res, 402, { error: { code: 'antseed_buyer_fault', param: 'insufficient_deposits', message: 'You are out of Antseed credits' } })
  const failed = await ask('tx-1')
  assert.deepEqual([failed.status, failed.error.code, failed.receipt], [503, 'request_failed', receiptOf('tx-1')])
  assert.equal((await ask('tx-1', { model: 'glm-5' })).status, 402)
  assert.equal(settled.length, 2)

  // The payment outlives the request log, and a restart, and it needs no facilitator any more.
  assert.equal(await store.pruneRequests(Date.now() + 1), 1)
  await restart()
  answers.buyer = buyer
  answers.supported = (res) => res.destroy()
  const { status, receipt } = await ask('tx-1')
  assert.deepEqual([status, receipt], [200, receiptOf('tx-1')])
  answers.supported = supported
  assert.equal((await ask('tx-1', OTHER_REQUEST)).status, 402)
  assert.equal(settled.length, 2)

  // A gateway that stops sells nothing more, even on a connection that is still open.
  const working = holdBack('buyer')
  const served = ask('tx-2')
  const answer = await working
  const restarted = restart()
  answer()
  assert.equal((await served).status, 200)
  assert.equal((await ask('tx-3')).status, 503)
  assert.match(logged.at(-1)!, /the gateway is stopping$/)
  http.globalAgent.destroy()
  await restarted
  assert.equal((await ask('tx-3')).status, 200)
  assert.equal(settled.length, 4)

  // Nor does a client pay that has sent its payment, but not settled it yet.
  const checking = holdBack('preview')
  const asked = ask('tx-4')
  const check = await checking
  const stopped = restart()
  check()
  assert.equal((await asked).status, 503)
  assert.match(logged.at(-1)!, /the gateway is stopping$/)
  http.globalAgent.destroy()
  await stopped
  assert.equal(settled.length, 4)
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
    assert.equal((await ask('tx-1')).status, 503)
    // One that is refused before the buyer gets it does not count.
    answers.preview = (res) => json(res, 200, { ...PREVIEW, candidates: [{ ...FREE_SELLER, unavailable: 'did not answer the last request' }] })
    assert.equal((await ask('tx-1')).status, 503)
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

test('a payment buys nothing after a day, so that the operator can refund it', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { paid, answers, served, settled, ask } = await sell(t)
  const { buyer, settle } = answers
  answers.buyer = (res) => json(res, 502, {})
  for (const payment of ['tx-1', 'tx-2']) assert.equal((await ask(payment)).status, 503)
  answers.buyer = buyer
  // One that settled without the gateway getting to know it.
  answers.settle = (res) => {
    paid.add('tx-3')
    res.destroy()
  }
  assert.equal((await ask('tx-3')).status, 503)
  answers.settle = settle
  t.mock.timers.tick(24 * 60 * 60 * 1000)
  assert.equal((await ask('tx-1')).status, 200)
  t.mock.timers.tick(1)
  for (const payment of ['tx-2', 'tx-3']) {
    const { status, required } = await ask(payment)
    assert.deepEqual([status, required!.error], [402, 'duplicate_settlement'])
  }
  assert.deepEqual([served.length, settled.length], [3, 3])
})

test('only a whole chat message uses a payment', async (t) => {
  const { store, answers, logged, settled, ask } = await sell(t)
  const { buyer } = answers
  let payments = 0
  const failsWith = async (answer: Answer) => {
    payments += 1
    answers.buyer = answer
    const { status, error } = await ask(`tx-${payments}`)
    assert.deepEqual([status, error.code], [503, 'request_failed'])
    answers.buyer = buyer
    assert.deepEqual([(await ask(`tx-${payments}`)).status, (await ask(`tx-${payments}`, OTHER_REQUEST)).status], [200, 402])
  }
  // The buyer goes away before it answers, or in the middle of its answer.
  await failsWith((res) => res.destroy())
  await failsWith((res) => res.writeHead(200, { 'content-type': 'application/json' }).write('{', () => res.destroy()))
  // A provider can fail with status 200, also when a part of its answer is there.
  const error = { message: 'The provider failed' }
  const choice = { message: { role: 'assistant', content: 'Hel' }, finish_reason: 'stop' }
  for (const answer of [
    { error },
    { error, choices: [choice] },
    { choices: [] },
    { choices: [{}] },
    { choices: [{ ...choice, error }] },
    { choices: [{ ...choice, finish_reason: 'error' }] },
    { choices: [{ ...choice, message: {} }] },
    { choices: [{ text: 'Hel', finish_reason: 'stop' }] },
    // Longer than anything that is sold.
    { choices: [{ ...choice, message: { content: 'x'.repeat(5_000_000) } }] },
  ]) await failsWith((res) => json(res, 200, answer))
  assert.ok(logged.some((message) => message.endsWith('longer than 4194304 bytes')))
  await failsWith((res) => json(res, 500, { choices: [choice] }))
  // Nor does a client get an answer when the gateway cannot record that its payment is used.
  store.database.exec("CREATE TRIGGER full BEFORE UPDATE ON request_payments WHEN NEW.tries_left = 0 BEGIN SELECT RAISE(ABORT, 'disk full'); END")
  assert.equal((await ask('tx-new')).status, 503)
  assert.match(logged.at(-1)!, /disk full$/)
  store.database.exec('DROP TRIGGER full')
  assert.deepEqual([(await ask('tx-new')).status, (await ask('tx-new', OTHER_REQUEST)).status], [200, 402])
  // A message can be empty. Some providers leave out its content when the model used all of its tokens to reason.
  for (const [content, finish_reason] of [['', 'stop'], [null, 'stop'], [undefined, 'length']]) {
    payments += 1
    answers.buyer = (res) => json(res, 200, { choices: [{ message: { role: 'assistant', content }, finish_reason }] })
    assert.deepEqual([(await ask(`tx-${payments}`)).status, (await ask(`tx-${payments}`, OTHER_REQUEST)).status], [200, 402])
  }
  assert.equal(settled.length, payments + 1)
})

test('an answer is kept for a day, so that a client that lost it gets it again and no seller is paid twice', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { store, answers, logged, served, settled, restart, ask } = await sell(t)
  const request = { messages: [{ role: 'user', content: 'Between us' }] }
  const { answer } = await ask('tx-1', request)
  const row = store.database.prepare('SELECT * FROM request_payments').get() as object
  assert.ok(!Object.values(row).some((value) => String(value).includes('Between us')))

  // Neither the facilitator nor the buyer is needed.
  for (const step of ['supported', 'verify', 'settle', 'preview', 'buyer'] as const) answers[step] = (res) => res.destroy()
  await restart()
  const again = await ask('tx-1', request)
  assert.deepEqual([again.status, again.answer, again.receipt], [200, answer, receiptOf('tx-1')])
  assert.match(logged.at(-1)!, /^gateway sent the answer to a sold request again: payer=payer-of-tx-1 tx=update-of-tx-1$/)
  t.mock.timers.tick(24 * 60 * 60 * 1000)
  await restart()
  assert.equal((await ask('tx-1', request)).status, 200)
  t.mock.timers.tick(1)
  answers.supported = (res) => json(res, 200, { kinds: [{ scheme: 'exact', network: 'canton:mainnet', extra: FEE }] })
  // Not a moment longer, although the gateway deletes it only once an hour, and when it starts.
  const kept = () => store.database.prepare('SELECT answer FROM request_payments').pluck().get()
  assert.equal((await ask('tx-1', request)).required!.error, 'duplicate_settlement')
  assert.ok(kept())
  await restart()
  assert.equal(kept(), null)
  assert.equal((await ask('tx-1', request)).required!.error, 'duplicate_settlement')
  assert.deepEqual([served.length, settled.length], [1, 1])
})

test('a client learns what to change in its request, and only the operator why another one failed', async (t) => {
  const { answers, logged, ask } = await sell(t)
  const { buyer } = answers
  for (const [status, fault, message, told] of [
    [400, 'peer', 'Send at most 8192 tokens', true],
    [413, 'peer', 'The request is too long', true],
    [422, 'peer', 'Send no top_p', true],
    [422, 'buyer', 'Seller aaaa needs more than maxPerRequestUsdc=300000', false],
    [400, null, 'No identity team-a', false],
    [429, 'peer', 'Stake in\nthe pool of this seller', false],
  ] as const) {
    answers.buyer = (res) => {
      if (fault) res.setHeader('x-antseed-fault-attribution', fault)
      json(res, status, { error: { code: 'refused', message } })
    }
    const payment = message.slice(0, 8)
    const failed = await ask(payment)
    if (told) assert.deepEqual([failed.status, failed.error], [status, { code: 'refused', message }])
    else {
      assert.deepEqual([failed.status, failed.error.code], [503, 'request_failed'])
      assert.ok(!failed.error.message.includes(message))
      assert.ok(logged.at(-1)!.endsWith(message.replace('\n', ' ')))
    }
    // The payment buys the request that the client changed.
    answers.buyer = buyer
    assert.equal((await ask(payment, { max_tokens: 5 })).status, 200)
  }
})

test('a client that leaves before it pays keeps its money, and one that leaves later gets its answer when it comes back', async (t) => {
  // Room for one request.
  const { store, key, served, settled, spendFeed, open, ask, holdBack } = await sell(t, 300_000)
  /** What the gateway answers the last client with. */
  let response!: http.ServerResponse
  let ended!: () => void
  const original = X402Requests.prototype.sell
  t.mock.method(X402Requests.prototype, 'sell', async function (this: X402Requests, ...args: Parameters<typeof original>) {
    response = args[1]
    await original.apply(this, args)
    ended()
  })
  const over = () => new Promise<void>((resolve) => { ended = resolve })
  const leave = async (req: http.ClientRequest) => {
    const noticed = once(response, 'close')
    req.on('error', () => {}).destroy()
    await noticed
  }
  // One that leaves before its request has room leaves none of it held.
  spendFeed.state = 'unreachable'
  const early = open('tx-1')
  spendFeed.refresh = async () => {
    spendFeed.refresh = async () => {}
    await leave(early)
    spendFeed.state = 'reporting'
  }
  await over()

  for (const [step, paid] of [['verify', 0], ['preview', 0], ['settle', 1], ['buyer', 2]] as const) {
    const payment = `tx-${paid}`
    const reached = holdBack(step)
    const leaving = open(payment)
    const proceed = await reached
    await leave(leaving)
    // A client that is back before its request has ended has to wait.
    const waiting = over()
    assert.equal((await ask(payment)).status, 503)
    await waiting
    const done = over()
    proceed()
    await done
    assert.deepEqual([settled.length, served.length], [paid, paid])
    store.updateKey(key.id, { limits: { daily: 300_000 * (paid + 1), monthly: null, total: null } })
  }
  for (const payment of ['tx-1', 'tx-2']) {
    const { status, receipt } = await ask(payment)
    assert.deepEqual([status, receipt], [200, receiptOf(payment)])
  }
  assert.deepEqual([settled.length, served.length], [2, 2])
})

test('nobody else gets the room of a request that is being paid for, so whoever pays is served', async (t) => {
  const { store, key, secret, answers, logged, settled, spendFeed, ask, holdBack } = await sell(t)
  const othersRefused = async () => {
    const { status, receipt } = await ask('tx-0')
    assert.deepEqual([status, receipt], [503, null])
    assert.equal((await ask(null, {}, { authorization: `Bearer ${secret}` })).error.code, 'spend_limit_reached')
  }
  // Room for one request.
  store.updateMember(key.ownerMemberId!, { limits: { daily: 300_000 } })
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

  // Room for one more. A payment that is refused leaves none of it held.
  store.updateMember(key.ownerMemberId!, { limits: { daily: 600_000 } })
  const { settle: settleNow } = answers
  answers.settle = (res) => json(res, 200, { success: false, errorReason: 'invalid_exact_canton_insufficient_funds' })
  assert.equal((await ask('tx-2')).status, 402)
  answers.settle = settleNow
  // A request that failed at a seller does.
  answers.buyer = (res) => json(res, 502, {})
  assert.deepEqual((await ask('tx-3')).receipt, receiptOf('tx-3'))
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
    assert.equal((await ask(`tx-${index}`)).status, 503)
    assert.match(logged.at(-1)!, /spend limit/)
    assert.equal(settled.length, index)
    limit(400_000 + index * 300_000)
    assert.equal((await ask(`tx-${index}`)).status, 200)
    limit(null)
  }
  // A request with a key can still go over a limit. One that is paid for meanwhile then waits until it has room again.
  store.updateMember(key.ownerMemberId!, { limits: { daily: 1_100_000 } })
  const settling = holdBack('settle')
  const paying = ask('tx-2')
  const settle = await settling
  assert.equal((await ask(null, {}, { authorization: `Bearer ${secret}` })).status, 200)
  settle()
  assert.equal((await paying).status, 503)
  store.updateMember(key.ownerMemberId!, { limits: { daily: 1_300_000 } })
  assert.equal((await ask('tx-2')).status, 200)
  assert.equal(settled.length, 3)
})

test('room that is being paid for is not sold again, and one payer can only take a part of it', async (t) => {
  // Room for six.
  const { store, key, answers, ask } = await sell(t, 1_800_000)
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
      assert.equal((await asked).status, 503)
    }
  }
  for (const answer of settling) answer()
  // Everyone who paid is served.
  assert.deepEqual((await Promise.all(paying)).map(({ status }) => status), paying.map(() => 200))
  assert.equal(settling.length, paying.length)
  answers.settle = settle
  store.updateKey(key.id, { limits: { daily: 2_400_000, monthly: null, total: null } })
  for (const payment of ['a-5', 'd-1']) assert.equal((await ask(payment)).status, 200)
})

test('a payer gets no more than four requests at once from free sellers either, and all payers together a hundred', async (t) => {
  const { secret, answers, logged, settled, ask } = await sell(t, 0)
  const { verify, settle } = answers
  answers.preview = (res) => json(res, 200, { ...PREVIEW, candidates: [FREE_SELLER] })
  answers.verify = (res) => json(res, 200, { isValid: true, payer: 'a' })
  const waiting: Array<() => unknown> = []
  answers.settle = (...args) => waiting.push(() => settle(...args))
  const paying = [1, 2, 3, 4].map((payment) => ask(`tx-${payment}`))
  await waitFor(() => waiting.length === 4)
  assert.equal((await ask('tx-5')).status, 503)
  assert.match(logged.at(-1)!, /the payer has 4 other requests$/)
  answers.verify = (...args) => waiting.push(() => verify(...args))
  const checking = Array.from({ length: 96 }, (_, index) => ask(`tx-${index + 5}`))
  await waitFor(() => waiting.length === 100, 10_000)
  assert.equal((await ask('tx-101')).status, 503)
  assert.match(logged.at(-1)!, /there are 100 other requests$/)
  // The others don't wait for them.
  assert.equal((await ask(null)).status, 402)
  assert.equal((await ask(null, {}, { authorization: `Bearer ${secret}` })).status, 200)
  assert.equal(settled.length, 4)
  answers.verify = verify
  answers.settle = settle
  for (const answer of waiting) answer()
  for (const { status } of await Promise.all([...paying, ...checking])) assert.equal(status, 200)
  assert.equal((await ask('tx-101')).status, 200)
})

test('nobody pays while requests cannot be served, and only the operator learns why', async (t) => {
  const { store, key, answers, logged, settled, spendFeed, ask } = await sell(t)
  const { preview, verify } = answers
  const refused = async (reason: RegExp) => {
    const { status, error, receipt } = await ask('tx-1')
    assert.deepEqual([status, error.code, receipt], [503, 'request_failed', null])
    assert.match(logged.at(-1)!, reason)
  }
  answers.verify = (res) => res.destroy()
  await refused(/Facilitator \/verify gave no answer: /)
  answers.verify = verify
  // Room for one request: a refused one gives it back.
  store.updateKey(key.id, { limits: { daily: 300_000, monthly: null, total: null } })
  spendFeed.state = 'unauthorized'
  await refused(/control secret/)
  spendFeed.state = 'reporting'
  // The only seller that the key allows is away.
  const allowedPeerIds = ['a'.repeat(40)]
  store.updateKey(key.id, { routingPolicy: { allowedPeerIds } })
  let asked: unknown
  answers.preview = (res, req) => {
    asked = [req.url, decodePolicyHeader(String(req.headers['x-antseed-routing-policy']))]
    json(res, 200, { ...PREVIEW, candidates: [{ eligible: false }] })
  }
  await refused(/no seller for deepseek-v4-flash that the key allows$/)
  assert.deepEqual(asked, ['/_antseed/route-preview?model=deepseek-v4-flash&protocol=openai-chat-completions&identity=team-a', { allowedPeerIds }])
  // Those that it knows would not answer, or it asks no seller but one. An older buyer has no preview, or one that ignores the protocol and names no limits.
  const candidates = [PAID_SELLER]
  const unavailable = ['asked this wallet to come back later', 'is free only for its stakers', 'asked this wallet to come back later'].map((unavailable) => ({ ...FREE_SELLER, unavailable }))
  for (const [status, preview, reason] of [
    [200, { ...PREVIEW, candidates: unavailable }, /now: each asked this wallet to come back later or is free only for its stakers$/],
    [200, { ...PREVIEW, pinnedPeerId: 'a'.repeat(40), candidates }, /pinned to one seller/],
    [404, {}, /HTTP 404/],
    [200, { ...PREVIEW, protocol: undefined, candidates }, /too old.*update it$/],
    [200, { ...PREVIEW, maxReserveAmountUsdc: null, candidates }, /too old.*update it$/],
    [200, { ...PREVIEW, maxPerRequestUsdc: undefined, candidates }, /too old.*update it$/],
    // A request may cost more than what the gateway holds for it against the limits of the key.
    [200, { ...PREVIEW, maxPerRequestUsdc: '300001', candidates }, /maxPerRequestUsdc is higher than the gateway's/],
    [200, { ...PREVIEW, candidates: [{ ...PAID_SELLER, outputUsdPerMillion: 600 }] }, /could cost more than payments\.maxPerRequestUsdc: lower /],
  ] as const) {
    answers.preview = (res) => json(res, status, preview)
    await refused(reason)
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

test('a request goes only to sellers that the buyer can pay, and nobody pays while there is none', async (t) => {
  const { answers, wallet, logged, served, settled, ask } = await sell(t)
  const seller = (peerId: string, price: number | null, cached: number | null = null) =>
    ({ peerId: peerId.repeat(40), eligible: true, inputUsdPerMillion: price, outputUsdPerMillion: price, cachedInputUsdPerMillion: cached })
  const [first, second] = [seller('a', 0.3), seller('b', 0.3)]
  let payments = 0
  for (const [sellers, available, candidates, limits] of [
    ['ab', '2.000000', [first, second, seller('c', 0.3)]],
    // What a channel takes is up to the running buyer: it can be restarted alone, with another limit.
    ['', '2.250000', [first, second]],
    ['a', '2.250000', [first, second], { maxReserveAmountUsdc: '750000' }],
    // A free seller needs no credits, and has no limit.
    ['abd', '9.000000', [first, seller('d', 0), second, seller('c', 0.3)]],
    ['b', '9.000000', [first, seller('b', 0)], { maxPerRequestUsdc: '600000' }],
    // For the 4,000 bytes and 500 tokens that are sold, the first ones could charge more than $0.30, or nobody knows how much.
    ['b', '99.000000', [{ ...first, inputUsdPerMillion: 75 }, { ...second, inputUsdPerMillion: 75, outputUsdPerMillion: 0 }]],
    ['b', '99.000000', [{ ...first, cachedInputUsdPerMillion: 75 }, second]],
    ['b', '99.000000', [{ ...first, inputUsdPerMillion: null }, { ...first, outputUsdPerMillion: null }, second]],
    ['b', '0.000000', [first, seller('b', 0)]],
    ['', '0.000000', [first, { ...second, inputUsdPerMillion: 0 }]],
    ['', '0.000000', [first, { ...second, outputUsdPerMillion: 0 }]],
    ['', '0.000000', [first, seller('b', 0, 0.1)]],
    ['', '0.000000', [first, seller('b', null)]],
    ['', '0.000000', [first, { ...seller('b', 0), eligible: false }]],
    ['', '0.000000', [first, { ...seller('b', 0), unavailable: 'is free only for its stakers' }]],
    ['b', '9.000000', [{ ...first, unavailable: 'did not answer the last request' }, seller('b', 0)]],
  ] as Array<[string, string, object[], object?]>) {
    wallet.balance = { available }
    answers.preview = (res) => json(res, 200, { ...PREVIEW, ...limits, candidates })
    const { status } = await ask(`tx-${payments}`)
    if (sellers) {
      payments += 1
      const { allowedPeerIds } = decodePolicyHeader(String(served.at(-1)!.headers['x-antseed-routing-policy']))!
      assert.deepEqual(allowedPeerIds, [...sellers].map((peerId) => peerId.repeat(40)))
    } else assert.match(logged.at(-1)!, /the buyer has too few credits$/)
    assert.deepEqual([status, settled.length], [sellers ? 200 : 503, payments])
  }
  // Nor while it can't tell.
  answers.preview = (res) => json(res, 200, { ...PREVIEW, candidates: [first] })
  for (const balance of [{ available: '9.000000', stale: true }, { available: 'unknown' }, { ok: false, error: 'payments_disabled' }]) {
    wallet.balance = balance
    assert.equal((await ask('tx-new')).status, 503)
  }
  // It answers no request of a wallet that it has not loaded, not even from a free seller.
  wallet.loaded = false
  answers.preview = (res) => json(res, 200, { ...PREVIEW, candidates: [seller('b', 0)] })
  assert.equal((await ask('tx-new')).status, 503)
  assert.match(logged.at(-1)!, /Unknown buyer identity$/)
  assert.equal(settled.length, payments)
})

test('nobody pays for the last place at a seller while another request that is paid for may take it', async (t) => {
  const { answers, logged, served, settled, ask, holdBack } = await sell(t)
  const show = (...sellers: Array<[peerId: string, inFlight: number, maxConcurrency: number | null]>) => {
    const candidates = sellers.map(([peerId, inFlight, maxConcurrency]) => ({ ...(peerId === 'a' ? PAID_SELLER : FREE_SELLER), peerId: peerId.repeat(40), selection: { inFlight, maxConcurrency } }))
    answers.preview = (res) => json(res, 200, { ...PREVIEW, candidates })
  }
  const answeredBy = async (payment: string, sellers: string) => {
    assert.equal((await ask(payment)).status, 200)
    assert.deepEqual(decodePolicyHeader(String(served.at(-1)!.headers['x-antseed-routing-policy'])), { allowedPeerIds: [...sellers].map((peerId) => peerId.repeat(40)) })
  }
  const refused = async (asked: ReturnType<typeof ask>) => {
    const before = settled.length
    assert.deepEqual([(await asked).status, settled.length], [503, before])
    assert.match(logged.at(-1)!, /other sold requests may take the last places at its sellers$/)
  }
  // Each has one place left.
  show(['a', 1, 2], ['b', 0, 1])
  const settling = holdBack('settle')
  const first = ask('tx-1')
  const settle = await settling
  await refused(ask('tx-2'))
  show(['a', 1, 2], ['b', 0, 1], ['c', 0, 1], ['d', 5, null])
  await answeredBy('tx-2', 'cd')
  // The buyer gets the first request while it is asked about another one.
  show(['a', 1, 2])
  const checking = holdBack('preview')
  const third = ask('tx-3')
  const check = await checking
  const answering = holdBack('buyer')
  settle()
  const answer = await answering
  check()
  await refused(third)
  // From then on, it counts the first one itself.
  show(['a', 2, 3])
  await answeredBy('tx-3', 'a')
  answer()
  assert.equal((await first).status, 200)
})

test('nobody pays while other requests can use the credits that a paid seller needs', async (t) => {
  const { store, key, secret, answers, wallet, logged, settled, ask } = await sell(t)
  const { preview } = answers
  const refused = async (reason: RegExp) => {
    assert.deepEqual([(await ask('tx-new')).status, settled.length], [503, 0])
    assert.match(logged.at(-1)!, reason)
  }
  // Workspaces can share a wallet.
  const workspace = store.createWorkspace({ name: 'Other', buyerIdentity: key.buyerIdentity })
  for (const stop of [
    (id: string) => store.revokeKey(id),
    (id: string) => store.updateKey(id, { expiresAt: Date.now() - 1 }),
  ]) {
    const { key: other, secret } = store.createKey({ label: 'Other', workspaceId: workspace.id, limits: key.limits, expiresAt: Date.now() + 60_000 })
    await refused(/another active key uses the wallet of its key/)
    assert.equal((await ask(null, {}, { authorization: `Bearer ${secret}` })).status, 200)
    stop(other.id)
  }
  const pays = store.database.prepare('UPDATE api_keys SET buyer_identity = ? WHERE id = ?')
  pays.run('default', key.id)
  await refused(/its key needs a wallet of its own/)
  // A free seller needs none.
  answers.preview = (res) => json(res, 200, { ...PREVIEW, candidates: [FREE_SELLER] })
  assert.equal((await ask('tx-1')).status, 200)
  answers.preview = preview
  pays.run(key.buyerIdentity, key.id)
  assert.equal((await ask('tx-2')).status, 200)
  // Those of the other keys still count too, each for two channels, but not one that another wallet paid for.
  assert.equal((await ask(null, {}, { authorization: `Bearer ${secret}` })).status, 200)
  wallet.balance = { available: '6.000000' }
  assert.equal((await ask('tx-3')).status, 503)
  wallet.balance = { available: '7.000000' }
  assert.equal((await ask('tx-3')).status, 200)
})

test('a request can be paid from the open channel of its seller, without credits for a new one', async (t) => {
  const { answers, wallet, logged, served, settled, ask, holdBack, sign } = await sell(t)
  const [first, second, third, fourth] = ['a', 'b', 'c', 'd'].map((peerId) => peerId.repeat(40)) as [string, string, string, string]
  answers.preview = (res) => json(res, 200, { ...PREVIEW, candidates: [first, second, third, fourth].map((peerId) => ({ ...PAID_SELLER, peerId })) })
  const sellersOf = (request: (typeof served)[number]) => decodePolicyHeader(String(request.headers['x-antseed-routing-policy']))
  const refused = async () => {
    const before = settled.length
    assert.deepEqual([(await ask('tx-refused')).status, settled.length], [503, before])
    assert.match(logged.at(-1)!, /the buyer has too few credits$/)
  }
  // Credits for one channel: the first request takes them, and leaves its channel almost full.
  wallet.balance = { available: '1.000000' }
  assert.equal((await ask('tx-1')).status, 200)
  assert.deepEqual(sellersOf(served.at(-1)!), { allowedPeerIds: [first] })
  sign()
  wallet.balance = { available: '0.000000' }
  await refused()
  wallet.channelRoom = { [first]: 990_000 }
  assert.equal((await ask('tx-2')).status, 200)
  assert.deepEqual(sellersOf(served.at(-1)!), { allowedPeerIds: [first] })
  sign()
  // Each request in flight may cost $0.30.
  const settling = holdBack('settle')
  const paying = ask('tx-3')
  const settle = await settling
  wallet.channelRoom = { [first]: 599_999 }
  await refused()
  // The other sellers may still charge for the first two, as far as the gateway knows.
  wallet.channelRoom = { [first]: 600_000, [second]: 1_199_999, [third]: 1_200_000, [fourth]: 1_300_000 }
  assert.equal((await ask('tx-4')).status, 200)
  assert.deepEqual(sellersOf(served.at(-1)!), { allowedPeerIds: [first, third] })
  settle()
  assert.equal((await paying).status, 200)
})

test('a channel has no room for a request while an earlier answer may still take it', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { wallet, spendFeed, settled, ask, holdBack, sign } = await sell(t)
  wallet.balance = { available: '0.000000' }
  // Not quite enough for two requests, which may cost $0.30 each.
  wallet.channelRoom = { ['a'.repeat(40)]: 599_999 }
  assert.equal((await ask('tx-1')).status, 200)
  const refused = async (payments: number) => assert.deepEqual([(await ask('tx-new')).status, settled.length], [503, payments])
  // The seller has not asked for its money yet.
  await refused(1)
  for (const spend of [
    // The buyer signs for more than the answer: room that the seller asked for, a router's fee, or a sum for no request in particular.
    { inputTokens: '0', outputTokens: '0' },
    { purpose: 'routing' },
    { requestId: null },
    // It signs for the answer of another seller, which it asked first.
    { sellerPeerId: 'b'.repeat(40) },
    // It signs for the answer at the moment when the gateway asks for the room.
    { at: Date.now() },
  ] as const) {
    sign(spend)
    await refused(1)
  }
  // The gateway learns what is signed before each sale.
  spendFeed.refresh = async () => { sign() }
  assert.equal((await ask('tx-2')).status, 200)
  // A request that has cost something, and is still being answered, may cost more: the buyer can try another seller.
  const answering = holdBack('buyer')
  const paying = ask('tx-3')
  const answer = await answering
  await refused(3)
  answer()
  assert.equal((await paying).status, 200)
  assert.equal((await ask('tx-4')).status, 200)
})

test('an open channel is not used, and maybe topped up, while another request counts on the credits', async (t) => {
  const { answers, wallet, served, settled, ask, holdBack } = await sell(t)
  const [first, second] = ['a', 'b'].map((peerId) => peerId.repeat(40)) as [string, string]
  answers.preview = (res) => json(res, 200, { ...PREVIEW, candidates: [first, second].map((peerId) => ({ ...PAID_SELLER, peerId })) })
  wallet.balance = { available: '1.000000' }
  wallet.channelRoom = { [second]: 990_000 }
  // It goes to the first seller, which has no channel yet.
  const settling = holdBack('settle')
  const paying = ask('tx-1')
  const settle = await settling
  assert.equal((await ask('tx-2')).status, 503)
  settle()
  assert.equal((await paying).status, 200)
  assert.deepEqual(decodePolicyHeader(String(served[0]!.headers['x-antseed-routing-policy'])), { allowedPeerIds: [first] })
  assert.equal((await ask('tx-2')).status, 200)
  assert.deepEqual(decodePolicyHeader(String(served[1]!.headers['x-antseed-routing-policy'])), { allowedPeerIds: [second] })
  assert.equal(settled.length, 2)
})

test('nobody pays while the buyer may ask other sellers than those that it can pay', async (t) => {
  const { probe, logged, settled, ask } = await sell(t)
  probe.unsupported = true
  assert.equal((await ask('tx-1')).status, 503)
  assert.match(logged.at(-1)!, /applies routing policies$/)
  assert.equal(settled.length, 0)
  probe.unsupported = false
  assert.equal((await ask('tx-1')).status, 200)
})

test('the key of the sales serves nobody else, so a request that arrives while one is paid for takes none of its credits', async (t) => {
  const { key, salesSecret, wallet, served, ask, holdBack } = await sell(t)
  // Enough for one channel.
  wallet.balance = { available: '1.000000' }
  const settling = holdBack('settle')
  const paying = ask('tx-1')
  const settle = await settling
  const asKey = { 'x-antseed-gateway-key': key.id, [GATEWAY_CONTROL_HEADER]: 'secret' }
  for (const headers of [{ authorization: `Bearer ${salesSecret}` }, asKey]) {
    for (const path of ['/v1/chat/completions', '/v1/messages', '/v1/responses']) {
      const { status, error } = await ask(null, {}, headers, path)
      assert.deepEqual([status, error.code], [403, 'key_sells_requests'])
    }
  }
  assert.equal(served.length, 0)
  settle()
  assert.equal((await paying).status, 200)
  assert.equal(served.length, 1)
})

test('no two requests count on the same credits', async (t) => {
  const { answers, wallet, settled, ask, holdBack } = await sell(t)
  const { settle } = answers
  const refused = async () => assert.deepEqual([(await ask('tx-new')).status, settled.length], [503, payments])
  let payments = 1
  // Two learn at the same moment that there is enough for one of them.
  let tell!: (balance: object) => void
  wallet.balance = new Promise((resolve) => { tell = resolve })
  const both = [ask('tx-1'), ask('tx-2')]
  await waitFor(() => wallet.reads === 2)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  tell({ available: '1.000000' })
  assert.deepEqual((await Promise.all(both)).map(({ status }) => status).sort(), [200, 503])
  // A channel for the first may have taken them, and the buyer still tell the balance from before it.
  await refused()
  t.mock.timers.tick(59_999)
  await refused()
  t.mock.timers.tick(1)
  // They are also taken while a request is paid for, and while it is answered.
  const settling = holdBack('settle')
  const third = ask('tx-3')
  const answerSettle = await settling
  payments = 2
  await refused()
  const serving = holdBack('buyer')
  answerSettle()
  const answerBuyer = await serving
  await refused()
  answerBuyer()
  assert.equal((await third).status, 200)
  t.mock.timers.tick(60_000)
  // A request that the buyer does not get takes none.
  answers.settle = (res) => json(res, 200, { success: false, errorReason: 'invalid_exact_canton_insufficient_funds' })
  assert.equal((await ask('tx-4')).status, 402)
  answers.settle = settle
  assert.equal((await ask('tx-4')).status, 200)
})

test('a restart does not free the credits that the last request may have taken', async (t) => {
  const { store, wallet, settled, ask, restart, sign } = await sell(t)
  wallet.balance = { available: '1.000000' }
  assert.equal((await ask('tx-1')).status, 200)
  const endAt = store.database.prepare('UPDATE gateway_requests SET finished_at = ?')
  // One that was still being answered has no end.
  for (const end of [Date.now(), null]) {
    endAt.run(end)
    await restart()
    assert.deepEqual([(await ask('tx-2')).status, settled.length], [503, 1])
  }
  // Its channel can pay for the next one once the buyer has signed for it.
  wallet.channelRoom = { ['a'.repeat(40)]: 599_999 }
  assert.equal((await ask('tx-2')).status, 503)
  sign()
  assert.equal((await ask('tx-2')).status, 200)
  wallet.channelRoom = {}
  endAt.run(Date.now() - 60_000)
  await restart()
  assert.equal((await ask('tx-3')).status, 200)
})

test('what the operator changes while a payment settles applies to its request, which can be sent again', async (t) => {
  // Room for four.
  const limits = { daily: 1_200_000, monthly: null, total: null }
  const { store, key, answers, served, settled, ask } = await sell(t, limits.daily)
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
    // Less than a request may cost.
    ['tx-1', { limits: { ...limits, daily: 299_999 } }],
    ['tx-2', { routingPolicy: { allowedModels: ['glm-5'] } }],
    ['tx-3', { expiresAt: Date.now() - 1 }],
  ] as Array<[string, Parameters<GatewayStore['updateKey']>[1]]>) {
    const { status, receipt } = await askWhile(() => store.updateKey(key.id, change), payment)
    assert.deepEqual([status, receipt], [503, receiptOf(payment)])
    store.updateKey(key.id, { limits, routingPolicy: null, expiresAt: null })
    assert.equal((await ask(payment)).status, 200)
  }
  // A key that may not spend any more only gets the answers of free sellers.
  assert.equal((await askWhile(() => store.updateKey(key.id, { limits: { ...limits, daily: 0 } }), 'tx-4')).status, 200)
  assert.deepEqual(served.map(({ headers }) => decodePolicyHeader(String(headers['x-antseed-routing-policy']))), [
    ...[1, 2, 3].map(() => ({ allowedPeerIds: ['a'.repeat(40)] })),
    { allowedPeerIds: ['a'.repeat(40)], ...FREE_ONLY_PRICE_CAPS },
  ])
  assert.equal((await askWhile(() => store.revokeKey(key.id), 'tx-5')).status, 503)
  assert.equal(served.length, 4)
  assert.equal(settled.length, 5)
})

test('a key that may not spend sells the answers of free sellers', async (t) => {
  const { store, capabilities, answers, wallet, logged, served, settled, ask } = await sell(t, 0)
  wallet.balance = { available: '0.000000' }
  // More than fit into a header.
  const peerIds = Array.from({ length: 500 }, (_, index) => String(index).padStart(40, '0'))
  answers.preview = (res) => json(res, 200, { ...PREVIEW, candidates: peerIds.map((peerId) => ({ ...FREE_SELLER, peerId })) })
  // An older buyer would pay other sellers too, so nobody pays for its answers.
  const known = capabilities.splice(0)
  assert.equal((await ask('tx-1')).status, 503)
  assert.equal(settled.length, 0)
  capabilities.push(...known)
  assert.equal((await ask('tx-1')).status, 200)
  assert.deepEqual(decodePolicyHeader(String(served[0]!.headers['x-antseed-routing-policy'])), { allowedPeerIds: peerIds.slice(0, 20), ...FREE_ONLY_PRICE_CAPS })
  const [{ tag }] = store.listRequests({}) as [RequestLogRow]
  assert.ok(logged.includes(`gateway sold a request: tag=${tag} payer=payer-of-tx-1 tx=update-of-tx-1`))
})

test('a gateway that listens on an IPv6 address sells too', { skip: !Object.values(networkInterfaces()).flat().some((entry) => entry?.address === '::1') }, async (t) => {
  for (const host of ['::1', '::']) {
    const { ask } = await sell(t, null, 50, host)
    assert.equal((await ask('tx-1')).status, 200, host)
  }
})

test('a gateway does not start to sell with a wrong file, or on an address where it could not reach itself', () => {
  const { dir, cleanup } = tempDataDir()
  const file = join(dir, 'x402-requests.json')
  const read = (change: object) => {
    writeFileSync(file, JSON.stringify({ ...FILE, ...change }))
    return readX402Requests(file)
  }
  try {
    assert.deepEqual(read({}).prices, { 'deepseek-v4-flash': 10_000, 'glm-5': 50_000 })
    for (const [change, reason] of [
      [{ network: 'eip155:8453' }, /x402-requests\.json.*network/s],
      [{ facilitator: 'facilitator.example.com' }, /facilitator/],
      [{ payTo: 'operator' }, /party.*payTo/s],
      [{ payto: 'operator::1220aa' }, /payto/],
      [{ maxInputBytes: 0 }, /maxInputBytes/],
      [{ maxOutputTokens: 0 }, /maxOutputTokens/],
      [{ prices: { 'glm-5': '1 cent' } }, /1 cent/],
      [{ prices: { 'glm-5': '0' } }, /prices/],
      ...['', ' ', ' glm-5', 'glm-5@seller'].map((name) => [{ prices: { [name]: '0.01' } }, /prices/]),
    ] as Array<[object, RegExp]>) assert.throws(() => read(change), reason)
    read({})
    for (const host of [undefined, '127.0.0.1', '::1', '0.0.0.0', '::']) assert.ok(x402RequestsConfig({ x402Requests: file, host }))
    for (const host of ['localhost', '192.168.1.5']) assert.throws(() => x402RequestsConfig({ x402Requests: file, host }), /needs --host 127\.0\.0\.1/)
    assert.equal(x402RequestsConfig({ host: '192.168.1.5' }), undefined)
  } finally {
    cleanup()
  }
})
