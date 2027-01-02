import assert from 'node:assert/strict'
import { lookup } from 'node:dns/promises'
import { once } from 'node:events'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import { writeFileSync } from 'node:fs'
import os, { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { sha256Hex } from '@antseed/fingerprints'
import { x402RequestsConfig } from '../cli/commands/gateway/shared.js'
import { GatewayAccounting } from './accounting.js'
import { tempDataDir, waitFor } from './console-api/test-support.js'
import { sendJson as json } from './request-http.js'
import { startGatewayRuntime } from './runtime.js'
import { GatewayServer } from './server.js'
import type { SpendFeedState } from './spend-feed.js'
import { GatewayStore } from './store.js'
import { X402Requests, readX402Requests } from './x402-requests.js'
import { decodeHeaderJson, encodeHeaderJson, type PaymentRequired, type SettlementResponse } from './x402.js'

const FILE = {
  keyId: 'key-1',
  facilitator: 'https://facilitator.example.com',
  payTo: 'operator::1220aa',
  prices: { 'deepseek-v4-flash': '0.01', 'glm-5': '9007199254.740991' },
  maxInputBytes: 4000,
  maxOutputTokens: 500,
}
const USDCX = { id: 'USDCx', admin: 'decentralized-usdc-interchain-rep::12208115f1e168dd7e792320be9c4ca720c751a02a3053c7606e1c1cd3dad9bf60ef' }
const FEE = { feePayer: 'facilitator::1220cc', synchronizerId: 'global-domain::1220dd' }
const NO_LIMITS = { daily: null, monthly: null, total: null }
const LIMITS = { ...NO_LIMITS, daily: 1_000_000_000 }
const DAY_MS = 24 * 60 * 60 * 1000
/** A payment is named after its payer: `alice-1`. */
const payerOf = (payment: string) => payment.split('-')[0]!
/** What its payer signs: the stubs find its name where a facilitator finds the transaction. */
const payloadOf = (payment: string) => ({ preparedTransaction: payment.padEnd(12 * 1024), preparedTxHash: sha256Hex(payment), signature: `signature-of-${payment}` })
const paymentIn = (body: string): string => JSON.parse(body).paymentPayload.payload.preparedTransaction.trim()
const receiptOf = (payment: string) => ({ success: true, transaction: `update-of-${payment}`, network: 'canton:mainnet', payer: payerOf(payment) })
/** One of the requests that the same payer can make: another number, another request. */
const request = (maxTokens: number) => ({ max_tokens: maxTokens })

type Answer = (res: http.ServerResponse, req: http.IncomingMessage, body: string) => unknown

/** A gateway that sells `FILE`, in front of a buyer and a facilitator whose answers a test can replace. */
async function sell(t: TestContext, { shutdownDrainMs = 50, listenHost = '127.0.0.1' } = {}) {
  const { dir, store, cleanup } = tempDataDir()
  const { key, secret: salesSecret } = store.createKey({ label: 'Sold requests', buyerIdentity: 'team-a', limits: LIMITS, expiresAt: null })
  const { secret } = store.createKey({ label: 'Other requests', buyerIdentity: 'team-b', limits: NO_LIMITS, expiresAt: null })
  const paid = new Set<string>()
  const answers: Record<'buyer' | 'supported' | 'verify' | 'settle', Answer> = {
    buyer: (res) => json(res, 200, { id: served.length, choices: [{ message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' }] }),
    supported: (res) => json(res, 200, { kinds: [
      { scheme: 'exact', network: 'canton:testnet', extra: { feePayer: 'tester::1220ff', synchronizerId: 'test-domain::1220ff' } },
      { scheme: 'upto', network: 'canton:mainnet' },
      { scheme: 'exact', network: 'canton:mainnet', extra: { ...FEE, carriages: ['inline'] } },
    ] }),
    verify: (res, _req, body) => json(res, 200, { isValid: true, payer: payerOf(paymentIn(body)) }),
    // Like the Canton ledger, it settles a payment once.
    settle: (res, _req, body) => {
      const payment = paymentIn(body)
      json(res, 200, paid.has(payment) ? { ...receiptOf(payment), success: false, errorReason: 'invalid_exact_canton_payment_already_settled' } : receiptOf(payment))
      paid.add(payment)
    },
  }
  const logged: string[] = []
  const served: Array<{ path: string; headers: http.IncomingHttpHeaders; body: string }> = []
  const settled: Array<{ paymentPayload: object; paymentRequirements: object }> = []
  const spendFeed: { state: SpendFeedState } = { state: 'reporting' }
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
    served.push({ path: req.url!, headers: req.headers, body })
    answers.buyer(res, req, body)
  })
  const facilitator = await listen((res, req, body) => {
    const step = req.url!.split('/').at(-1) as 'supported' | 'verify' | 'settle'
    if (step === 'settle') settled.push(JSON.parse(body))
    answers[step](res, req, body)
  })
  const facilitatorUrl = `http://127.0.0.1:${portOf(facilitator)}`
  const file = join(dir, 'x402-requests.json')
  // As the gateway looks it up to listen on it.
  const { address: host } = await lookup(listenHost)
  let port = 0
  const start = async (change: object) => {
    writeFileSync(file, JSON.stringify({ ...FILE, keyId: key.id, facilitator: facilitatorUrl, ...change }))
    const store = new GatewayStore(dir)
    const accounting = new GatewayAccounting(store, { holdUsdc: 300_000 })
    const gateway = new GatewayServer({
      store,
      accounting,
      listenHost,
      buyerPort: portOf(buyer),
      identityAddress: async () => null,
      controlSecret: 'secret',
      spendFeedState: () => spendFeed.state,
      refreshSpendFeed: async () => {},
      x402Requests: new X402Requests(readX402Requests(file), store),
      shutdownDrainMs,
      onLog: (message) => logged.push(message),
    })
    port = await gateway.start()
    return async () => {
      await gateway.stop()
      accounting.dispose()
      store.close()
    }
  }
  let stop = await start({})
  const restart = async (change: object = {}) => {
    await stop()
    stop = await start(change)
  }
  /** Starts another gateway on the same data folder, as when one is replaced while it finishes. */
  const startAnother = async () => {
    const stopFirst = stop
    const stopSecond = await start({})
    stop = async () => {
      await stopSecond()
      await stopFirst()
    }
  }
  t.after(async () => {
    // While a test has them mocked, the gateway would never stop, and a failing test would hang.
    t.mock.timers.reset()
    await stop()
    for (const server of [buyer, facilitator]) server.closeAllConnections()
    await Promise.all([buyer, facilitator].map((server) => new Promise((resolve) => server.close(resolve))))
    cleanup()
  })
  /** Sends a request without a key, with a PAYMENT-SIGNATURE of over 16 KiB if it names a payment. */
  const open = (payment: string | null, body: object | string | Buffer = {}, headers: http.OutgoingHttpHeaders = {}, path = '/v1/chat/completions?beta=true'): http.ClientRequest => {
    const signature = payment && encodeHeaderJson({ x402Version: 2, payload: payloadOf(payment) })
    const req = http.request({ host, port, path, method: 'POST', headers: { 'content-type': 'application/json', ...(signature ? { 'payment-signature': signature } : {}), ...headers } })
    if (body instanceof Readable) body.pipe(req)
    else req.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify({ model: 'deepseek-v4-flash', messages: [{ role: 'user', content: 'Hello' }], max_tokens: 500, ...body }))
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
  return { store, key, salesSecret, secret, facilitatorUrl, paid, answers, logged, served, settled, spendFeed, restart, startAnother, open, ask, holdBack }
}

test('a request without an API key is answered, and the answer is sent once its payment on Canton has settled', async (t) => {
  const { store, key, salesSecret, secret, answers, logged, served, settled, ask, holdBack } = await sell(t)
  const { verify } = answers
  const asked = await ask(null)
  assert.equal(asked.status, 402)
  assert.equal(asked.headers['x-should-retry'], undefined)
  assert.match(asked.required!.resource.url, /^http:.*\/v1\/chat\/completions$/)
  const { memo } = asked.required!.accepts[0]!.extra
  assert.match(String(memo), /^[0-9a-f]{16}$/)
  assert.deepEqual(asked.required!.accepts, [{
    scheme: 'exact',
    network: 'canton:mainnet',
    amount: '100000000',
    asset: 'USDCx',
    payTo: FILE.payTo,
    maxTimeoutSeconds: 300,
    extra: { assetTransferMethod: 'transfer-factory', ...FEE, instrumentId: USDCX, executeBeforeSeconds: 300, memo },
  }])
  // More digits than a number has.
  assert.equal((await ask(null, { model: 'glm-5' })).required!.accepts[0]!.amount, '90071992547409910000')
  assert.equal((await ask(null, {}, { 'payment-signature': 'not a payment' })).required!.error, 'invalid_payload')
  for (const [status, answer, error] of [
    [200, { isValid: false, invalidReason: 'invalid_exact_canton_signature' }, 'invalid_exact_canton_signature'],
    [400, { error: 'paymentPayload.accepted is required' }, 'invalid_payload'],
  ] as const) {
    answers.verify = (res) => json(res, status, answer)
    assert.equal((await ask('alice-1')).required!.error, error)
  }
  answers.verify = verify
  assert.equal(served.length, 0)

  const answering = holdBack('buyer')
  const settling = holdBack('settle')
  const asking = ask('alice-1')
  const answer = await answering
  assert.equal(settled.length, 0)
  answer()
  const settle = await settling
  assert.deepEqual(settled[0], { x402Version: 2, paymentPayload: { x402Version: 2, payload: payloadOf('alice-1') }, paymentRequirements: asked.required!.accepts[0] })
  // A normal request with the key of the sales takes nothing from a sale whose payment is settling.
  assert.equal((await ask(null, {}, { authorization: `Bearer ${salesSecret}` })).status, 200)
  settle()
  const paid = await asking
  assert.deepEqual([paid.status, paid.answer.choices[0].message.content, paid.receipt], [200, 'Hello', receiptOf('alice-1')])
  // An SDK that tried again by itself would sign another payment.
  assert.equal(paid.headers['x-should-retry'], 'false')
  assert.ok(logged.includes('gateway sold a request: payer=alice tx=update-of-alice-1'))
  // The operator finds who asked in the log of the key.
  assert.deepEqual(store.listRequests({ q: 'alice' }).map(({ keyId, model, status }) => [keyId, model, status]), [[key.id, 'deepseek-v4-flash', 200]])

  // A request with a key needs no payment. One with a wrong key is still refused, and so is any other without one.
  assert.equal((await ask(null, {}, { authorization: `Bearer ${secret}` })).status, 200)
  assert.equal((await ask('alice-2', {}, { authorization: 'Bearer wrong' })).status, 401)
  assert.equal((await ask('alice-2', {}, {}, '/v1/messages')).status, 401)
  assert.equal(settled.length, 1)
})

test('a seller gets only what was checked, and the client nothing about the seller', async (t) => {
  const { answers, served, ask } = await sell(t)
  answers.buyer = (res) => res.writeHead(200, { 'content-type': 'application/json', 'x-antseed-peer-id': 'a'.repeat(40) }).end('{"choices":[{"message":{"content":"Hello"},"finish_reason":"stop"}]}')
  const twice = '{"model":"deepseek-v4-flash","messages":[{"role":"user","content":"Hello"}],"max_tokens":100000,"max_tokens":5}'
  const { status, headers } = await ask('alice-1', twice, { 'content-type': 'text/json', 'content-encoding': 'gzip', accept: 'text/event-stream', originator: 'codex' })
  assert.equal(status, 200)
  assert.deepEqual(Object.keys(headers).filter((name) => name.startsWith('x-antseed-')), [])
  assert.equal(served[0]!.path, '/v1/chat/completions')
  assert.equal(served[0]!.body, twice.replace('"max_tokens":100000,', ''))
  assert.equal(served[0]!.headers['content-type'], 'application/json')
  for (const name of ['content-encoding', 'accept', 'originator', 'payment-signature', 'x-antseed-end-user']) assert.equal(served[0]!.headers[name], undefined)
})

test('a request that can cost more than its price, or that no seller would answer, is not sold', async (t) => {
  const { served, ask } = await sell(t)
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
    const { status, error } = await ask('alice-1', body, headers)
    assert.deepEqual([status, error.code], [400, 'request_not_sold'])
  }
  // One wrong message is enough: a check of all of them would keep other clients waiting, for a large answer.
  assert.equal((await ask('alice-1', { messages: Array(1000).fill({}) })).error.message.match(/messages: \d+: role/g)!.length, 1)
  const fields = Object.fromEntries(Array.from({ length: 250 }, (_, index) => [`field${index}`, 1]))
  assert.ok((await ask('alice-1', fields)).error.message.length < 1100)
  assert.equal((await ask('alice-1', { messages: [{ role: 'user', content: 'x'.repeat(4000) }] })).status, 413)
  assert.equal(served.length, 0)
  assert.equal((await ask('alice-1', { stream: false })).status, 200)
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

test('nobody pays for a request that gets no answer, and only the operator learns why', async (t) => {
  const { store, key, answers, logged, served, settled, spendFeed, ask, holdBack } = await sell(t)
  const { buyer, verify } = answers
  const refused = async (reason: RegExp) => {
    const { status, error, receipt } = await ask('alice-1')
    assert.deepEqual([status, error.code, receipt], [503, 'request_failed', null])
    assert.match(logged.at(-1)!, reason)
  }
  // One payer could leave any number of answers unpaid if the facilitator did not say who pays.
  for (const [answer, reason] of [
    [(res) => res.destroy(), /Facilitator \/verify gave no answer: /],
    [(res) => json(res, 404, { error: 'not found' }), /Facilitator \/verify answered 404: no outcome$/],
    [(res) => json(res, 429, { isValid: false }), /Facilitator \/verify answered 429: no outcome$/],
    [(res) => json(res, 503, { isValid: false }), /Facilitator \/verify answered 503: no outcome$/],
    [(res) => json(res, 200, { isValid: true }), /names no payer$/],
  ] as Array<[Answer, RegExp]>) {
    answers.verify = answer
    await refused(reason)
  }
  // One that gives no answer at all is not waited for.
  const { timeout } = AbortSignal
  const limit = t.mock.method(AbortSignal, 'timeout', () => timeout(50))
  answers.verify = () => {}
  await refused(/Facilitator \/verify gave no answer: The operation was aborted due to timeout$/)
  limit.mock.restore()
  answers.verify = verify
  // What applies to the key of the sales applies to a sold request.
  assert.equal((await ask('bob-1')).status, 200)
  // A limit of its owner will do.
  store.updateKey(key.id, { limits: NO_LIMITS, ownerLimits: LIMITS })
  assert.equal((await ask(null)).status, 402)
  store.updateKey(key.id, { limits: LIMITS, ownerLimits: NO_LIMITS })
  const owner = store.createOwner({ label: 'Owner', email: null })
  store.setMemberStatus(owner.id, 'disabled')
  const unusable = /the key that requests are sold with is not active, or has no spend limit$/
  for (const [change, reason] of [
    [{ limits: { ...NO_LIMITS, daily: 1 } }, /daily spend limit/],
    [{ limits: NO_LIMITS }, unusable],
    [{ routingPolicy: { allowedModels: ['glm-5'] } }, /not allowed/],
    [{ expiresAt: Date.now() - 1 }, unusable],
    [{ ownerMemberId: owner.id }, unusable],
  ] as Array<[Parameters<GatewayStore['updateKey']>[1], RegExp]>) {
    store.updateKey(key.id, change)
    await refused(reason)
    // Without a usable key, the client is not asked to sign a payment either.
    assert.equal((await ask(null)).status, reason === unusable ? 503 : 402)
    store.updateKey(key.id, { limits: LIMITS, routingPolicy: null, expiresAt: null, ownerMemberId: null })
  }
  spendFeed.state = 'unauthorized'
  await refused(/control secret/)
  spendFeed.state = 'reporting'
  assert.equal(served.length, 1)

  // The buyer goes away before it answers, or in the middle of its answer. A provider can fail with status 200, also when a part of its answer is there.
  const error = { message: 'The provider failed' }
  const choice = { message: { role: 'assistant', content: 'Hel' }, finish_reason: 'stop' }
  for (const answer of [
    (res) => res.destroy(),
    (res) => res.writeHead(200, { 'content-type': 'application/json' }).write('{', () => res.destroy()),
    (res) => json(res, 500, { choices: [choice] }),
    ...[
      { error },
      { error, choices: [choice] },
      { choices: [] },
      { choices: [{}] },
      { choices: [{ ...choice, error }] },
      // It broke off, or doesn't say why it ended.
      ...[undefined, null, '', 'error', 'abort', 'aborted', 'insufficient_system_resource', 'network_error'].map((finish_reason) => ({ choices: [{ ...choice, finish_reason }] })),
      { choices: [{ ...choice, message: {} }] },
      // A client reads text here.
      ...[{ text: 'Hel' }, [{ type: 'text', text: 'Hel' }], 5, false].map((content) => ({ choices: [{ ...choice, message: { content } }] })),
      { choices: [{ text: 'Hel', finish_reason: 'stop' }] },
      // Longer than anything that is sold.
      { choices: [{ ...choice, message: { content: 'x'.repeat(5_000_000) } }] },
    ].map((body): Answer => (res) => json(res, 200, body)),
  ] as Answer[]) {
    answers.buyer = answer
    await refused(/^gateway did not answer a sold request: payer=alice /)
  }
  assert.match(logged.at(-1)!, /longer than 4194304 bytes$/)
  // Answers take up a gigabyte at most.
  answers.buyer = buyer
  assert.equal(store.soldAnswerBytes(), '{"id":1,"choices":[{"message":{"role":"assistant","content":"Hello"},"finish_reason":"stop"}]}'.length)
  let room = 4 * 1024 * 1024
  const bytes = t.mock.method(GatewayStore.prototype, 'soldAnswerBytes', () => 1024 ** 3 - room)
  const held = holdBack('buyer')
  const last = ask('carol-1')
  const answerLast = await held
  // One that a seller still works on can take up all that is left.
  room += 4 * 1024 * 1024 - 1
  await refused(/there is no room for another answer in 1073741824 bytes$/)
  answerLast()
  assert.equal((await last).status, 200)
  bytes.mock.restore()
  // An answer that cannot be kept could not be sent again.
  store.database.exec("CREATE TRIGGER full BEFORE INSERT ON sold_answers BEGIN SELECT RAISE(ABORT, 'disk full'); END")
  await refused(/disk full$/)
  store.database.exec('DROP TRIGGER full')
  store.revokeKey(key.id)
  await refused(unusable)
  assert.equal((await ask(null)).status, 503)
  assert.equal(settled.length, 2)
})

test('an empty message is an answer', async (t) => {
  const { answers, ask } = await sell(t)
  // Some providers leave out the content when the model used all of its tokens to reason, and some have their own word for its end.
  for (const [index, [content, finish_reason]] of [['', 'stop'], [null, 'stop'], [undefined, 'length'], ['', 'eos']].entries()) {
    answers.buyer = (res) => json(res, 200, { choices: [{ message: { role: 'assistant', content }, finish_reason }] })
    assert.equal((await ask(`alice-${index}`)).status, 200)
  }
})

test('a client learns what to change in its request, and only the operator why another one failed', async (t) => {
  const { answers, logged, settled, ask } = await sell(t)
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
    const failed = await ask('alice-1')
    if (told) assert.deepEqual([failed.status, failed.error], [status, { code: 'refused', message, type: 'invalid_request_error' }])
    else {
      assert.deepEqual([failed.status, failed.error.code], [503, 'request_failed'])
      assert.ok(!failed.error.message.includes(message))
      assert.ok(logged.at(-1)!.endsWith(message.replace('\n', ' ')))
    }
  }
  // A page of a proxy in front of a seller, or nothing.
  for (const [page, message] of [[`<h1>Too\nlarge</h1>${'x'.repeat(1000)}`, `<h1>Too large</h1>${'x'.repeat(482)}`], ['', 'The request was refused']]) {
    answers.buyer = (res) => res.writeHead(413, { 'content-type': 'text/html', 'x-antseed-fault-attribution': 'peer' }).end(page)
    const { status, headers, error } = await ask('alice-1')
    assert.deepEqual([status, headers['content-type'], error], [413, 'application/json', { code: 'http_413', message, type: 'invalid_request_error' }])
  }
  assert.equal(settled.length, 0)
})

test('an answer that is not paid for is not sent, and waits a day for another payment of its payer', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { answers, logged, served, restart, ask } = await sell(t)
  const { settle } = answers
  const refuse: Answer = (res) => json(res, 200, { success: false, errorReason: 'invalid_exact_canton_insufficient_funds', transaction: '' })
  const askInVain = async (payment: string, body: object = {}) => {
    answers.settle = refuse
    const { status, required, receipt, answer } = await ask(payment, body)
    answers.settle = settle
    assert.deepEqual([status, required!.error, receipt!.success, answer.choices], [402, 'invalid_exact_canton_insufficient_funds', false, undefined])
  }
  await askInVain('alice-1')
  assert.equal(logged.at(-1), 'gateway got no payment for an answer: payer=alice invalid_exact_canton_insufficient_funds')
  // It is not for others, and not for another request.
  assert.equal((await ask('bob-1')).answer.id, 2)
  assert.equal((await ask('alice-2', request(5))).answer.id, 3)
  await restart()
  const { status, answer, receipt } = await ask('alice-3')
  assert.deepEqual([status, answer.id, receipt], [200, 1, receiptOf('alice-3')])
  // It is sold now.
  assert.equal((await ask('alice-4')).answer.id, 4)

  for (const [payment, wait, id] of [['alice-5', DAY_MS, 5], ['alice-6', DAY_MS + 1, 7]] as const) {
    await askInVain(payment)
    t.mock.timers.tick(wait)
    assert.equal((await ask(payment)).answer.id, id)
  }
  assert.equal(served.length, 7)

  // They count as unpaid for as long.
  for (const index of [2, 3, 4, 5]) await askInVain(`bob-${index}`, request(index))
  t.mock.timers.tick(DAY_MS)
  assert.equal((await ask('bob-6')).status, 429)
  t.mock.timers.tick(1)
  assert.equal((await ask('bob-6')).status, 200)

  // The log has one line for it, whatever the facilitator says.
  answers.settle = (res) => json(res, 400, { success: false, errorReason: 'first\nsecond', transaction: '' })
  assert.equal((await ask('carol-1')).status, 402)
  assert.equal(logged.at(-1), 'gateway got no payment for an answer: payer=carol first second')
})

test('an answer is sold only under the file and routing policy that it was made under', async (t) => {
  const { store, key, answers, logged, served, settled, restart, ask } = await sell(t)
  const { settle } = answers
  const refuse: Answer = (res) => json(res, 200, { success: false, errorReason: 'invalid_exact_canton_insufficient_funds', transaction: '' })
  answers.settle = refuse
  for (const index of [1, 2, 3, 4]) assert.equal((await ask(`alice-${index}`, request(index))).status, 402)
  // Nobody knows whether this one settled.
  answers.settle = (res) => res.destroy()
  assert.equal((await ask('bob-1')).status, 503)
  answers.settle = settle
  store.updateKey(key.id, { routingPolicy: { allowedModels: ['glm-5'] } })
  assert.equal((await ask('alice-5', request(1))).status, 503)
  assert.match(logged.at(-1)!, /not allowed/)
  store.updateKey(key.id, { routingPolicy: null, expiresAt: 1 })
  assert.equal((await ask('alice-5', request(1))).status, 503)
  assert.match(logged.at(-1)!, /not active/)
  assert.deepEqual([served.length, settled.length], [5, 5])
  // A payment that was sent before is no new sale.
  assert.equal((await ask('bob-1')).answer.id, 5)
  // The four that wait are not for sale now, so they do not keep their payer from another one.
  store.updateKey(key.id, { routingPolicy: { allowedModels: ['glm-5', 'deepseek-v4-flash'] }, expiresAt: null })
  assert.equal((await ask('alice-5', request(1))).answer.id, 6)
  store.updateKey(key.id, { routingPolicy: null })
  await restart({ maxOutputTokens: 1999 })
  assert.equal((await ask('alice-6', request(1))).answer.id, 7)
  await restart()
  assert.equal((await ask('alice-7', request(1))).answer.id, 1)
  assert.equal(served.length, 7)
  // The policy or the key changes while a seller works on the answer.
  const { buyer } = answers
  for (const change of [{ routingPolicy: { allowedModels: ['deepseek-v4-flash'] } }, { limits: NO_LIMITS }]) {
    const sent = settled.length
    answers.buyer = (...args) => {
      store.updateKey(key.id, change)
      return buyer(...args)
    }
    assert.equal((await ask('carol-1', request(9))).status, 503)
    assert.equal(settled.length, sent)
    answers.buyer = buyer
    store.updateKey(key.id, { limits: LIMITS })
  }
  assert.equal((await ask('carol-1', request(9))).answer.id, 9)
})

test('a payment with an unknown outcome is answered 503, never 402', async (t) => {
  const { facilitatorUrl, paid, answers, logged, served, restart, ask } = await sell(t)
  const { settle } = answers
  const unknown = async (payment: string) => {
    const { status, error } = await ask(payment)
    assert.deepEqual([status, error.code], [503, 'request_failed'])
  }
  const refusal = { success: false, errorReason: 'invalid_exact_canton_insufficient_funds' }
  const lost: Answer[] = [
    (res) => json(res, 200, { success: false, errorReason: 'settlement_pending' }),
    (res) => json(res, 200, { success: false, errorReason: 'unexpected_settle_error' }),
    (res) => json(res, 200, { success: false, errorReason: 'unexpected_canton_ledger_error' }),
    (res) => json(res, 200, { success: false, errorReason: null }),
    (res) => json(res, 200, { success: true, transaction: '' }),
    (res) => json(res, 400, { errorReason: 'rate_limited' }),
    (res) => json(res, 429, refusal),
    (res) => json(res, 500, refusal),
    (res) => res.destroy(),
  ]
  for (const [index, answer] of lost.entries()) {
    const payment = `payer${index}-1`
    // It settles all the same.
    paid.add(payment)
    answers.settle = answer
    await unknown(payment)
    // The ledger refuses a payment that it has executed, and a facilitator need not know why.
    answers.settle = (res) => json(res, 200, { success: false, errorReason: 'invalid_exact_canton_execute_failed', transaction: 'failed-update' })
    await unknown(payment)
  }
  // One that knows need not name the transaction. Then the receipt doesn't either, also when the client asks again.
  answers.settle = (res) => json(res, 200, { success: false, errorReason: 'invalid_exact_canton_payment_already_settled' })
  for (const [index, sold] of [[0, 'sold a request'], [1, 'sold a request'], [0, 'sent the answer to a sold request again']] as const) {
    const { status, answer, receipt } = await ask(`payer${index}-1`)
    assert.deepEqual([status, answer.id, receipt], [200, index + 1, { ...receiptOf(`payer${index}-1`), transaction: '' }])
    assert.equal(logged.at(-1), `gateway ${sold}: payer=payer${index} tx=unknown`)
  }
  lost.splice(0, 2)

  // By now a payment would not pass a check, and new ones cost more and go to another facilitator.
  answers.verify = (res) => json(res, 200, { isValid: false, invalidReason: 'invalid_exact_canton_expired' })
  await restart({ prices: { 'deepseek-v4-flash': '0.02' }, facilitator: `${facilitatorUrl}/another` })
  answers.settle = (res, req, body) => {
    assert.deepEqual([req.url, JSON.parse(body).paymentRequirements.amount], ['/settle', '100000000'])
    settle(res, req, body)
  }
  for (const index of lost.keys()) {
    const payment = `payer${index + 2}-1`
    assert.equal((await ask(payment, request(5))).required!.error, 'duplicate_settlement')
    const { status, answer, receipt } = await ask(payment)
    assert.deepEqual([status, answer.id, receipt], [200, index + 3, receiptOf(payment)])
  }
  assert.equal(served.length, lost.length + 2)
})

test('a signed payment goes nowhere else than to the facilitator in the file', async (t) => {
  const { answers, logged, ask } = await sell(t)
  for (const step of ['verify', 'settle'] as const) {
    const answer = answers[step]
    const asked: string[] = []
    answers[step] = (res, req, body) => {
      asked.push(req.url!)
      if (req.url === `/${step}`) res.writeHead(307, { location: `/elsewhere/${step}` }).end()
      else answer(res, req, body)
    }
    assert.equal((await ask('alice-1')).status, 503)
    assert.deepEqual(asked, [`/${step}`])
    assert.match(logged.at(-1)!, new RegExp(`Facilitator /${step} answered 307 without a JSON body$`))
    answers[step] = answer
  }
  assert.equal((await ask('alice-1')).status, 200)
})

test('an answer is sold once, also when nobody knows whether its payment settled', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { store, key, paid, answers, served, ask } = await sell(t)
  const { settle } = answers
  answers.settle = (res) => res.destroy()
  for (const index of [1, 2, 3, 4]) assert.equal((await ask(`alice-${index}`)).status, 503)
  answers.settle = settle
  // They count as unpaid for as long as their payments can still settle, also once answers are for sale under another routing policy.
  store.updateKey(key.id, { routingPolicy: { allowedModels: ['glm-5', 'deepseek-v4-flash'] } })
  t.mock.timers.tick(10 * 60 * 1000)
  assert.equal((await ask('alice-5')).status, 429)
  t.mock.timers.tick(1)
  store.updateKey(key.id, { routingPolicy: null })
  assert.equal((await ask('alice-5')).answer.id, 5)
  // The first payment had settled after all. Each of the two has bought an answer of its own.
  paid.add('alice-1')
  const { status, answer, receipt } = await ask('alice-1')
  assert.deepEqual([status, answer.id, receipt], [200, 1, receiptOf('alice-1')])
  assert.deepEqual(store.database.prepare('SELECT id, transaction_id FROM sold_answers WHERE transaction_id IS NOT NULL ORDER BY id').raw().all(), [[1, 'update-of-alice-1'], [5, 'update-of-alice-5']])
  assert.equal(served.length, 5)
})

test('a payment that two gateways send at once buys its answer, also when one of them is refused', async (t) => {
  const { answers, logged, served, startAnother, open, ask, holdBack } = await sell(t)
  const { settle } = answers
  answers.settle = (res) => json(res, 200, { ...receiptOf('alice-1'), success: false, errorReason: 'invalid_exact_canton_payment_already_settled' })
  const refusing = holdBack('settle')
  const leaving = open('alice-1').on('error', () => {})
  const refuse = await refusing
  // The client loses its connection, and sends the same request to the gateway that replaces this one.
  leaving.destroy()
  await startAnother()
  answers.settle = settle
  const settling = holdBack('settle')
  const asking = ask('alice-1')
  const accept = await settling
  refuse()
  await waitFor(() => logged.some((line) => line.endsWith('invalid_exact_canton_payment_already_settled')))
  accept()
  const { status, answer, receipt } = await asking
  assert.deepEqual([status, answer.id, receipt], [200, 1, receiptOf('alice-1')])
  // Another payment buys another answer.
  assert.equal((await ask('alice-2')).answer.id, 2)
  assert.equal(served.length, 2)
})

test('one ledger transaction buys one answer, whatever header it comes in', async (t) => {
  const { store, facilitatorUrl, paid, answers, served, ask, holdBack } = await sell(t)
  const { settle } = answers
  const askWith = (payload?: object, envelope: object = {}) => ask(null, {}, { 'payment-signature': encodeHeaderJson({ payload, ...envelope }) })
  const paidFor = await ask('alice-1')
  assert.equal(paidFor.status, 200)
  assert.equal((await ask('alice-1', request(5))).required!.error, 'duplicate_settlement')
  // It is what the payer signed. The rest of the header, and how all of it is written, can change.
  const signed = payloadOf('alice-1')
  for (const [payload, envelope] of [
    [Object.fromEntries(Object.entries(signed).reverse()), { x402Version: 3 }],
    [{ ...signed, preparedTxHash: signed.preparedTxHash.toUpperCase() }],
    [{ ...signed, preparedTxHash: `1220${signed.preparedTxHash}` }],
  ]) {
    const { status, answer, receipt } = await askWith(payload, envelope)
    assert.deepEqual([status, answer, receipt], [200, paidFor.answer, receiptOf('alice-1')])
  }
  // Who knows only its hash doesn't get the answer.
  assert.equal((await askWith({ ...signed, signature: 'signature-of-mallory' })).required!.error, 'duplicate_settlement')
  for (const change of [{ preparedTxHash: signed.preparedTxHash.slice(1) }, { preparedTxHash: `1221${signed.preparedTxHash}` }, { preparedTxHash: undefined }, { signature: undefined }]) {
    assert.equal((await askWith({ ...signed, ...change })).required!.error, 'invalid_payload')
  }
  assert.equal((await askWith()).required!.error, 'invalid_payload')
  assert.equal(served.length, 1)
  // Not even when the facilitator names the transaction for another payment.
  answers.settle = (res) => json(res, 200, receiptOf('alice-1'))
  const { status, required, receipt, answer } = await ask('alice-2')
  assert.deepEqual([status, required!.error, receipt!.success, answer.choices], [402, 'duplicate_settlement', false, undefined])
  answers.settle = settle
  // One that bought something elsewhere buys nothing here.
  paid.add('bob-1')
  for (let tries = 0; tries < 2; tries += 1) assert.equal((await ask('bob-1')).required?.error, 'invalid_exact_canton_payment_already_settled')
  // Nor do two requests at once share a payment.
  const checking = holdBack('verify')
  const first = ask('carol-1')
  const pass = await checking
  for (let tries = 0; tries < 2; tries += 1) assert.equal((await askWith(payloadOf('carol-1'), { x402Version: 3 })).status, 503)
  pass()
  assert.equal((await first).status, 200)
  // Nor do two payments share an answer, or two answers a payment, whichever gateway process sends them.
  const [requirements] = (await ask(null)).required!.accepts
  const insertAnswer = (payer: string) => store.insertUnpaidAnswer(payer, 'request', 'terms', Buffer.from('{}'))
  const startPayment = (paymentId: string, answerId: number) => store.startAnswerPayment({ answerId, termsHash: 'terms', paymentId, signature: 'signature', maxInputBytes: 2, facilitator: facilitatorUrl, requirements: requirements! })
  const answerId = insertAnswer('dave')
  startPayment('dave-1', answerId)
  assert.throws(() => startPayment('dave-2', answerId), /another payment buys this answer/)
  assert.throws(() => startPayment('dave-1', insertAnswer('dave')), /UNIQUE constraint failed: sold_answers.payment_id/)
  // A payment that has settled stays, also when the ledger refuses it once more, and so does the name of its transaction.
  store.settleAnswerPayment('dave-1', 'update-of-dave-1')
  store.settleAnswerPayment('dave-1', '')
  store.cancelAnswerPayment('dave-1')
  assert.equal(store.getSoldRequest('dave-1')!.transaction, 'update-of-dave-1')
  // A payment is not sent once another gateway has freed its answer.
  startPayment('erin-1', insertAnswer('erin'))
  store.incrementAnswerPaymentAttempts('erin-1')
  assert.equal(store.cancelAnswerPayment('erin-1'), true)
  assert.throws(() => store.incrementAnswerPaymentAttempts('erin-1'), /buys no answer any more/)
})

test('a payment is for one gateway: another one that sells for the same party gives nothing for it', async (t) => {
  const [first, second] = [await sell(t), await sell(t)]
  await second.restart({ facilitator: first.facilitatorUrl })
  const memoOf = async ({ ask }: typeof first) => (await ask(null)).required!.accepts[0]!.extra['memo']
  // The client has signed this one, and the facilitator compares it.
  const memo = await memoOf(first)
  first.answers.verify = (res, _req, body) => json(res, 200, JSON.parse(body).paymentRequirements.extra.memo === memo
    ? { isValid: true, payer: 'alice' }
    : { isValid: false, invalidReason: 'invalid_exact_canton_memo_mismatch' })
  const { settle } = first.answers
  // The payment doesn't even reach the facilitator, which the first gateway can't know.
  first.answers.settle = (res) => res.destroy()
  assert.equal((await first.ask('alice-1')).status, 503)
  first.answers.settle = settle
  assert.equal((await second.ask('alice-1')).required!.error, 'invalid_exact_canton_memo_mismatch')
  const { status, answer, receipt } = await first.ask('alice-1')
  assert.deepEqual([status, answer.id, receipt], [200, 1, receiptOf('alice-1')])
  assert.equal(second.served.length, 0)
  // It is the same after a restart, but not on another computer, where a copy of the data folder can be.
  await first.restart()
  assert.equal(await memoOf(first), memo)
  t.mock.method(os, 'hostname', () => 'another-computer')
  await first.restart()
  assert.notEqual(await memoOf(first), memo)
})

test('an answer is kept for a day after its payment has settled, so that a client that lost it gets it again', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { store, paid, answers, logged, served, settled, restart, ask } = await sell(t)
  const { supported, settle } = answers
  const question = { messages: [{ role: 'user', content: 'Between us' }] }
  answers.settle = (res) => json(res, 200, { success: false, errorReason: 'invalid_exact_canton_insufficient_funds', transaction: '' })
  assert.equal((await ask('alice-0', question)).status, 402)
  t.mock.timers.tick(DAY_MS)
  // It settles, but the gateway learns that a day later.
  answers.settle = (res) => { paid.add('alice-1'); res.destroy() }
  assert.equal((await ask('alice-1', question)).status, 503)
  answers.settle = settle
  t.mock.timers.tick(DAY_MS)
  const { answer } = await ask('alice-1', question)
  store.insertUnpaidAnswer('bob', 'request', 'terms', Buffer.from('{}'))
  const row = store.database.prepare('SELECT * FROM sold_answers').get() as object
  assert.ok(!Object.values(row).some((value) => String(value).includes('Between us')))

  // Neither the facilitator nor the buyer is needed.
  for (const step of ['supported', 'verify', 'settle', 'buyer'] as const) answers[step] = (res) => res.destroy()
  await restart()
  const again = await ask('alice-1', question)
  assert.deepEqual([again.status, again.answer, again.receipt], [200, answer, receiptOf('alice-1')])
  assert.equal(logged.at(-1), 'gateway sent the answer to a sold request again: payer=alice tx=update-of-alice-1')
  t.mock.timers.tick(DAY_MS)
  // Another gateway on the same data folder can hear of it later.
  store.settleAnswerPayment(payloadOf('alice-1').preparedTxHash, '')
  await restart({ maxInputBytes: 1 })
  assert.equal((await ask('alice-1', question)).status, 200)
  // Not a moment longer, although the gateway deletes it later, once an hour and when it starts.
  t.mock.timers.tick(1)
  assert.equal((await ask('alice-1', question)).status, 413)
  await restart()
  answers.supported = supported
  answers.verify = (res) => json(res, 400, { isValid: false, invalidReason: 'invalid_exact_canton_expired' })
  assert.equal((await ask('alice-1', question)).required!.error, 'invalid_exact_canton_expired')
  const kept = () => store.database.prepare('SELECT COUNT(*) FROM sold_answers').pluck().get()
  t.mock.timers.tick(60 * 60 * 1000 - 1)
  await restart()
  assert.equal(kept(), 2)
  t.mock.timers.tick(1)
  await restart()
  assert.equal(kept(), 0)
  assert.ok(!logged.some((line) => line.includes('could not maintain its database')))
  assert.deepEqual([served.length, settled.length], [1, 3])
})

test('a request that was paid for gets its answer also when the file sells less by then', async (t) => {
  const { answers, served, restart, ask } = await sell(t)
  const { settle } = answers
  assert.equal((await ask('alice-1')).status, 200)
  // Nobody knows whether this one settled.
  answers.settle = (res) => res.destroy()
  assert.equal((await ask('bob-1')).status, 503)
  answers.settle = settle
  for (const [change, refused] of [[{ prices: {} }, 400], [{ prices: { 'glm-5': '0.05' } }, 400], [{ maxOutputTokens: 1 }, 400], [{ maxInputBytes: 1 }, 413]] as const) {
    await restart(change)
    for (const [index, payment] of ['alice-1', 'bob-1'].entries()) {
      // The same request, however it is written, if it is not longer than it could be then.
      const again = '{"max_tokens":500,"messages":[{"content":"Hello","role":"user"}],"model":"deepseek-v4-flash"}'
      const { status, answer, receipt } = await ask(payment, again.padEnd(FILE.maxInputBytes))
      assert.deepEqual([status, answer.id, receipt], [200, index + 1, receiptOf(payment)])
      assert.equal((await ask(payment, again.padEnd(FILE.maxInputBytes + 1))).status, 413)
      // Its payment buys nothing else.
      assert.equal((await ask(payment, request(5))).error.code, 'request_not_sold')
    }
    assert.equal((await ask('carol-1')).status, refused)
  }
  assert.equal(served.length, 2)
})

test('a payer can leave four answers unpaid, and all payers together get a hundred at once', async (t) => {
  const { secret, answers, logged, served, ask, holdBack } = await sell(t)
  const { verify, settle } = answers
  // One whose payment was refused, one with an unknown outcome, one that settles, and one that is not answered yet.
  answers.settle = (res) => json(res, 200, { success: false, errorReason: 'invalid_exact_canton_insufficient_funds', transaction: '' })
  assert.equal((await ask('alice-1', request(1))).status, 402)
  answers.settle = (res) => json(res, 200, { success: false, errorReason: 'settlement_pending' })
  assert.equal((await ask('alice-2', request(2))).status, 503)
  answers.settle = settle
  const settling = holdBack('settle')
  const third = ask('alice-3', request(3))
  const settleThird = await settling
  const answering = holdBack('buyer')
  const fourth = ask('alice-4', request(4))
  await waitFor(() => served.length === 4)
  const { status, headers, error } = await ask('alice-5', request(5))
  assert.deepEqual([status, headers['x-should-retry'], error.code], [429, 'false', 'too_many_unpaid_requests'])
  assert.equal(served.length, 4)
  assert.equal((await ask('bob-1', request(5))).status, 200)
  // One that is paid for makes room for another.
  assert.equal((await ask('alice-5', request(1))).answer.id, 1)
  assert.equal((await ask('alice-6', request(5))).status, 200)
  assert.equal(served.length, 6)
  settleThird()
  const answerFourth = await answering
  answerFourth()
  for (const { status } of await Promise.all([third, fourth])) assert.equal(status, 200)

  const waiting: Array<() => unknown> = []
  answers.verify = (...args) => waiting.push(() => verify(...args))
  const checking = Array.from({ length: 100 }, (_, index) => ask(`payer${index}-1`))
  await waitFor(() => waiting.length === 100, 10_000)
  assert.equal((await ask('carol-1')).status, 503)
  assert.match(logged.at(-1)!, /there are 100 other requests$/)
  // The others don't wait for them.
  assert.equal((await ask(null)).status, 402)
  assert.equal((await ask(null, {}, { authorization: `Bearer ${secret}` })).status, 200)
  answers.verify = verify
  for (const check of waiting) check()
  for (const { status } of await Promise.all(checking)) assert.equal(status, 200)
  assert.equal((await ask('carol-1')).status, 200)
})

test('requests without an API key take up 64 MiB of memory at most, also while they are sent', async (t) => {
  const { store, facilitatorUrl, secret, logged, open, ask, holdBack } = await sell(t)
  // It was sent when a request could be so long that it leaves room for one more, however short that is.
  const answerId = store.insertUnpaidAnswer('dave', 'request', 'terms', Buffer.from('{}'))
  store.startAnswerPayment({
    answerId,
    termsHash: 'terms',
    paymentId: payloadOf('dave-1').preparedTxHash,
    signature: 'signature',
    maxInputBytes: (64 * 1024 - 256) * 1024,
    facilitator: facilitatorUrl,
    requirements: (await ask(null)).required!.accepts[0]!,
  })
  const { mock } = t.mock.method(X402Requests.prototype, 'sell')
  /** Starts a request whose body never ends. */
  const upload = async (payment: string | null) => {
    const calls = mock.callCount()
    const req = open(payment, '{', { 'content-length': 1000 }).on('error', () => {})
    await waitFor(() => mock.callCount() > calls)
    return req
  }
  const refused = async (payment: string | null) => {
    // The gateway doesn't read it first.
    const [{ statusCode, headers }] = await once(open(payment, '{', { 'content-length': 1000 }), 'response') as [http.IncomingMessage]
    assert.deepEqual([statusCode, headers['x-should-retry']], [503, payment ? 'false' : undefined])
    assert.match(logged.at(-1)!, /there is no room for another request in 67108864 bytes$/)
  }
  await upload('dave-1')
  const sending = await upload(null)
  await refused(null)
  await refused('alice-1')
  assert.equal((await ask(null, {}, { authorization: `Bearer ${secret}` })).status, 200)
  sending.destroy()
  await waitFor(() => logged.at(-1) === 'gateway did not answer a sold request: aborted')
  // Nor is a client waited for that takes longer than half a minute.
  const { setTimeout } = globalThis
  const { mock: shorter } = t.mock.method(globalThis, 'setTimeout', (end: () => void, ms: number) => setTimeout(end, ms === 30_000 ? 50 : ms))
  const stalled = await upload(null)
  await waitFor(() => stalled.destroyed && logged.at(-1) === 'gateway did not answer a sold request: the client took too long to send it')
  shorter.restore()
  const timers = () => process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length
  const waiting = timers()
  // One that is answered takes up room until then, and none later, whatever its answer is.
  const answering = holdBack('buyer')
  const asking = ask('alice-1')
  const answer = await answering
  await refused('alice-2')
  answer()
  assert.equal((await asking).status, 200)
  const endless = new PassThrough()
  endless.write('x'.repeat(FILE.maxInputBytes + 1))
  for (const [body, status] of [['x'.repeat(1_000_000), 413], [{}, 402], [endless, 413], [{}, 402], [{ n: 3 }, 400], [{}, 402]] as const) assert.equal((await ask(null, body)).status, status)
  // Nor does that time limit keep them in memory.
  assert.equal(timers(), waiting)
})

test('an answer takes up the place and the memory of its request until its client has read it, or for a minute', async (t) => {
  const { logged, restart, open, ask, holdBack } = await sell(t)
  const original = X402Requests.prototype.sell
  let response!: http.ServerResponse
  t.mock.method(X402Requests.prototype, 'sell', function (this: X402Requests, ...args: Parameters<typeof original>) {
    response = args[1]
    return original.apply(this, args)
  })
  /** Sells an answer to a client that doesn't read it, so that it stays in the gateway. */
  const stall = async (payment: string) => {
    const settling = holdBack('settle')
    const client = open(payment).on('error', () => {})
    const settle = await settling
    const stalled = response
    // As when the buffers of its connection are full.
    Object.assign(stalled.socket!, { _write: () => {}, _writev: () => {} })
    settle()
    await waitFor(() => stalled.writableEnded)
    return { client, closed: () => waitFor(() => stalled.destroyed) }
  }
  const leaving = await stall('alice-1')
  assert.equal((await ask('alice-1')).status, 503)
  assert.match(logged.at(-1)!, /another request uses its payment$/)
  leaving.client.socket!.resetAndDestroy()
  await leaving.closed()
  assert.equal((await ask('alice-1')).status, 200)
  // One request takes up all of the memory now.
  await restart({ maxInputBytes: 64 * 1024 * 1024 })
  const minute = new AbortController()
  const { timeout } = AbortSignal
  t.mock.method(AbortSignal, 'timeout', (ms: number) => ms === 60_000 ? minute.signal : timeout(ms))
  const staying = await stall('bob-1')
  assert.equal((await ask(null)).status, 503)
  assert.match(logged.at(-1)!, /there is no room for another request in 67108864 bytes$/)
  minute.abort()
  await staying.closed()
  assert.equal((await ask('bob-1')).status, 200)
})

test('a client that leaves before it pays keeps its money, and gets its answer when it comes back', async (t) => {
  const { logged, served, settled, open, ask, holdBack } = await sell(t)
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
  for (const [step, payment, answered, paid] of [['verify', 'alice-1', 0, 0], ['buyer', 'alice-1', 1, 0], ['settle', 'alice-1', 1, 1], ['settle', 'bob-1', 2, 2]] as const) {
    const reached = holdBack(step)
    const leaving = open(payment)
    const proceed = await reached
    const noticed = once(response, 'close')
    leaving.on('error', () => {}).destroy()
    await noticed
    // A client that is back before its request has ended has to wait.
    const waiting = over()
    assert.equal((await ask(payment)).status, 503)
    await waiting
    const done = over()
    proceed()
    await done
    assert.deepEqual([served.length, settled.length], [answered, paid])
    assert.match(logged.at(-1)!, paid ? /^gateway sold a request: / : /payer=alice the client has left before it paid$/)
  }
  for (const [index, payment] of ['alice-1', 'bob-1'].entries()) {
    const { status, answer, receipt } = await ask(payment)
    assert.deepEqual([status, answer.id, receipt], [200, index + 1, receiptOf(payment)])
  }
  assert.deepEqual([served.length, settled.length], [2, 2])
})

test('a gateway that stops finishes what it sells, and nobody pays for what it cannot finish', async (t) => {
  const { store, logged, served, settled, restart, ask, holdBack } = await sell(t, { shutdownDrainMs: 5_000 })
  /** Asks for an answer from a gateway that is stopped at `step`. */
  const askAndStop = async (step: 'verify' | 'buyer' | 'settle', payment: string) => {
    const reached = holdBack(step)
    const asking = ask(payment)
    const proceed = await reached
    const restarted = restart()
    proceed()
    const { status } = await asking
    http.globalAgent.destroy()
    await restarted
    return status
  }
  assert.equal(await askAndStop('verify', 'alice-1'), 503)
  assert.match(logged.at(-1)!, /the gateway is stopping$/)
  assert.deepEqual([served.length, settled.length], [0, 0])
  assert.equal(await askAndStop('buyer', 'alice-1'), 200)
  assert.equal(await askAndStop('settle', 'alice-2'), 200)
  assert.deepEqual([served.length, settled.length], [2, 2])

  // A payment is on record before it is sent, and its outcome before the client gets its answer.
  for (const [column, payments] of [['payment_id', 2], ['transaction_id', 3]] as const) {
    store.database.exec(`CREATE TRIGGER full BEFORE UPDATE OF ${column} ON sold_answers BEGIN SELECT RAISE(ABORT, 'disk full'); END`)
    assert.equal((await ask('alice-3')).status, 503)
    assert.match(logged.at(-1)!, /disk full$/)
    assert.equal(settled.length, payments)
    store.database.exec('DROP TRIGGER full')
  }
  assert.equal((await ask('alice-3')).status, 200)
  assert.deepEqual([served.length, settled.length], [3, 4])
})

test('a gateway that stops waits for a payment that is still settling when it closes the connections', async (t) => {
  const { logged, settled, restart, open, ask, holdBack } = await sell(t)
  const settling = holdBack('settle')
  const asking = open('alice-1')
  const settle = await settling
  const cut = once(asking, 'error')
  const restarted = restart()
  await cut
  setTimeout(settle, 50)
  await restarted
  assert.ok(logged.includes('gateway sold a request: payer=alice tx=update-of-alice-1'))
  const { status, receipt } = await ask('alice-1')
  assert.deepEqual([status, receipt, settled.length], [200, receiptOf('alice-1'), 1])
})

test('a gateway that stops gives up on a payment that takes too long to settle, and its client still gets the answer', async (t) => {
  const { paid, answers, logged, restart, open, ask, holdBack } = await sell(t)
  const { settle } = answers
  // It settles, but the facilitator does not say so.
  const settling = new Promise<void>((resolve) => { answers.settle = () => { paid.add('alice-1'); resolve() } })
  open('alice-1').on('error', () => {})
  await settling
  const checking = holdBack('verify')
  open('bob-1').on('error', () => {})
  await checking
  const { timeout } = AbortSignal
  t.mock.method(AbortSignal, 'timeout', (ms: number) => timeout(ms === 15_000 ? 0 : ms))
  const restarted = restart()
  answers.settle = settle
  await restarted
  // Both sales have ended before the store was closed.
  assert.deepEqual(logged.slice(-2).sort(), ['Facilitator /verify', 'payer=alice Facilitator /settle'].map((call) => `gateway did not answer a sold request: ${call} gave no answer: the gateway is stopping`))
  const { status, answer, receipt } = await ask('alice-1')
  assert.deepEqual([status, answer.id, receipt], [200, 1, receiptOf('alice-1')])
})

test('sales share no abort signal: in Node.js 22, it would remember all of their calls', async (t) => {
  const { ask } = await sell(t)
  const { mock } = t.mock.method(AbortSignal, 'any')
  const signalsOf = async (payment: string) => {
    mock.resetCalls()
    assert.equal((await ask(payment)).status, 200)
    return mock.calls.flatMap(({ arguments: [signals] }) => signals)
  }
  const first = await signalsOf('alice-1')
  const second = await signalsOf('bob-1')
  assert.ok(second.length > 0 && !second.some((signal) => first.includes(signal)))
})

test('a gateway that listens on localhost or an IPv6 address sells too', async (t) => {
  const hasIpv6 = Object.values(networkInterfaces()).flat().some((entry) => entry?.address === '::1')
  for (const listenHost of ['localhost', ...(hasIpv6 ? ['::1', '::'] : [])]) {
    const { ask } = await sell(t, { listenHost })
    assert.equal((await ask('alice-1')).status, 200, listenHost)
  }
})

test('a gateway sells only when it is started with a file', async () => {
  const { dir, store, cleanup } = tempDataDir()
  store.createKey({ label: 'Other requests', buyerIdentity: 'team-b', limits: NO_LIMITS, expiresAt: null })
  const file = join(dir, 'x402-requests.json')
  writeFileSync(file, JSON.stringify(FILE))
  try {
    for (const [value, code] of [['', 'invalid_api_key'], [file, 'request_not_sold']]) {
      process.env['ANTSEED_X402_REQUESTS'] = value
      const runtime = await startGatewayRuntime({ dataDir: dir, configPath: join(dir, 'config.json'), listenPort: 0, buyerPort: 1, x402Requests: x402RequestsConfig() })
      try {
        const response = await fetch(`http://127.0.0.1:${runtime.port}/v1/chat/completions`, { method: 'POST' })
        assert.equal((await response.json() as { error: { code: string } }).error.code, code)
      } finally {
        await runtime.stop()
      }
    }
  } finally {
    delete process.env['ANTSEED_X402_REQUESTS']
    cleanup()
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
    assert.deepEqual(read({}).prices, { 'deepseek-v4-flash': 10_000, 'glm-5': Number.MAX_SAFE_INTEGER })
    for (const [change, reason] of [
      [{ token: 'USDC' }, /x402-requests\.json.*token/s],
      ...['facilitator.example.com', 'http://facilitator.example.com', 'http://localhost.example.com', 'http://127.0.0.1@example.com', 'ftp://localhost']
        .map((facilitator) => [{ facilitator }, /Not an https URL.*facilitator/s]),
      ...['https://name:secret@facilitator.example.com', 'https://facilitator.example.com?key=secret', 'https://facilitator.example.com/#key']
        .map((facilitator) => [{ facilitator }, /user name, a query or a fragment.*facilitator/s]),
      [{ payTo: 'operator' }, /party.*payTo/s],
      [{ payto: 'operator::1220aa' }, /payto/],
      [{ maxInputBytes: 0 }, /maxInputBytes/],
      [{ maxInputBytes: 64 * 1024 * 1024 + 1 }, /maxInputBytes/],
      [{ maxOutputTokens: 0 }, /maxOutputTokens/],
      [{ prices: { 'glm-5': '1 cent' } }, /1 cent/],
      [{ prices: { 'glm-5': '0' } }, /prices/],
      ...['', ' ', ' glm-5', 'glm-5@seller'].map((name) => [{ prices: { [name]: '0.01' } }, /prices/]),
    ] as Array<[object, RegExp]>) assert.throws(() => read(change), reason)
    // A facilitator on this computer needs no certificate.
    for (const facilitator of ['http://localhost:4022', 'http://127.0.0.1:4022', 'http://[::1]:4022', FILE.facilitator]) assert.equal(read({ facilitator }).facilitator, facilitator)
    for (const host of [undefined, '127.0.0.1', 'localhost', '::1', '0.0.0.0', '::']) assert.ok(x402RequestsConfig({ x402Requests: file, host }))
    for (const host of ['gateway.example.com', '192.168.1.5']) assert.throws(() => x402RequestsConfig({ x402Requests: file, host }), /only with one of these: 127\.0\.0\.1, /)
    assert.equal(x402RequestsConfig({ host: '192.168.1.5' }), undefined)
  } finally {
    cleanup()
  }
})
