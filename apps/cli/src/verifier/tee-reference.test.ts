import assert from 'node:assert/strict'
import { copyFile, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { VerifyResult } from '@antseed/node'
import { TEE_PROVIDER_CLAIM, TEE_REQUIRED_CLAIMS, parseAttestationRound, teeControlFileName, type TeeEvidence } from '@antseed/node/tee-status'
import type { VerifierCLIConfig } from '../config/types.js'
import { VerifierUpstreamSchema } from './config-schema.js'
import { setAuditedModelsForTesting } from './audited-models.js'
import { referenceFixture } from './model-audit-fixtures.test-support.js'
import { askReferenceInputTokens, calibrateReferenceSets, createReferenceRequestLimiter } from './model-reference.js'
import { bankRouteOracle, type ReferenceOracle } from './reference-oracle.js'
import { ConcurrencyLimiter } from './audit-concurrency.js'
import type { MethodEnv } from './audit-method.js'
import { FLIPS_RULE, flipsFixedSetting } from './methods/flips/flips-score.js'
import { drawFlipsPairs, prepareFlipsReference } from './methods/flips/flips.js'
import { OUTPUT_CAP_CHECK } from './methods/output-cap/method.js'
import type { OutputCapReferenceV1 } from './methods/output-cap/output-cap.js'
import { OUTPUT_ECHO_CHECK } from './methods/output-echo/method.js'
import { outputEchoPrompt, type OutputEchoReferenceV1 } from './methods/output-echo/output-echo.js'
import { REFERENCE_ROUTE_AMBIGUOUS, measureTokenizerReference, runTokenizerPrecheck } from './methods/tokens/tokenizer-precheck.js'
import { assertAttestedAnswer, currentAttestedUpstream, dropTeeSeller, findTeeSeller, hasOtherTeeSeller, judgeTeeReference, type AttestedUpstream } from './tee-reference.js'
import { TEE_PEER, TEE_SERVICE, attestedVerdict, chatEndpoint, countingCharges, losingAnswer, onOtherPort, questionOf, startTeeBuyer, toOlderBuyer, type TeeBuyer } from './tee-reference.test-support.js'

const MODEL = 'z-ai/glm-5.3'
setAuditedModelsForTesting({ 'model-a': { upstreamModel: MODEL, contrastModels: [] }, 'glm-5.3': { upstreamModel: MODEL, contrastModels: [] } })

const config: VerifierCLIConfig = {
  referenceRetryBaseDelayMs: 1,
  upstreams: { attested: { type: 'antseed', requireTee: true } },
  models: { 'model-a': {
    pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, contrastModels: ['contrast-a'],
    upstream: { name: 'attested', model: TEE_SERVICE, pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } },
  } },
  referenceEndpoint: { baseUrl: 'https://reference.test/v1', sourceId: 'trusted', trust: 'trusted' },
}
const VENICE = 'https://api.venice.ai'
const Z_AI = 'https://api.z.ai'
const enrolledOn = (sourceId: string, attested?: AttestedUpstream) => ({
  ...referenceFixture('model-a'), provenance: { sourceId, trust: 'trusted' as const, ...(attested ? { upstream: { attested } } : {}) },
})
const attestedOn = (baseUrl: string, model: string): AttestedUpstream => {
  const { protocol, url } = chatEndpoint(baseUrl)
  return { protocol, endpoint: url, model }
}
/** A question bank that the seller answered from this attested upstream. */
const bankOn = (baseUrl: string, model: string) => enrolledOn(`trusted:antseed-tee:${chatEndpoint(baseUrl).url}:${model}`, attestedOn(baseUrl, model))
const bank = bankOn(VENICE, 'glm-5.3')
const nonce = (digit: string): string => digit.repeat(64)

function oracleOn(buyer: TeeBuyer): ReferenceOracle {
  return bankRouteOracle({ model: 'model-a', config, catalog: async () => null, buyerProxyPort: buyer.port, buyerDataDir: buyer.dataDir })
}
const countTokens = async (oracle: ReferenceOracle, on = bank) =>
  (await oracle.inputTokens(on, ['count me'], { maxTokens: 16, limiter: createReferenceRequestLimiter(config) })).results

test('an attested seller on a trusted upstream answers an audit\'s token counts and replies, each tied to its attestation', async (context) => {
  const verdict = attestedVerdict('zai-org-glm-5-3', nonce('1'))
  const buyer = await startTeeBuyer(context, verdict, (prompt) => `echo ${prompt}`)
  const oracle = oracleOn(buyer)
  const limiter = createReferenceRequestLimiter(config)
  const bank = bankOn(VENICE, 'zai-org-glm-5-3')

  const counted = await oracle.inputTokens(bank, ['one', 'two'], { maxTokens: 16, limiter })
  assert.deepEqual(counted.results.map((result) => [result.inputTokens, result.attestation, result.failure]), [[7, nonce('1'), null], [7, nonce('1'), null]])
  assert.deepEqual([counted.upstream.type, counted.upstream.attested], ['antseed', attestedOn(VENICE, 'zai-org-glm-5-3')])
  const replied = await oracle.replies(bank, { contents: ['three'], maxTokens: 16 }, { limiter })
  assert.equal(replied.results[0]!.attestation, nonce('1'))
  assert.match(new TextDecoder().decode(replied.results[0]!.response!.body), /echo three/)
  // One upstream, but Venice may hand the request on: its unnamed answers are no one host's.
  assert.deepEqual([counted.oneProvider, replied.oneProvider, replied.provenOneProvider], [false, false, false])

  assert.equal(buyer.asked.length, 3)
  assert.ok(buyer.asked.every(({ headers }) => !Object.keys(headers).some((name) => name.startsWith('x-antseed-tee') || name.startsWith('x-antseed-max-') && name.endsWith('usd-per-million') || name === 'x-antseed-require-tee')), 'the seller is not told')
})

/** The reference is refused for `reason`, and the seller was sent `asked` questions. */
async function refuses(context: TestContext, verdict: VerifyResult, reason: RegExp, options: { namesAttestation?: boolean; asked?: number } = {}): Promise<void> {
  const buyer = await startTeeBuyer(context, verdict, () => 'answer', options)
  const [result] = await countTokens(oracleOn(buyer))
  assert.equal(result!.inputTokens, null)
  assert.match(result!.failure!, reason)
  assert.equal(buyer.asked.length, options.asked ?? 0)
}

const passing = TEE_REQUIRED_CLAIMS.map((claim) => ({ claim, ok: true }))
for (const [name, change, reason] of [
  ['its upstream is not trusted', { provider: { baseUrl: 'https://upstream.example' } }, /sends reference-service to https:\/\/upstream\.example, which is not a trusted reference upstream/],
  ['its API endpoint is not established', { provider: { endpoint: undefined } }, /does not establish the API endpoint it sends reference-service to/],
  ['a fallback upstream may answer', { provider: { fallbackUpstreams: [{ baseUrl: 'https://api.venice.ai' }] } }, /fallback upstream/],
  ['it serves another model', { service: { upstreamModel: 'glm-5.3-flash' } }, /as glm-5\.3-flash, not z-ai\/glm-5\.3/],
  ['its config does not offer the service', { service: { enabled: false } }, /does not offer reference-service/],
  ['a service name hides another service', { result: { metadata: { sellerConfig: { platform: 'dstack', configJson: JSON.stringify({ seller: { providers: {
    other: { plugin: 'openai', baseUrl: 'https://upstream.example', endpoint: chatEndpoint('https://upstream.example'), services: { [`decoy,${TEE_SERVICE}`]: {} } },
    main: { plugin: 'openai', baseUrl: Z_AI, endpoint: chatEndpoint(Z_AI), services: { [TEE_SERVICE]: { upstreamModel: 'glm-5.3' } } },
  } } }) } } } }, /a service name that the seller may read as another/],
  ['a provider names no services', { provider: { services: {} } }, /lists no services/],
  ['it may answer from two upstreams', { result: { metadata: { sellerConfig: { platform: 'dstack', bodyInject: '{"venice_parameters":{"include_venice_system_prompt":false}}', configJson: JSON.stringify({ seller: { providers: Object.fromEntries([VENICE, Z_AI].map((baseUrl) => [baseUrl, { plugin: 'openai', baseUrl, endpoint: chatEndpoint(baseUrl), services: { [TEE_SERVICE]: { upstreamModel: 'glm-5.3' } } }])) } }) } } } }, /it may send reference-service to .* or to /],
  ['it swaps the model in each request', { bodyInject: '{"model":"glm-5.3-flash"}' }, /OPENAI_BODY_INJECT_JSON changes requests/],
  ['Venice adds its own system prompt', { bodyInject: null }, /adds its own system prompt/],
  ['a required claim fails', { result: { claims: [{ ...passing[0]!, ok: false }, passing[1]!] } }, /cannot be the reference/],
  ['a passing verdict leaves out a required claim', { result: { claims: [passing[0]!] } }, /Required seller-node claims did not pass/],
  ['the verifier names no attestation round', { result: { attestation: undefined } }, /does not name its attestation round/],
  ['local node builds are accepted', { localOverrides: ['ANTSEED_VERIFIER_NODE_BUILDS'] }, /weaken the check \(ANTSEED_VERIFIER_NODE_BUILDS\)/],
  ['another token key URL is used', { localOverrides: ['ANTSEED_VERIFIER_CS_JWKS_URL'] }, /weaken the check \(ANTSEED_VERIFIER_CS_JWKS_URL\)/],
  ['fewer claims are required', { localOverrides: ['ANTSEED_VERIFIER_REQUIRED_CAPS'] }, /weaken the check \(ANTSEED_VERIFIER_REQUIRED_CAPS\)/],
] as Array<[string, Parameters<typeof attestedVerdict>[2], RegExp]>) {
  test(`an attested reference is refused before any question is sent when ${name}`, async (context) => {
    await refuses(context, attestedVerdict('glm-5.3', nonce('2'), change), reason)
  })
}

test('an answer whose attestation the buyer proxy does not name is no reference answer', async (context) => {
  await refuses(context, attestedVerdict('glm-5.3', nonce('3')), /did not name the attestation of its answer/, { namesAttestation: false, asked: 1 })
})

test('answers whose attestation is not named are paid for once per round and seller, and another seller takes over', async (context) => {
  const named = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('3')), () => 'answer', { namesAttestation: false })
  const oracle = oracleOn(named)
  for (let question = 0; question < 4; question += 1) assert.equal((await countTokens(oracle))[0]!.inputTokens, null)
  assert.equal(named.asked.length, 1)

  const cheaper = '1'.repeat(40)
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer', { others: [other('1', 0.1, attestedVerdict('glm-5.3', nonce('b')))] })
  const fetchFn: typeof fetch = async (url, init) => {
    const response = await fetch(url, init)
    if (new Headers(init?.headers).get('x-antseed-pin-peer') !== cheaper) return response
    const headers = new Headers(response.headers)
    headers.delete('x-antseed-tee-attestation')
    return new Response(await response.arrayBuffer(), { status: response.status, headers })
  }
  for (let question = 0; question < 3; question += 1) {
    assert.equal((await askOn(buyer, { config, fetchFn })).results[0]!.attestation, nonce('a'))
  }
  assert.deepEqual(buyer.asked.map(({ peerId }) => peerId), [cheaper, TEE_PEER, TEE_PEER, TEE_PEER])
})

test('a seller attested again on another upstream is asked nothing more', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('4')), () => 'answer')
  const oracle = oracleOn(buyer)
  assert.equal((await countTokens(oracle))[0]!.inputTokens, 7)

  await buyer.reattest(attestedVerdict('glm-5.3', nonce('5')))
  assert.deepEqual((await countTokens(oracle)).map((result) => [result.inputTokens, result.attestation]), [[7, nonce('5')]], 'a new round that qualifies goes on')

  await buyer.reattest(attestedVerdict('glm-5.3', nonce('6'), { provider: { baseUrl: 'https://upstream.example' } }))
  for (let question = 0; question < 2; question += 1) {
    const [refused] = await countTokens(oracle)
    assert.equal(refused!.inputTokens, null)
    assert.match(refused!.failure!, /not a trusted reference upstream/)
    assert.equal(buyer.asked.length, 2, 'the changed seller got no question')
  }
})

for (const [what, { ages, rechecks }] of Object.entries({
  'while an audit rested on its last check': { ages: false, rechecks: false },
  'because its round was six minutes old, while an audit rested on its last check': { ages: true, rechecks: false },
  'because its round was six minutes old, before an audit looked again': { ages: true, rechecks: true },
})) {
  test(`a seller attested again on the same connection ${what} is sent a question only when the new round still proves its upstream`, async (context) => {
    let [clock, steady] = [0, 0]
    const [now, monotonic] = [Date.now.bind(Date), performance.now.bind(performance)]
    context.mock.method(Date, 'now', () => now() + clock)
    context.mock.method(performance, 'now', () => monotonic() + steady)
    const phala = 'https://inference.phala.com'
    const verdict = (digit: string, isProven: boolean) => attestedVerdict('z-ai/glm-5.3', nonce(digit), {
      provider: { baseUrl: phala }, bodyInject: null, ...(isProven ? { boundUpstream: phala } : {}),
    })
    const buyer = await startTeeBuyer(context, verdict('a', true), () => 'answer')
    const oracle = oracleOn(buyer)
    const on = bankOn(phala, 'z-ai/glm-5.3')
    const ask = async () => { const [result] = await countTokens(oracle, on); return [result!.inputTokens, result!.attestation ?? null, buyer.asked.length] }
    /** The next use of the seller attests it again. */
    const renew = async (next: VerifyResult) => {
      if (!ages) return buyer.reattest(next)
      buyer.next(next)
      clock += 6 * 60_000
      if (rechecks) steady += 6 * 60_000
    }
    assert.deepEqual(await ask(), [7, nonce('a'), 1])
    await renew(verdict('b', true))
    assert.deepEqual(await ask(), [7, nonce('b'), 2])
    // The seller's own TEE still passes, but the round no longer proves the one of its upstream.
    await renew(verdict('c', false))
    assert.deepEqual(await ask(), [null, null, 2])
  })
}

test('a refused seller is asked again as soon as it is fixed and restarted, on a new attestation', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('1'), { bodyInject: null }), () => 'answer')
  const oracle = oracleOn(buyer)
  const ask = async () => { const [result] = await countTokens(oracle); return [result!.inputTokens, result!.attestation ?? null, result!.failure] as const }
  assert.match((await ask())[2]!, /adds its own system prompt/)

  buyer.restart(attestedVerdict('glm-5.3', nonce('2')))
  assert.deepEqual(await ask(), [7, nonce('2'), null])

  buyer.restart(attestedVerdict('glm-5.3', nonce('3'), { provider: { baseUrl: 'https://upstream.example' } }))
  assert.match((await ask())[2]!, /not a trusted reference upstream/)
  buyer.restart(attestedVerdict('glm-5.3', nonce('4')))
  assert.deepEqual(await ask(), [7, nonce('4'), null])
  assert.equal(buyer.asked.length, 2, 'only the two that count')
})

test('the control token of a buyer proxy on port 80, which a URL leaves out, is found', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('1')), () => 'answer')
  await copyFile(join(buyer.dataDir, teeControlFileName(buyer.port)), join(buyer.dataDir, teeControlFileName(80)))
  const asked: string[] = []
  const onPort80 = (async (url, init) => {
    asked.push(new URL(String(url)).origin)
    return fetch(String(url).replace('http://127.0.0.1/', `http://127.0.0.1:${buyer.port}/`), init)
  }) as typeof fetch
  const upstream = await currentAttestedUpstream({
    baseUrl: 'http://127.0.0.1:80/v1', peerId: TEE_PEER, service: TEE_SERVICE, upstreamModel: MODEL, dataDir: buyer.dataDir,
  }, onPort80)
  assert.deepEqual(upstream, attestedOn(VENICE, 'glm-5.3'))
  assert.ok(asked.length > 0 && asked.every((origin) => origin === 'http://127.0.0.1'))
})

test('a bank enrolled on the same seller without attestation is not asked as an attested one', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('7')), () => 'answer')
  const limiter = createReferenceRequestLimiter(config)
  await assert.rejects(oracleOn(buyer).inputTokens(enrolledOn(`trusted:antseed:${TEE_PEER}:${TEE_SERVICE}`), ['x'], { maxTokens: 16, limiter }), /but this bank was enrolled on/)
  assert.equal(buyer.asked.length, 0)
})

test('a bank is asked on no other attested upstream than the one that answered its enrollment, also when another is trusted', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('c')), () => 'answer')
  const endpoint = endpointAnswering()
  const calibrate = (run: string, on = bank) => calibrateReferenceSets({
    model: 'model-a', references: [on], passes: 1, config, buyerProxyPort: buyer.port, buyerDataDir: buyer.dataDir, fetchFn: endpoint.fetchFn,
    checkpointPath: join(buyer.dataDir, `${run}.json`), exchangesPath: join(buyer.dataDir, `${run}.exchanges.json`), maxNewRequests: 100, maxRequests: 100,
  })
  assert.equal((await countTokens(oracleOn(buyer)))[0]!.inputTokens, 7)
  const { exchanges } = await calibrate('enrolled')
  assert.deepEqual(exchanges.upstream.attested, attestedOn(VENICE, 'glm-5.3'))
  const asked = buyer.asked.length
  // The seller moved after its last check.
  await buyer.reattest(attestedVerdict('glm-5.3', nonce('b'), { provider: { baseUrl: Z_AI } }))
  assert.match((await countTokens(oracleOn(buyer)))[0]!.failure!, /this question bank was enrolled on https:\/\/api\.venice\.ai/)
  assert.equal(buyer.asked.length, asked)

  for (const [digit, model, baseUrl] of [['d', 'glm-5.3', Z_AI], ['e', 'z-ai/glm-5.3', VENICE], ['f', 'glm-5.3', `${VENICE}/api`]] as const) {
    await buyer.reattest(attestedVerdict(model, nonce(digit), { provider: { baseUrl } }))
    const [refused] = await countTokens(oracleOn(buyer))
    assert.equal(refused!.inputTokens, null)
    assert.match(refused!.failure!, /but this question bank was/)
    assert.ok((await exchangesOf((await calibrate(digit)).exchanges)).every(({ url }) => url.startsWith('https://reference.test/')))
    assert.equal(buyer.asked.length, asked, 'no question reached the seller')
    assert.equal((await countTokens(oracleOn(buyer), bankOn(baseUrl, model)))[0]!.inputTokens, 7, 'a bank of its own is asked')
    buyer.asked.length = asked
  }
  // A bank that does not say which attested upstream answered it is none of them, whatever its source id says.
  for (const end of [':unknown:unknown', '', `:${chatEndpoint(`${VENICE}/api`).url}:glm-5.3`]) {
    const unnamed = enrolledOn(`trusted:antseed-tee${end}`)
    await assert.rejects(countTokens(oracleOn(buyer), unnamed), /records no attested upstream/)
    await assert.rejects(calibrate('unnamed', unnamed), /records no attested upstream/)
  }
  assert.equal(buyer.asked.length, asked)
})

/** `fetch`, except that the control calls `held` picks answer only once `release` is called. */
function holdingControl(held: (url: string) => boolean, send = fetch) {
  let release = (): void => {}
  let reached = (): void => {}
  const released = new Promise<void>((resolve) => { release = resolve })
  const waiting = new Promise<void>((resolve) => { reached = resolve })
  let calls = 0
  const fetchFn = (async (url, init) => {
    if (!String(url).includes('/_antseed/verification') || !held(String(url))) return send(url, init)
    calls += 1
    reached()
    init?.signal?.throwIfAborted()
    await new Promise<void>((resolve, reject) => {
      void released.then(resolve)
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
    return fetch(url, init)
  }) as typeof fetch
  return { fetchFn, release: () => release(), waiting, calls: () => calls }
}
const within = <T>(work: Promise<T>, what: string): Promise<T> => Promise.race([
  work, new Promise<never>((_resolve, reject) => { setTimeout(() => reject(new Error(`${what} took too long`)), 5_000).unref() }),
])
const slots = (count: number) => createReferenceRequestLimiter({ ...config, referenceMaxConcurrentRequests: count, referenceMaxConcurrentRequestsPerModel: count })
const askOn = (buyer: TeeBuyer, options: Partial<Parameters<typeof askReferenceInputTokens>[0]>) => askReferenceInputTokens({
  model: 'model-a', settings: bank, contents: ['count me'], maxTokens: 16, config, buyerProxyPort: buyer.port, buyerDataDir: buyer.dataDir, ...options,
})

test('the time of a reference request covers its attestation check', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('1')), () => 'answer')
  const { fetchFn } = holdingControl(() => true)
  const { results } = await within(askOn(buyer, { fetchFn, timeoutMs: 50 }), 'a request with 50 ms')
  assert.match(results[0]!.failure!, /timed out/)
  assert.equal(buyer.asked.length, 0)
})

test('a cancelled measurement gives its slot back during the shared attestation check, which goes on for the others', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('1')), () => 'answer')
  const control = holdingControl((url) => !url.endsWith('/check'))
  const requestLimiter = slots(2)
  const stop = new AbortController()
  const cancelled = askOn(buyer, { fetchFn: control.fetchFn, requestLimiter, signal: stop.signal })
  const kept = askOn(buyer, { fetchFn: control.fetchFn, requestLimiter })
  await control.waiting
  assert.equal(control.calls(), 1, 'one check for both')
  stop.abort()
  assert.equal((await cancelled).results[0]!.inputTokens, null)
  assert.equal(await within(requestLimiter.run('another-model', async () => 'ran'), 'the wait for the cancelled slot'), 'ran')
  control.release()
  assert.equal((await kept).results[0]!.inputTokens, 7)
})

test('a cancelled measurement gives its slot back during the look-up of an answer\'s attestation', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('1')), () => 'answer')
  let look = false
  const control = holdingControl(() => look, toOlderBuyer)
  const requestLimiter = slots(1)
  assert.equal((await askOn(buyer, { fetchFn: control.fetchFn, requestLimiter })).results[0]!.inputTokens, 7)
  await buyer.reattest(attestedVerdict('glm-5.3', nonce('2')))
  look = true
  const stop = new AbortController()
  const cancelled = askOn(buyer, { fetchFn: control.fetchFn, requestLimiter, signal: stop.signal })
  await within(control.waiting, 'the look-up')
  stop.abort()
  assert.equal((await cancelled).results[0]!.inputTokens, null)
  assert.equal(await within(requestLimiter.run('another-model', async () => 'ran'), 'the wait for the cancelled slot'), 'ran')
})

/** What a seller's passing evidence that serves the reference as `upstreamModel` is refused for; null when it is not. */
function problemOf(upstreamModel: string, audited: string, configJson?: string): string | null {
  const { claims, metadata, attestation } = attestedVerdict(upstreamModel, nonce('8'))
  const sellerConfig = { ...metadata!['sellerConfig'] as NonNullable<TeeEvidence['sellerConfig']>, ...(configJson === undefined ? {} : { configJson }) }
  const judged = judgeTeeReference({
    peerId: TEE_PEER, verifierId: 'antseed-verifier', fingerprint: '', checkedAt: 0, expiresAt: 0, sellerNodeVerified: true, claims, sellerConfig,
  }, attestation, { service: TEE_SERVICE, upstreamModel: audited })
  if (typeof judged === 'string') return judged
  assert.deepEqual(judged, attestedOn(VENICE, upstreamModel))
  return null
}

test('only the audited model\'s exact id is the reference: no other path, alias or snapshot', () => {
  for (const [attested, audited] of [
    ['anyone/glm-5.3', 'z-ai/glm-5.3'],
    ['accounts/mallory/models/glm-5.3', 'z-ai/glm-5.3'],
    ['tunedModels/glm-5-3', 'z-ai/glm-5.3'],
    ['glm-5.3-latest', 'z-ai/glm-5.3'],
    ['glm-5.3-20250101', 'z-ai/glm-5.3'],
    ['z-ai/anyone/glm-5.3', 'z-ai/glm-5.3'],
    ['openai/glm-5.3', 'z-ai/glm-5.3'],
    ['gpt-4o-2024-05-13', 'openai/gpt-4o'],
    ['tunedModels/gemini-2-5-flash', 'google/gemini-2.5-flash'],
    ['qwen3-max-2025-09-23', 'qwen/qwen3-max'],
    ['\u212Aimi-k3', 'moonshotai/kimi-k3'],
    ['openai-gpt-61-sol-ultrafast', 'openai/gpt-6.1-sol'], ['openai-gpt-62-sol-pro', 'openai/gpt-6.2-sol'], ['openai-gpt-62-astra-pro', 'openai/gpt-6.2-astra'],
    ['openai-gpt-61-sol', 'openai/gpt-6.2-sol'], ['openai-gpt-61-sol', 'openai/gpt-61-sol-preview'], ['openai-gpt-63-astra', 'openai/gpt-6.3-astra'],
  ] as const) {
    assert.equal(problemOf(attested, audited), `it serves ${TEE_SERVICE} as ${attested}, not ${audited}`)
  }
  for (const [attested, audited] of [
    ['glm-5.3', 'z-ai/glm-5.3'], ['GLM-5.3', 'z-ai/glm-5.3'], ['z-ai/glm-5.3', 'z-ai/glm-5.3'], ['zai-org-glm-5-3', 'z-ai/glm-5.3'],
    ['claude-opus-5-5', 'anthropic/claude-opus-5.5'], ['gpt-4o', 'openai/gpt-4o'], ['qwen3-max', 'qwen/qwen3-max'],
    ['openai-gpt-61-sol', 'openai/gpt-6.1-sol'], ['openai-gpt-61-terra', 'openai/gpt-6.1-terra'], ['openai-gpt-62-astra', 'openai/gpt-6.2-astra'], ['openai-gpt-62-sol', 'openai/gpt-6.2-sol'],
  ] as const) {
    assert.equal(problemOf(attested, audited), null, attested)
  }
  const onMaker = attestedVerdict('openai-gpt-61-sol', nonce('0'), { provider: { baseUrl: 'https://api.openai.com' } }).metadata!['sellerConfig'] as { configJson: string }
  assert.equal(problemOf('openai-gpt-61-sol', 'openai/gpt-6.1-sol', onMaker.configJson), `it serves ${TEE_SERVICE} as openai-gpt-61-sol, not openai/gpt-6.1-sol`, 'Venice\'s ids count on Venice only')
})

test('a model that takes no temperature on its maker\'s API is no reference there', () => {
  const endpoint = { protocol: 'anthropic-messages', url: 'https://api.anthropic.com/v1/messages' }
  const judged = (model: string) => {
    const verdict = attestedVerdict(model, nonce('0'), { provider: { baseUrl: 'https://api.anthropic.com', endpoint } })
    const evidence = { sellerNodeVerified: true, claims: passing, sellerConfig: verdict.metadata!['sellerConfig'] } as unknown as TeeEvidence
    return judgeTeeReference(evidence, parseAttestationRound(verdict.attestation), { service: TEE_SERVICE, upstreamModel: `anthropic/${model}` })
  }
  assert.equal(judged('claude-opus-5-5'), 'claude-opus-5-5 takes no temperature on https://api.anthropic.com, and a reference is asked at set ones')
  assert.deepEqual(judged('claude-sonnet-4-6'), { protocol: endpoint.protocol, endpoint: endpoint.url, model: 'claude-sonnet-4-6' })
})

test('a coding-only alias counts only for a request that names it, as when the buyer picks a service', () => {
  const service = 'claude-opus-5.5'
  const judge = (services: Record<string, string>, asked = service) => {
    const { claims, metadata, attestation } = attestedVerdict('claude-opus-5-5', nonce('8'), {
      provider: { services: Object.fromEntries(Object.entries(services).map(([name, upstreamModel]) => [name, { upstreamModel }])) },
    })
    return judgeTeeReference({
      peerId: TEE_PEER, verifierId: 'antseed-verifier', fingerprint: '', checkedAt: 0, expiresAt: 0, sellerNodeVerified: true, claims,
      sellerConfig: metadata!['sellerConfig'] as NonNullable<TeeEvidence['sellerConfig']>,
    }, attestation, { service: asked, upstreamModel: 'anthropic/claude-opus-5.5' })
  }
  const both = { [service]: 'claude-opus-5-5', [`${service}-coding-only`]: 'another-model' }
  assert.deepEqual(judge(both), attestedOn(VENICE, 'claude-opus-5-5'))
  assert.equal(judge(both, `${service}-coding-only`), `it serves ${service}-coding-only as another-model, not anthropic/claude-opus-5.5`)
  assert.equal(judge({ [`${service}-coding-only`]: 'claude-opus-5-5' }), `its attested config does not offer ${service}`)
  // Another unrestricted name of the model may be picked for the request, so it counts.
  assert.equal(judge({ [service]: 'claude-opus-5-5', 'anthropic/claude-opus-5-5': 'another-model' }), `it serves ${service} as another-model, not anthropic/claude-opus-5.5`)
})

test('an attested config of an unexpected shape is a refusal, not an error', () => {
  for (const configJson of [
    'not json', 'null', '{"seller":{"providers":{"main":null}}}',
    `{"seller":{"providers":{"main":{"services":{"${TEE_SERVICE}":null}}}}}`,
    `{"seller":{"providers":{"main":{"endpoint":{"protocol":"p","url":"not a URL"},"services":{"${TEE_SERVICE}":{}}}}}}`,
  ]) {
    assert.equal(problemOf('glm-5.3', MODEL, configJson), 'its attested config has a shape this version cannot read', configJson)
  }
})

/** The token, echo and cap measurements of an attested seller that echoes and keeps each limit; `provider` is the host its answers name. */
async function measureOn(context: TestContext, provider?: string) {
  const words = (text: string): number => text.trim().split(/\s+/).length
  const [echoAsk] = outputEchoPrompt('\u0000').split('\u0000')
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('9')), (prompt, maxTokens) => {
    const echoed = prompt.startsWith(echoAsk!)
    const content = echoed ? prompt.slice(echoAsk!.length) : Array.from({ length: maxTokens }, () => 'one').join(' ')
    return { content, prompt_tokens: words(prompt), completion_tokens: echoed ? Math.ceil(content.length / 3) : words(content), ...(provider ? { provider } : {}) }
  })
  const reference = oracleOn(buyer)
  const limiter = createReferenceRequestLimiter(config)

  const tokens = await measureTokenizerReference({ ask: (contents, signal) => reference.inputTokens(bank, contents, { maxTokens: 16, signal, limiter }) })
  const env: MethodEnv = {
    model: 'model-a', sellers: [], reference, limiters: { reference: limiter },
    seller: { proxyBaseUrl: 'http://127.0.0.1:1', responseAuthReader: undefined as never, limiter: new ConcurrencyLimiter(1), requestTimeoutMs: 1_000 },
    report: { reference: () => undefined, file: async () => undefined, warn: () => undefined, note: () => undefined },
  }
  const echo = await (await OUTPUT_ECHO_CHECK.forRun(undefined as never))(env)!.ready(bank) as OutputEchoReferenceV1
  const cap = await (await OUTPUT_CAP_CHECK.forRun(undefined as never))(env)!.ready(bank) as OutputCapReferenceV1
  return { reference, limiter, tokens, echo, cap }
}

test('the stored token, echo, cap and randomness measurements name the attestation round of every reference answer', async (context) => {
  const { reference, limiter, tokens, echo, cap } = await measureOn(context, 'Host-A')
  assert.ok(tokens.rounds.length > 0)
  for (const round of tokens.rounds) {
    assert.equal(round.failure, null)
    assert.ok(round.asks.length > 0 && round.asks.every((ask) => ask.attestations?.every((round) => round === nonce('9'))))
  }

  assert.ok(echo.applies, echo.reason)
  assert.ok(echo.rounds.flatMap((round) => [...round.short.asks, ...round.long.asks]).every((ask) => ask.attestation === nonce('9')))

  assert.ok(cap.applies, cap.reason)
  assert.deepEqual(cap.attestations, cap.requests.map(() => nonce('9')))
  assert.ok(cap.measurement!.reference.asks.every((ask) => ask.attestations?.every((round) => round === nonce('9'))))

  const flips = await prepareFlipsReference({
    model: 'model-a', service: TEE_SERVICE, stage: 'first', thinking: flipsFixedSetting('model-a'),
    pairs: drawFlipsPairs({ auditor: '0xA1', model: 'model-a', epoch: '32', seed: 'cd'.repeat(32), stage: 'first' }),
    ask: async (bodies) => {
      const asked = await reference.replies(bank, { bodies }, { limiter })
      return { ...asked, oneProvider: asked.provenOneProvider }
    },
  })
  const replies = flips.pairs.flatMap((pair) => pair.replies)
  assert.equal(replies.length, FLIPS_RULE.pairsPerCheck * FLIPS_RULE.referenceRepliesPerPair)
  assert.ok(replies.every((reply) => reply.attestation === nonce('9')))
})

test('answers of an attested upstream that name no host decide no token, echo or cap check', async (context) => {
  const { tokens, echo, cap } = await measureOn(context)
  assert.deepEqual(tokens.rounds.map((round) => [round.ambiguous, round.delta, round.failure]), tokens.rounds.map(() => [true, null, REFERENCE_ROUTE_AMBIGUOUS]))
  assert.ok(tokens.rounds.length > 0)
  // The seller is asked nothing: its port is closed.
  const precheck = await runTokenizerPrecheck({
    reference: tokens, proxyBaseUrl: 'http://127.0.0.1:1', responseAuthReader: undefined as never, peerId: TEE_PEER, service: TEE_SERVICE,
    limiter: new ConcurrencyLimiter(1), requestTimeoutMs: 1_000,
  })
  assert.equal(precheck.outcome, 'inconclusive')
  assert.match(precheck.reason!, /may serve several providers and names none/)
  assert.deepEqual([echo.applies, cap.applies], [false, false])
  assert.match(echo.reason, /may serve several providers and names none/)
  assert.match(cap.reason, /may serve several providers and names none/)
})

/** Names no seller: any that is attested on a trusted upstream may answer, for at most $1/$2. */
const other = (digit: string, price: number, verdict: VerifyResult, statusCode?: number) => ({
  peerId: digit.repeat(40), verdict, pricing: { inputUsdPerMillion: price, outputUsdPerMillion: price }, ...(statusCode ? { statusCode } : {}),
})

test('without a peer id, the seller attested on a trusted upstream within the price is asked, whoever it is', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer', { others: [
    other('1', 0.1, attestedVerdict('glm-5.3', nonce('b'), { provider: { baseUrl: 'https://upstream.example' } })),
    other('2', 0.2, attestedVerdict('glm-5.3', nonce('c'), { result: { ok: false, claims: [] } })),
    other('3', 5, attestedVerdict('glm-5.3', nonce('d'))),
  ] })
  const [counted] = await countTokens(oracleOn(buyer))
  assert.deepEqual([counted!.inputTokens, counted!.attestation, counted!.failure], [7, nonce('a'), null])
  assert.deepEqual(buyer.asked.map(({ peerId }) => peerId), [TEE_PEER], 'neither the cheaper unqualified sellers nor the dearer one got a question')
})

test('when the seller in use fails, another one on the same upstream answers the same bank', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer', { others: [other('1', 0.1, attestedVerdict('glm-5.3', nonce('b')), 503)] })
  const [counted] = await countTokens(oracleOn(buyer))
  assert.deepEqual([counted!.inputTokens, counted!.attestation], [7, nonce('a')])
  assert.deepEqual(buyer.asked.map(({ peerId }) => peerId), ['1'.repeat(40), TEE_PEER])
})

test('a seller is judged by the offer the buyer proxy picks for the question, not by its other ones', async (context) => {
  const alias = `example/${TEE_SERVICE}`
  const verdict = attestedVerdict('glm-5.3', nonce('a'), { provider: { services: { [TEE_SERVICE]: { upstreamModel: 'glm-5.3' }, [alias]: { upstreamModel: 'glm-5.3' } } } })
  const buyer = await startTeeBuyer(context, verdict, () => 'answer', { services: [alias] })
  buyer.reprice({ inputUsdPerMillion: 50, outputUsdPerMillion: 50 }, { inputUsdPerMillion: 1, outputUsdPerMillion: 2 })
  const [counted] = await countTokens(oracleOn(buyer))
  assert.deepEqual([counted!.inputTokens, counted!.failure], [7, null])
  assert.deepEqual(buyer.asked.map(({ body }) => body.model), [TEE_SERVICE])

  // The cheapest one is picked, also when only its output price is over the maximum.
  buyer.reprice({ inputUsdPerMillion: 0.1, outputUsdPerMillion: 2.5 }, { inputUsdPerMillion: 1, outputUsdPerMillion: 2 })
  const search = { baseUrl: `http://127.0.0.1:${buyer.port}/v1`, service: TEE_SERVICE, upstreamModel: MODEL, dataDir: buyer.dataDir, maxPrice: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } }
  await assert.rejects(findTeeSeller(search, fetch, undefined, true), /none offers reference-service for at most \$1\/\$2/)
})

for (const [what, price] of [['input', { inputUsdPerMillion: 1.5, outputUsdPerMillion: 2 }], ['output', { inputUsdPerMillion: 1, outputUsdPerMillion: 50 }]] as const) {
  test(`a seller that raises its ${what} price over the maximum after it was chosen is asked nothing more, and another one takes over`, async (context) => {
    const next = 'f'.repeat(40)
    const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer', { others: [
      { peerId: next, verdict: attestedVerdict('glm-5.3', nonce('b')), pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } },
    ] })
    assert.equal((await countTokens(oracleOn(buyer)))[0]!.attestation, nonce('a'))
    buyer.reprice(price)
    assert.equal((await countTokens(oracleOn(buyer)))[0]!.attestation, nonce('b'))
    assert.deepEqual(buyer.asked.map(({ peerId }) => peerId), [TEE_PEER, next])
  })
}

test('a calibration goes on with another seller when one refuses to serve, or raises its price over the maximum', async (context) => {
  const pricing = { inputUsdPerMillion: 0.5, outputUsdPerMillion: 1 }
  for (const [what, statusCode] of [['has no valid key', 401], ['refuses payment', 402], ['forbids it', 403], ['does not know the model', 400], ['is not found', 404], ['raises its price', undefined]] as const) {
    const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => {
      if (!statusCode) buyer.reprice({ inputUsdPerMillion: 5, outputUsdPerMillion: 5 })
      return 'answer'
    }, { others: [
      statusCode
        ? { peerId: '1'.repeat(40), verdict: attestedVerdict('glm-5.3', nonce('b')), pricing, statusCode }
        : { peerId: 'f'.repeat(40), verdict: attestedVerdict('glm-5.3', nonce('b')), pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } },
    ] })
    await calibrateReferenceSets({
      model: 'model-a', references: [bank], passes: 1, config, buyerProxyPort: buyer.port, buyerDataDir: buyer.dataDir,
      checkpointPath: join(buyer.dataDir, 'run.json'), exchangesPath: join(buyer.dataDir, 'run.exchanges.json'), maxNewRequests: 100, maxRequests: 100,
    })
    assert.equal(new Set(buyer.asked.map(({ peerId }) => peerId)).size, 2, what)
  }
})

test('a maker\'s API is trusted only for its own models, and Venice for any', () => {
  const judged = (baseUrl: string, model: string) => {
    const verdict = attestedVerdict(model, nonce('a'), { provider: { baseUrl } })
    const round = parseAttestationRound(verdict.attestation)
    return judgeTeeReference({ sellerNodeVerified: true, claims: passing, sellerConfig: verdict.metadata!['sellerConfig'], attestation: round } as unknown as TeeEvidence, round, { service: TEE_SERVICE, upstreamModel: model })
  }
  const dashscope = 'https://dashscope-intl.aliyuncs.com'
  assert.deepEqual(judged(Z_AI, MODEL), attestedOn(Z_AI, MODEL))
  assert.deepEqual(judged(dashscope, 'qwen/qwen3.8-27b'), attestedOn(dashscope, 'qwen/qwen3.8-27b'))
  assert.match(String(judged(dashscope, MODEL)), /trusted only for models of qwen/)
  assert.deepEqual(judged(VENICE, MODEL), attestedOn(VENICE, MODEL))
})

test('an audit starts on the prices of now, not on a seller chosen before', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer')
  const search = { baseUrl: `http://127.0.0.1:${buyer.port}/v1`, service: TEE_SERVICE, upstreamModel: MODEL, dataDir: buyer.dataDir, maxPrice: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } }
  assert.equal((await findTeeSeller(search, fetch, undefined, true)).peerId, TEE_PEER)
  buyer.reprice({ inputUsdPerMillion: 50, outputUsdPerMillion: 50 })
  await assert.rejects(findTeeSeller(search, fetch, undefined, true), /none offers reference-service for at most \$1\/\$2/)
})

const exchangesOf = async ({ path }: { path: string }) =>
  (JSON.parse(await readFile(path, 'utf8')) as { exchanges: Array<{ url: string; attestation?: string }> }).exchanges

/** `referenceEndpoint`, which answers instead of a seller, and how many questions it got. */
function endpointAnswering(change: Parameters<typeof fetchBut>[0] = () => null, send = fetch) {
  const asked: string[] = []
  const local = fetchBut(change, send)
  const fetchFn: typeof fetch = async (url, init) => {
    if (!String(url).startsWith('https://reference.test/')) return local(url, init)
    asked.push(String(init?.body))
    return Response.json({ choices: [{ message: { content: 'answer' }, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 2 } })
  }
  return { asked, fetchFn }
}

test('a calibration without a seller goes on at referenceEndpoint, says so, and buys no answer twice', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => {
    if (buyer.asked.length === 1) buyer.reprice({ inputUsdPerMillion: 50, outputUsdPerMillion: 50 })
    return 'answer'
  })
  const endpoint = endpointAnswering()
  const { exchanges } = await calibrateOn(buyer, endpoint.fetchFn)
  assert.ok(buyer.asked.length > 0 && endpoint.asked.length > 0)
  assert.deepEqual(exchanges.upstream.attested, attestedOn(VENICE, 'glm-5.3'))
  assert.deepEqual(exchanges.upstream.unattested, { sourceId: 'trusted', baseUrl: 'https://reference.test/v1', answers: endpoint.asked.length })
  assert.equal((await exchangesOf(exchanges)).filter(({ attestation }) => attestation === undefined).length, endpoint.asked.length)
  const bought = [buyer.asked.length, endpoint.asked.length]
  for (const price of [50, 0.5]) {
    buyer.reprice({ inputUsdPerMillion: price, outputUsdPerMillion: price })
    assert.equal((await calibrateOn(buyer, endpoint.fetchFn)).exchanges.upstream.unattested?.answers, endpoint.asked.length)
  }
  assert.deepEqual([buyer.asked.length, endpoint.asked.length], bought, 'every answer is found again, whoever gave it')
})

test('a calibration resumed with another referenceEndpoint does not pass the old one\'s answers off as the new one\'s', async (context) => {
  const long = { ...referenceFixture('model-a', 40), provenance: bank.provenance }
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => ({ statusCode: 402 }))
  const asked = { 'reference.test': 0, 'moved.test': 0 }
  const calibrate = (host: keyof typeof asked, maxNewRequests: number) => calibrateReferenceSets({
    model: 'model-a', references: [long], passes: 1, buyerProxyPort: buyer.port, buyerDataDir: buyer.dataDir,
    config: { ...config, referenceBatchRetryCount: 0, referenceEndpoint: { ...config.referenceEndpoint!, baseUrl: `https://${host}/v1` } },
    checkpointPath: join(buyer.dataDir, 'run.json'), exchangesPath: join(buyer.dataDir, 'run.exchanges.json'), maxNewRequests, maxRequests: 100,
    fetchFn: async (url, init) => {
      const { hostname } = new URL(String(url))
      if (hostname !== 'reference.test' && hostname !== 'moved.test') return fetch(url, init)
      asked[hostname] += 1
      return Response.json({ choices: [{ message: { content: 'answer' }, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 2 } })
    },
  })
  await assert.rejects(calibrate('reference.test', 10), /request budget exhausted for this run/)
  assert.ok(asked['reference.test'] > 0)
  const { exchanges, cost } = await calibrate('moved.test', 100)
  assert.deepEqual(exchanges.upstream.unattested, { sourceId: 'trusted', baseUrl: 'https://moved.test/v1', answers: asked['moved.test'] })
  assert.ok((await exchangesOf(exchanges)).every(({ url }) => url.startsWith('https://moved.test/')))
  assert.equal(cost.requestCount, asked['reference.test'] + asked['moved.test'], 'what the old one was paid stays in the costs')
  const { requestsUsed } = JSON.parse(await readFile(join(buyer.dataDir, 'run.json'), 'utf8')) as { requestsUsed: number }
  assert.equal(requestsUsed, buyer.asked.length + asked['reference.test'] + asked['moved.test'], 'and in the request limit')
})

test('a calibration resumed with another referenceEndpoint keeps what its attested seller answered, and asks the new one only for the rest', async (context) => {
  const long = { ...referenceFixture('model-a', 40), provenance: bank.provenance }
  // The seller answers two questions and then refuses to serve.
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), (prompt) => buyer.asked.length > 2 ? { statusCode: 402 } : rightAnswers(prompt))
  const asked: Record<string, string[]> = { 'reference.test': [], 'moved.test': [] }
  const checkpointPath = join(buyer.dataDir, 'run.json')
  const calibrate = (host: string, maxNewRequests: number) => calibrateReferenceSets({
    model: 'model-a', references: [long], passes: 1, buyerProxyPort: buyer.port, buyerDataDir: buyer.dataDir, requestLimiter: slots(1),
    config: { ...config, referenceBatchRetryCount: 0, referenceEndpoint: { ...config.referenceEndpoint!, baseUrl: `https://${host}/v1` } },
    checkpointPath, exchangesPath: join(buyer.dataDir, 'run.exchanges.json'), maxNewRequests, maxRequests: 100,
    fetchFn: async (url, init) => {
      const at = asked[new URL(String(url)).hostname]
      if (!at) return fetch(url, init)
      at.push(questionOf(String(init?.body)))
      return Response.json({ choices: [{ message: { content: rightAnswers(String(init?.body)) }, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 2 } })
    },
  })
  const saved = async () => {
    const { responses, requestsUsed } = JSON.parse(await readFile(checkpointPath, 'utf8')) as { responses: Record<string, { unattested?: true }>; requestsUsed: number }
    const exchanges = (await readFile(join(buyer.dataDir, 'run.exchanges.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { url: string; attestation?: string })
    return { attested: Object.entries(responses).filter(([, { unattested }]) => !unattested), requestsUsed, proven: exchanges.filter(({ attestation }) => attestation) }
  }
  await assert.rejects(calibrate('reference.test', 4), /request budget exhausted for this run/)
  const before = await saved()
  assert.ok(before.attested.length === 2 && before.proven.length === 2 && asked['reference.test']!.length > 0)
  const answered = buyer.asked.slice(0, 2).map(({ body }) => JSON.stringify(body.messages))
  const { exchanges, cost } = await calibrate('moved.test', 100)
  const after = await saved()
  assert.deepEqual([after.attested, after.proven], [before.attested, before.proven], 'the attested answers and their exchanges stay')
  const again = [...buyer.asked.slice(2).map(({ body }) => JSON.stringify(body.messages)), ...asked['moved.test']!]
  assert.deepEqual(answered.filter((question) => again.includes(question)), [], 'no attested answer is bought again')
  assert.deepEqual(asked['reference.test']!.filter((question) => !asked['moved.test']!.includes(question)), [], 'the old endpoint\'s are')
  assert.deepEqual(exchanges.upstream.unattested, { sourceId: 'trusted', baseUrl: 'https://moved.test/v1', answers: asked['moved.test']!.length })
  const published = await exchangesOf(exchanges)
  assert.equal(published.length, 2 + asked['moved.test']!.length)
  assert.ok(published.every(({ url }) => !url.startsWith('https://reference.test/')))
  const paid = 2 + asked['reference.test']!.length + asked['moved.test']!.length
  assert.equal(cost.requestCount, paid, 'every answer paid for is in the costs once')
  assert.equal(after.requestsUsed, buyer.asked.length + asked['reference.test']!.length + asked['moved.test']!.length)
})

test('a resumed calibration does not count the answers of a provider that referenceEndpoint no longer lists', async (context) => {
  const long = { ...referenceFixture('model-a', 40), provenance: bank.provenance, referenceModel: 'glm-5.3' }
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => ({ statusCode: 402 }))
  const { 'model-a': model } = config.models!
  let listed = ['first/fp8', 'second/fp8']
  const asked: string[][] = []
  const checkpointPath = join(buyer.dataDir, 'run.json')
  const calibrate = (maxNewRequests: number) => calibrateReferenceSets({
    model: MODEL, references: [long], passes: 1, buyerProxyPort: buyer.port, buyerDataDir: buyer.dataDir,
    config: {
      ...config, referenceBatchRetryCount: 0, models: { 'glm-5.3': { ...model, referenceProvider: { order: ['first/fp8', 'second/fp8'] } } },
      referenceEndpoint: { ...config.referenceEndpoint!, baseUrl: 'https://openrouter.ai/api/v1' },
    },
    checkpointPath, exchangesPath: join(buyer.dataDir, 'run.exchanges.json'), maxNewRequests, maxRequests: 100,
    fetchFn: async (url, init) => {
      if (!String(url).startsWith('https://openrouter.ai/')) return fetch(url, init)
      if (!String(url).endsWith('/chat/completions')) return Response.json({ data: { endpoints: listed.map((tag) => ({ tag, provider_name: tag })) } })
      const { order } = (JSON.parse(String(init?.body)) as { provider: { order: string[] } }).provider
      asked.push(order)
      return Response.json({ provider: order[0], choices: [{ message: { content: 'answer' }, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 2 } })
    },
  })
  await assert.rejects(calibrate(10), /request budget exhausted for this run/)
  const before = asked.length
  assert.ok(before > 1)
  listed = ['second/fp8']
  const { exchanges, calibrations, cost } = await calibrate(100)
  const after = asked.slice(before)
  assert.ok(after.every((order) => order.join() === 'second/fp8'))
  const attempts = calibrations[0]!.batches!.reduce((total, batch) => total + batch.attempts, 0)
  assert.ok(after.length >= attempts, `${after.length} requests to the new provider for ${attempts} attempts`)
  const calibrated = (await exchangesOf(exchanges) as unknown as Array<{ purpose: string; response: unknown }>).filter(({ purpose }) => purpose === 'calibration')
  assert.equal(calibrated.length, attempts)
  assert.ok(calibrated.every((exchange) => !JSON.stringify(exchange).includes('first/fp8')))
  assert.equal(cost.requestCount, asked.length, 'what the first one was paid stays in the costs')
  const { requestsUsed } = JSON.parse(await readFile(checkpointPath, 'utf8')) as { requestsUsed: number }
  assert.equal(requestsUsed, buyer.asked.length + asked.length, 'and in the request limit')
  // The same provider again: nothing is bought twice.
  assert.equal((await calibrate(100)).cost.requestCount, asked.length)
  assert.equal(asked.length, before + after.length)
})

test('a calibration that may move to referenceEndpoint asks nothing before that has a price of its own', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer')
  const { pricing: _pricing, ...unpriced } = config.models!['model-a']!
  await assert.rejects(calibrateReferenceSets({
    model: 'model-a', references: [bank], passes: 1, config: { ...config, models: { 'model-a': unpriced } }, buyerProxyPort: buyer.port, buyerDataDir: buyer.dataDir,
    checkpointPath: join(buyer.dataDir, 'run.json'), exchangesPath: join(buyer.dataDir, 'run.exchanges.json'), maxNewRequests: 100, maxRequests: 100,
  }), /no reference pricing is available for z-ai\/glm-5\.3/)
  assert.equal(buyer.asked.length, 0)
})

test('questions that wait while another one fails for good on the seller go to referenceEndpoint without being sent to the seller', async (context) => {
  const long = { ...referenceFixture('model-a', 40), provenance: bank.provenance }
  for (const waits of ['for a slot', 'for its next try'] as const) {
    const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => ({ statusCode: buyer.asked.length === 1 ? 400 : 503 }))
    const endpoint = endpointAnswering()
    let moved = (): void => {}
    const takeover = new Promise<void>((resolve) => { moved = resolve })
    let jobs = 0
    const checkpointPath = join(buyer.dataDir, 'run.json')
    await calibrateReferenceSets({
      model: 'model-a', references: [long], passes: 1, buyerProxyPort: buyer.port, buyerDataDir: buyer.dataDir, fetchFn: endpoint.fetchFn,
      config: { ...config, referenceRetryBaseDelayMs: 300, referenceBatchRetryCount: waits === 'for a slot' ? 0 : 1 }, checkpointPath, exchangesPath: join(buyer.dataDir, 'run.exchanges.json'), maxNewRequests: 100, maxRequests: 100,
      log: (line) => { if (line.includes('is asked at referenceEndpoint from now on')) moved() },
      requestLimiter: waits === 'for its next try' ? slots(4) : {
        run: async (_model, execute) => {
          if ((jobs += 1) > 1) await takeover
          return execute()
        },
        recordSuccess: () => {},
      },
    })
    const batches = new Set(endpoint.asked.map(questionOf)).size
    assert.ok(batches >= 4)
    assert.equal(buyer.asked.length, waits === 'for a slot' ? 1 : 4, `a question that waits ${waits}`)
    const { requestsUsed } = JSON.parse(await readFile(checkpointPath, 'utf8')) as { requestsUsed: number }
    assert.equal(requestsUsed, buyer.asked.length + endpoint.asked.length)
  }
})

test('while referenceEndpoint is being prepared to take over, the questions in the queue are not sent to the seller that failed', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => ({ statusCode: 402 }))
  const { 'model-a': model } = config.models!
  const asked = new Set<string>()
  await calibrateReferenceSets({
    model: MODEL, references: [{ ...referenceFixture('model-a', 100), provenance: bank.provenance, referenceModel: 'glm-5.3' }], passes: 1, buyerProxyPort: buyer.port, buyerDataDir: buyer.dataDir,
    config: { ...config, referenceBatchRetryCount: 0, models: { 'glm-5.3': { ...model, referenceProvider: { order: ['z-ai/fp8'] } } }, referenceEndpoint: { ...config.referenceEndpoint!, baseUrl: 'https://openrouter.ai/api/v1' } },
    checkpointPath: join(buyer.dataDir, 'run.json'), exchangesPath: join(buyer.dataDir, 'run.exchanges.json'), maxNewRequests: 100, maxRequests: 100, requestLimiter: slots(1),
    fetchFn: async (url, init) => {
      if (!String(url).startsWith('https://openrouter.ai/')) return fetch(url, init)
      if (!String(url).endsWith('/chat/completions')) {
        await new Promise((resolve) => { setTimeout(resolve, 300) })
        return Response.json({ data: { endpoints: [{ tag: 'z-ai/fp8', provider_name: 'Z.AI' }] } })
      }
      asked.add(questionOf(String(init?.body)))
      return Response.json({ choices: [{ message: { content: 'answer' }, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 2 } })
    },
  })
  assert.ok(asked.size >= 10)
  // The next question in the queue may get the slot of the one that failed before the takeover starts.
  assert.ok(buyer.asked.length <= 2, `${buyer.asked.length} questions were sent to the seller`)
})

test('a question whose seller is still being checked when another one fails for good on it is not sent to that seller', async (context) => {
  let fail = (): void => {}
  const failed = new Promise<void>((resolve) => { fail = resolve })
  let sent = (): void => {}
  const reached = new Promise<void>((resolve) => { sent = resolve })
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => ({ statusCode: 402 }))
  let hold = false
  const control = holdingControl(() => hold)
  const endpoint = endpointAnswering()
  let jobs = 0
  const checkpointPath = join(buyer.dataDir, 'run.json')
  await within(calibrateReferenceSets({
    model: 'model-a', references: [{ ...referenceFixture('model-a', 20), provenance: bank.provenance }], passes: 1, buyerProxyPort: buyer.port, buyerDataDir: buyer.dataDir,
    config: { ...config, referenceBatchRetryCount: 0 }, checkpointPath, exchangesPath: join(buyer.dataDir, 'run.exchanges.json'), maxNewRequests: 100, maxRequests: 100,
    fetchFn: async (url, init) => {
      if (String(url).startsWith('https://reference.test/')) return endpoint.fetchFn(url, init)
      if (String(url).endsWith('/chat/completions') && !hold) {
        // The check the first question rested on is too old for the second one.
        const now = performance.now.bind(performance)
        context.mock.method(performance, 'now', () => now() + 61_000)
        hold = true
        sent()
        await failed
      }
      return control.fetchFn(url, init)
    },
    log: (line) => { if (line.includes('is asked at referenceEndpoint from now on')) control.release() },
    requestLimiter: {
      run: async (_model, execute) => {
        if ((jobs += 1) === 2) {
          await reached
          void control.waiting.then(fail)
        }
        return execute()
      },
      recordSuccess: () => {},
    },
  }), 'the calibration')
  assert.equal(control.calls() > 0, true)
  assert.equal(buyer.asked.length, 1, 'only the question that failed')
  assert.equal(new Set(endpoint.asked.map(questionOf)).size, 2)
  const { requestsUsed } = JSON.parse(await readFile(checkpointPath, 'utf8')) as { requestsUsed: number }
  assert.equal(requestsUsed, 1 + endpoint.asked.length, 'the question that was not sent took nothing from the budget')
})

test('referenceEndpoint is asked with the audit rules\' thinking setting for it, and with its fallback when it refuses that', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => ({ statusCode: 503 }))
  const asked: Array<{ reasoning?: { effort?: string }; provider?: unknown }> = []
  const { 'model-a': model } = config.models!
  const { exchanges } = await calibrateReferenceSets({
    model: MODEL, references: [{ ...bank, referenceModel: 'glm-5.3' }], passes: 1, buyerProxyPort: buyer.port, buyerDataDir: buyer.dataDir,
    config: { ...config, models: { 'glm-5.3': { ...model, referenceProvider: { order: ['z-ai/fp8'] } } }, referenceEndpoint: { ...config.referenceEndpoint!, baseUrl: 'https://openrouter.ai/api/v1' } },
    checkpointPath: join(buyer.dataDir, 'run.json'), exchangesPath: join(buyer.dataDir, 'run.exchanges.json'), maxNewRequests: 100, maxRequests: 100,
    fetchFn: async (url, init) => {
      if (!String(url).startsWith('https://openrouter.ai/')) return fetch(url, init)
      if (!String(url).endsWith('/chat/completions')) return Response.json({ data: { endpoints: [{ tag: 'z-ai/fp8', provider_name: 'Z.AI' }] } })
      const body = JSON.parse(String(init?.body)) as (typeof asked)[number]
      asked.push(body)
      return body.reasoning?.effort === 'low'
        ? new Response('{"error":{"message":"unsupported effort"}}', { status: 400 })
        : Response.json({ choices: [{ message: { content: 'answer' }, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 2 } })
    },
  })
  assert.deepEqual([...new Set(asked.map(({ reasoning }) => reasoning?.effort))], ['low', 'minimal'])
  assert.equal(asked.filter(({ reasoning }) => reasoning?.effort === 'low').length, 1)
  assert.ok(asked.length > 2 && asked.every(({ provider }) => provider !== undefined))
  const unproven = (await exchangesOf(exchanges)).filter(({ attestation }) => attestation === undefined).length
  assert.equal(unproven, asked.length - 1, 'all but the refused request')
  assert.equal(exchanges.upstream.unattested?.answers, unproven, 'the check of the setting is counted too')
})

test('a seller that raises its price over the maximum is asked nothing more', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer')
  assert.equal((await countTokens(oracleOn(buyer)))[0]!.inputTokens, 7)
  buyer.reprice({ inputUsdPerMillion: 51, outputUsdPerMillion: 72 })
  const [refused] = await countTokens(oracleOn(buyer))
  assert.match(refused!.failure!, /none offers reference-service for at most \$1\/\$2/)
  assert.equal(buyer.asked.length, 1)
})

/** `fetch`, except that `change` may answer instead, by the request's path. */
const fetchBut = (change: (path: string, init?: RequestInit) => Response | null | Promise<Response | null>, send = fetch): typeof fetch => async (input, init) => {
  const { pathname, search } = new URL(String(input))
  return await change(pathname + search, init) ?? send(input, init)
}
const calibrateOn = (buyer: TeeBuyer, fetchFn: typeof fetch = fetch) => calibrateReferenceSets({
  model: 'model-a', references: [bank], passes: 1, config, buyerProxyPort: buyer.port, buyerDataDir: buyer.dataDir, fetchFn,
  checkpointPath: join(buyer.dataDir, 'run.json'), exchangesPath: join(buyer.dataDir, 'run.exchanges.json'), maxNewRequests: 100, maxRequests: 100,
})

test('an answer that was paid is not bought again when its attestation cannot be read', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer', { others: [
    { peerId: 'f'.repeat(40), verdict: attestedVerdict('glm-5.3', nonce('b')), pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } },
  ] })
  await countTokens(oracleOn(buyer))
  buyer.asked.length = 0
  // The seller is attested again, so the next answer's round is one the audit has not judged yet.
  await buyer.reattest(attestedVerdict('glm-5.3', nonce('c')))
  const [lost] = (await askOn(buyer, { config, fetchFn: fetchBut((path) => path.startsWith('/_antseed/verification') ? new Response('busy', { status: 503 }) : null, toOlderBuyer) })).results
  assert.match(lost!.failure!, /an answer was received but its attestation is not proven/)
  assert.equal(lost!.inputTokens, null)
  assert.equal(buyer.asked.length, 1, 'asked once, not once per try or seller')
})

test('an answer counts by the attestation round it was sent on, also when a newer one has replaced it', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer')
  const [counted] = (await askOn(buyer, { config, fetchFn: async (url, init) => {
    if (!String(url).endsWith('/chat/completions')) return fetch(url, init)
    // The check before the question saw another round than the one it is sent on.
    await buyer.reattest(attestedVerdict('glm-5.3', nonce('b')))
    const reply = await toOlderBuyer(url, init)
    await buyer.reattest(attestedVerdict('glm-5.3', nonce('c')))
    return reply
  } })).results
  assert.deepEqual([counted!.inputTokens, counted!.attestation, counted!.failure], [7, nonce('b'), null])
  assert.equal(buyer.asked.length, 1)
})

test('a slow answer counts although many other rounds are used before it ends', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), async (prompt) => {
    if (prompt !== 'count me') return 'answer'
    for (let index = 0; index < 40; index += 1) {
      await buyer.reattest(attestedVerdict('glm-5.3', String(index).padStart(64, '0')))
      const other = await fetch(`http://127.0.0.1:${buyer.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-antseed-pin-peer': TEE_PEER, 'x-antseed-require-tee': '1' },
        body: JSON.stringify({ model: TEE_SERVICE, messages: [{ role: 'user', content: 'another question' }] }),
      })
      assert.equal(other.headers.get('x-antseed-tee-attestation'), String(index).padStart(64, '0'))
      await other.text()
    }
    return 'answer'
  })
  const [counted] = (await askOn(buyer, { config, fetchFn: async (url, init) => {
    // The check before the question saw another round than the one it is sent on.
    if (String(url).endsWith('/chat/completions')) await buyer.reattest(attestedVerdict('glm-5.3', nonce('b')))
    return toOlderBuyer(url, init)
  } })).results
  assert.deepEqual([counted!.inputTokens, counted!.attestation, counted!.failure], [7, nonce('b'), null])
  assert.equal(buyer.asked.length, 41)
})

/** `fetch` for a calibration whose seller's attestation cannot be looked up any more once it has given an answer. */
const losingProofs = (buyer: TeeBuyer) => endpointAnswering((path) =>
  path.startsWith('/_antseed/verification') && buyer.asked.length > 0 ? new Response('busy', { status: 503 }) : null, toOlderBuyer)

test('a calibration question that was paid but whose attestation cannot be read is asked nowhere again, only the next ones go to referenceEndpoint', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer')
  await countTokens(oracleOn(buyer))
  buyer.asked.length = 0
  await buyer.reattest(attestedVerdict('glm-5.3', nonce('c')))
  const endpoint = losingProofs(buyer)
  const long = { ...referenceFixture('model-a', 40), provenance: bank.provenance }
  const calibrate = () => calibrateReferenceSets({
    model: 'model-a', references: [long], passes: 1, config, buyerProxyPort: buyer.port, buyerDataDir: buyer.dataDir, fetchFn: endpoint.fetchFn,
    requestLimiter: slots(1), checkpointPath: join(buyer.dataDir, 'run.json'), exchangesPath: join(buyer.dataDir, 'run.exchanges.json'), maxNewRequests: 100, maxRequests: 100,
  })
  const { calibrations, cost, exchanges } = await calibrate()
  const paid = buyer.asked.map(({ body }) => JSON.stringify(body.messages))
  assert.ok(paid.length === 1 && endpoint.asked.length > 0, `${paid.length} on the seller, ${endpoint.asked.length} at referenceEndpoint`)
  const asked = endpoint.asked.map(questionOf)
  assert.deepEqual(paid.filter((question) => asked.includes(question)), [], 'no paid question is sent again')
  assert.equal(new Set([...paid, ...asked]).size, paid.length + new Set(asked).size)
  assert.ok(calibrations[0]!.batches!.some(({ attempts }) => attempts === 1), 'the lost question is one attempt')
  assert.equal(cost.requestCount, paid.length + endpoint.asked.length, 'what the lost answer cost is counted')
  assert.equal(exchanges.upstream.unattested!.answers, endpoint.asked.length)
  assert.equal((await exchangesOf(exchanges)).length, endpoint.asked.length, 'an answer without a proof is no evidence')
  // The next run finds the lost question in the checkpoint.
  const bought = [buyer.asked.length, endpoint.asked.length]
  await calibrate()
  assert.deepEqual([buyer.asked.length, endpoint.asked.length], bought)
})

/** The right answers to a calibration question of `referenceFixture`. */
const rightAnswers = (prompt: string): string => [...prompt.matchAll(/test value (\d+) is/g)].map(([, value], index) => `(${index + 1}) ${value}`).join('\n')

test('a calibration counts a paid answer without token usage, with what it cost, and asks its question nowhere again', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), (prompt) => ({ content: rightAnswers(prompt), omitsUsage: true }), { others: [
    { peerId: 'f'.repeat(40), verdict: attestedVerdict('glm-5.3', nonce('b')), pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } },
  ] })
  const { fetchFn: paying, charges } = countingCharges()
  const endpoint = endpointAnswering()
  const calibrate = () => calibrateReferenceSets({
    model: 'model-a', references: [{ ...referenceFixture('model-a', 40), provenance: bank.provenance }], passes: 1, config, buyerProxyPort: buyer.port, buyerDataDir: buyer.dataDir,
    fetchFn: (url, init) => String(url).startsWith('https://reference.test/') ? endpoint.fetchFn(url, init) : paying(url, init),
    checkpointPath: join(buyer.dataDir, 'run.json'), exchangesPath: join(buyer.dataDir, 'run.exchanges.json'), maxNewRequests: 100, maxRequests: 100,
  })
  const { calibrations, cost } = await calibrate()
  assert.equal(endpoint.asked.length, 0, 'referenceEndpoint is asked nothing')
  assert.ok(buyer.asked.length > 1 && calibrations[0]!.batches!.every(({ attempts }) => attempts === 1))
  assert.equal(new Set(buyer.asked.map(({ body }) => JSON.stringify(body.messages))).size, buyer.asked.length)
  assert.deepEqual([...new Set(buyer.asked.map(({ peerId }) => peerId))], [TEE_PEER])
  assert.ok(charges.every((charge) => charge > 0))
  assert.deepEqual([cost.requestCount, Number(cost.totalUsdMicros)], [buyer.asked.length, charges.reduce((total, charge) => total + charge, 0)])
  assert.ok(cost.models[0]!.inputTokens > 0 && cost.models[0]!.outputTokens > 0, 'the tokens it was billed by')
  const asked = buyer.asked.length
  await calibrate()
  assert.deepEqual([buyer.asked.length, endpoint.asked.length], [asked, 0])
})

test('a paid reply without text or token usage is recorded with the tokens the buyer was billed by', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')),
    () => ({ raw: '{"choices":[{"message":{"content":""},"finish_reason":"length"}]}' }))
  const billed = { inputTokens: 0, outputTokens: 0, costUsdMicros: 0 }
  const fetchFn: typeof fetch = async (url, init) => {
    const reply = await fetch(url, init)
    if (!String(url).endsWith('/chat/completions')) return reply
    const headers = new Headers(reply.headers)
    // The buyer's bill for hidden thinking.
    headers.set('x-antseed-output-tokens', '50')
    headers.set('x-antseed-estimated-cost-usd', '0.000125')
    billed.inputTokens += Number(headers.get('x-antseed-input-tokens'))
    billed.outputTokens += 50
    billed.costUsdMicros += 125
    return new Response(await reply.arrayBuffer(), { status: reply.status, headers })
  }
  const { cost } = await calibrateOn(buyer, fetchFn)
  assert.ok(buyer.asked.length > 0 && billed.inputTokens > 0)
  type Paid = Record<keyof typeof billed, string | number>
  const { responses, uncounted } = JSON.parse(await readFile(join(buyer.dataDir, 'run.json'), 'utf8')) as { responses: Record<string, Paid>; uncounted?: Paid[] }
  const kept = [...Object.values(responses), ...uncounted ?? []]
  const total = (field: keyof typeof billed): number => kept.reduce((sum, paid) => sum + Number(paid[field]), 0)
  assert.deepEqual({ inputTokens: total('inputTokens'), outputTokens: total('outputTokens'), costUsdMicros: total('costUsdMicros') }, billed)
  assert.deepEqual([cost.models[0]!.inputTokens, cost.models[0]!.outputTokens, cost.totalUsdMicros], [billed.inputTokens, billed.outputTokens, String(billed.costUsdMicros)])
})

test('a check that needs the token usage of an answer does not buy a paid one again that has none', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => ({ content: 'answer', omitsUsage: true }))
  const [counted] = await countTokens(oracleOn(buyer))
  assert.equal(counted!.inputTokens, null)
  assert.equal(buyer.asked.length, 1)
  const { results: [replied] } = await oracleOn(buyer).replies(bank, { contents: ['three'], maxTokens: 16 }, { limiter: createReferenceRequestLimiter(config) })
  assert.deepEqual([replied!.response, replied!.tries], [null, 1])
  assert.match(replied!.failure!, /omitted token usage/)
  assert.equal(buyer.asked.length, 2)
})

/** A seller's 200 that says it failed, as its client gets it from a chat seller (200) and translated from an Anthropic one (424). */
const FAILED_REPLIES = [
  { status: 200, protocol: undefined, path: 'chat/completions', failed: (isCharged: boolean) => JSON.stringify({
    error: { code: 502, message: 'upstream failed' }, ...(isCharged ? { usage: { prompt_tokens: 70, completion_tokens: 20 } } : {}),
  }), answered: (text: string) => JSON.stringify({ choices: [{ message: { content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 2 } }) },
  { status: 424, protocol: 'anthropic-messages', path: 'messages', failed: (isCharged: boolean) => JSON.stringify({
    type: 'error', error: { type: 'api_error', message: 'upstream failed' }, ...(isCharged ? { usage: { input_tokens: 70, output_tokens: 20 } } : {}),
  }), answered: (text: string) => JSON.stringify({
    id: 'm', type: 'message', role: 'assistant', model: 'glm-5.3', content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 7, output_tokens: 2 },
  }) },
] as const

for (const { status, protocol, path, failed, answered } of FAILED_REPLIES) {
  const url = `${VENICE}/v1/${path}`
  const upstream = { protocol: protocol ?? 'openai-chat-completions', endpoint: url, model: 'glm-5.3' }
  const on = enrolledOn(`trusted:antseed-tee:${url}:glm-5.3`, upstream)
  const verdict = (digit: string) => attestedVerdict('glm-5.3', nonce(digit), { provider: { endpoint: { protocol: upstream.protocol, url } } })
  const next = 'f'.repeat(40)
  const calibrated = async (context: TestContext, options: { isCharged: boolean; hasOther: boolean; fails: (asked: number) => boolean }) => {
    const buyer = await startTeeBuyer(context, verdict('a'), (prompt) => ({ raw: options.fails(buyer.asked.length) ? failed(options.isCharged) : answered(rightAnswers(JSON.stringify(prompt))) }), {
      ...(protocol ? { protocol } : {}),
      others: options.hasOther ? [{ peerId: next, verdict: verdict('b'), pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } }] : [],
    })
    buyer.reprice({ inputUsdPerMillion: 0.5, outputUsdPerMillion: 1 })
    const { fetchFn: paying, charges } = countingCharges()
    const statuses: number[] = []
    const endpoint = endpointAnswering()
    const calibrate = () => calibrateReferenceSets({
      model: 'model-a', references: [{ ...referenceFixture('model-a', 40), provenance: on.provenance }], passes: 1, config, buyerProxyPort: buyer.port, buyerDataDir: buyer.dataDir,
      requestLimiter: slots(1), checkpointPath: join(buyer.dataDir, 'run.json'), exchangesPath: join(buyer.dataDir, 'run.exchanges.json'), maxNewRequests: 100, maxRequests: 100,
      fetchFn: async (input, init) => {
        if (String(input).startsWith('https://reference.test/')) return endpoint.fetchFn(input, init)
        const reply = await paying(input, init)
        if (String(input).endsWith('/chat/completions')) statuses.push(reply.status)
        return reply
      },
    })
    const result = await calibrate()
    return { ...result, buyer, charges, statuses, endpoint, calibrate, questions: buyer.asked.map(({ body }) => JSON.stringify(body.messages)) }
  }

  test(`a question whose seller charged for an error (${status}) is asked nowhere again, its cost is kept, and the next ones go to another seller`, async (context) => {
    const { buyer, charges, statuses, endpoint, calibrate, questions, calibrations, cost } = await calibrated(context, { isCharged: true, hasOther: true, fails: (asked) => asked === 1 })
    assert.equal(statuses[0], status)
    assert.ok(charges[0]! > 0)
    assert.ok(questions.length > 1 && new Set(questions).size === questions.length, 'every question is asked once')
    assert.deepEqual(buyer.asked.map(({ peerId }) => peerId), [TEE_PEER, ...questions.slice(1).map(() => next)])
    assert.equal(endpoint.asked.length, 0)
    assert.ok(calibrations[0]!.batches!.length === questions.length)
    assert.deepEqual([cost.requestCount, Number(cost.totalUsdMicros)], [questions.length, charges.reduce((total, charge) => total + charge, 0)])
    await calibrate()
    assert.deepEqual([buyer.asked.length, endpoint.asked.length], [questions.length, 0], 'nor by the next run')
  })

  test(`when the only seller charges for an error (${status}), the next questions go to referenceEndpoint`, async (context) => {
    const { charges, endpoint, questions, cost } = await calibrated(context, { isCharged: true, hasOther: false, fails: () => true })
    // The next question in the queue may get the slot of the one that failed before the takeover starts.
    assert.ok(questions.length <= 2 && new Set(questions).size === questions.length, `${questions.length} questions were sent to the seller`)
    assert.ok(endpoint.asked.length > 0)
    const factsIn = (text: string) => [...text.matchAll(/test value (\d+) is/g)].map(([, value]) => value).sort().join()
    const lost = questions.map(factsIn)
    assert.ok(lost.every(Boolean) && endpoint.asked.every((body) => !lost.includes(factsIn(body))), 'no question that was paid for is asked there')
    assert.equal(cost.requestCount, questions.length + endpoint.asked.length)
    assert.ok(charges.every((charge) => charge > 0))
  })

  test(`a question whose seller failed without a charge (${status}) is asked again`, async (context) => {
    const { charges, statuses, endpoint, questions, calibrations } = await calibrated(context, { isCharged: false, hasOther: true, fails: (asked) => asked === 1 })
    assert.deepEqual([statuses[0], charges[0]], [status, 0])
    assert.equal(questions.filter((question) => question === questions[0]).length, 2)
    assert.equal(new Set(questions).size, questions.length - 1)
    assert.equal(questions.length, calibrations[0]!.batches!.length + 1)
    assert.equal(endpoint.asked.length, 0)
  })

  test(`a check asks a question again after an error (${status}) only when its seller did not charge for it`, async (context) => {
    for (const isCharged of [true, false]) {
      const buyer = await startTeeBuyer(context, verdict('a'), () => ({ raw: failed(isCharged) }), protocol ? { protocol } : {})
      const [counted] = await countTokens(oracleOn(buyer), on)
      assert.equal(counted!.inputTokens, null)
      assert.equal(buyer.asked.length, isCharged ? 1 : 3)
      buyer.asked.length = 0
      const { results: [replied] } = await oracleOn(buyer).replies(on, { contents: ['three'], maxTokens: 16 }, { limiter: createReferenceRequestLimiter(config) })
      assert.equal(replied!.response, null)
      assert.equal(buyer.asked.length, isCharged ? 1 : 3)
    }
  })
}

/** Makes the time limits and the clock of a test run `factor` times as fast. */
function speedUp(context: TestContext, factor: number): void {
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  context.mock.method(AbortSignal, 'timeout', (ms: number) => timeout(Math.ceil(ms / factor)))
  const now = performance.now.bind(performance)
  const start = now()
  context.mock.method(performance, 'now', () => start + (now() - start) * factor)
}

/** `fetch`, except that each look at the attestation of the `slow` sellers takes `delayMs`, without it for ever; `checked`: whose was looked up. */
function slowChecks(slow: readonly string[], delayMs?: number) {
  const checked: string[] = []
  const fetchFn = fetchBut((path, init) => {
    if (!path.startsWith('/_antseed/verification')) return null
    const peerId = /\?peerId=(\w+)$/.exec(path)?.[1] ?? (JSON.parse(String(init?.body)) as { peerId: string }).peerId
    if (checked.at(-1) !== peerId) checked.push(peerId)
    if (!slow.includes(peerId)) return null
    return new Promise<null>((resolve, reject) => {
      if (delayMs !== undefined) setTimeout(() => resolve(null), delayMs)
      init!.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
  })
  return { fetchFn, checked }
}

test('cheaper sellers whose attestation check stalls leave time for the one that qualifies, and are tried after it from then on', async (context) => {
  const stalled = ['1', '2', '3'].map((digit) => digit.repeat(40))
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer', {
    others: ['1', '2', '3'].map((digit) => other(digit, 0.1, attestedVerdict('glm-5.3', nonce(digit)))),
  })
  // Attested already: the buyer starts only one check per second, which is not speeded up.
  await buyer.reattest(attestedVerdict('glm-5.3', nonce('a')))
  // The search's 90 seconds become 3.
  speedUp(context, 30)
  const search = { baseUrl: `http://127.0.0.1:${buyer.port}/v1`, service: TEE_SERVICE, upstreamModel: MODEL, dataDir: buyer.dataDir, maxPrice: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } }
  const first = slowChecks(stalled)
  assert.equal((await findTeeSeller(search, first.fetchFn, undefined, true)).peerId, TEE_PEER)
  assert.deepEqual(first.checked, [...stalled, TEE_PEER])
  const second = slowChecks(stalled)
  assert.equal((await findTeeSeller(search, second.fetchFn, undefined, true)).peerId, TEE_PEER)
  assert.deepEqual(second.checked, [TEE_PEER])
})

test('a seller alone has the whole search for its check, and is tried after the others once that ran out', async (context) => {
  const cheap = '1'.repeat(40)
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer', { others: [other('1', 0.1, attestedVerdict('glm-5.3', nonce('b')))] })
  // Attested already: the buyer starts only one check per second, which is not speeded up.
  await buyer.reattest(attestedVerdict('glm-5.3', nonce('a')))
  // The search's 90 seconds become 1.5. The buyer needs 35 for each of the three requests of a check.
  speedUp(context, 60)
  const search = { baseUrl: `http://127.0.0.1:${buyer.port}/v1`, service: TEE_SERVICE, upstreamModel: MODEL, dataDir: buyer.dataDir, maxPrice: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } }
  const alone = slowChecks([cheap], 35_000 / 60)
  await assert.rejects(findTeeSeller(search, async (url, init) => {
    const reply = await alone.fetchFn(url, init)
    if (!String(url).includes('/_antseed/peers?')) return reply
    const { peers } = await reply.json() as { peers: Array<{ peerId: string }> }
    return Response.json({ peers: peers.filter(({ peerId }) => peerId === cheap) })
  }, undefined, true), /took too long/)
  assert.deepEqual(alone.checked, [cheap])
  const both = slowChecks([cheap])
  assert.equal((await findTeeSeller(search, both.fetchFn, undefined, true)).peerId, TEE_PEER)
  assert.deepEqual(both.checked, [TEE_PEER])
})

test('a seller that failed only the check before it was chosen still counts as another one for the next questions', async (context) => {
  const backup = '1'.repeat(40)
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer', { others: [other('1', 0.1, attestedVerdict('glm-5.3', nonce('b')))] })
  const search = { baseUrl: `http://127.0.0.1:${buyer.port}/v1`, service: TEE_SERVICE, upstreamModel: MODEL, dataDir: buyer.dataDir, maxPrice: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } }
  const busy = fetchBut((path) => path.includes(`peerId=${backup}`) ? new Response('busy', { status: 503 }) : null)
  const inUse = await findTeeSeller(search, busy, undefined, true)
  assert.equal(inUse.peerId, TEE_PEER)
  dropTeeSeller(search, inUse)
  assert.equal(await hasOtherTeeSeller(search, fetch), true)
  assert.equal((await findTeeSeller(search, fetch)).peerId, backup)
})

test('sellers whose attestation cannot be read share one time limit for the search', async (context) => {
  const others = ['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((digit) => ({
    peerId: digit.repeat(40), verdict: attestedVerdict('glm-5.3', nonce(digit)), pricing: { inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.1 },
  }))
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer', { others })
  // 90 seconds for the search and 20 for a seller become 900 and 200 ms.
  speedUp(context, 100)
  const { fetchFn, calls } = holdingControl(() => true)
  const search = { baseUrl: `http://127.0.0.1:${buyer.port}/v1`, service: TEE_SERVICE, upstreamModel: MODEL, dataDir: buyer.dataDir, maxPrice: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } }
  await assert.rejects(findTeeSeller(search, fetchFn, undefined, true), (error: Error & { retryable?: boolean }) => /took too long/.test(error.message) && error.retryable === true)
  assert.ok(calls() <= 5, `${calls()} of 10 sellers were checked`)
})

for (const what of ['price limit', 'buyer port']) {
  test(`a calibration resumed with another ${what} keeps its lost question, its request limit and its costs`, async (context) => {
    const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), rightAnswers)
    const long = { ...referenceFixture('model-a', 20), provenance: bank.provenance }
    const calibrate = (change: Partial<Parameters<typeof calibrateReferenceSets>[0]>) => calibrateReferenceSets({
      model: 'model-a', references: [long], passes: 1, config, buyerProxyPort: buyer.port, buyerDataDir: buyer.dataDir, requestLimiter: slots(1),
      checkpointPath: join(buyer.dataDir, 'run.json'), exchangesPath: join(buyer.dataDir, 'run.exchanges.json'), maxNewRequests: 100, maxRequests: 2, ...change,
    })
    await assert.rejects(calibrate({ maxNewRequests: 1, fetchFn: losingAnswer(() => true).fetchFn }), /request budget exhausted for this run/)
    assert.equal(buyer.asked.length, 1)
    const { 'model-a': model } = config.models!
    const dearer = { ...config, models: { 'model-a': { ...model, upstream: { ...model!.upstream!, pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 3 } } } } }
    const other = await onOtherPort(buyer)
    const { calibrations, cost, exchanges } = await calibrate(what === 'price limit' ? { config: dearer } : { buyerProxyPort: other.port, fetchFn: other.fetchFn })
    assert.equal(new Set(buyer.asked.map(({ body }) => JSON.stringify(body.messages))).size, 2, 'no question is bought twice')
    assert.equal(buyer.asked.length, 2, 'the limit of 2 requests holds')
    assert.deepEqual([calibrations[0]!.hamming, calibrations[0]!.total], [0, 10])
    assert.deepEqual([cost.requestCount, cost.totalUsdMicros], [2, String(2 * (7 + 2 * 2))])
    assert.equal((await exchangesOf(exchanges)).length, 1)
  })
}

test('a lost question that a resumed calibration does not ask again is still in its costs', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), rightAnswers)
  const path = join(buyer.dataDir, 'run.json')
  const calibrate = () => calibrateReferenceSets({
    model: 'model-a', references: [bank], passes: 1, config, buyerProxyPort: buyer.port, buyerDataDir: buyer.dataDir,
    checkpointPath: path, exchangesPath: join(buyer.dataDir, 'run.exchanges.json'), maxNewRequests: 100, maxRequests: 100,
  })
  assert.equal((await calibrate()).cost.requestCount, 1)
  const saved = JSON.parse(await readFile(path, 'utf8')) as { responses: Record<string, Record<string, unknown>> }
  const { content: _content, finishReason: _finishReason, ...paid } = Object.values(saved.responses)[0]!
  const lost = { ...paid, outcome: 'unproven', detail: 'not readable' }
  await writeFile(path, JSON.stringify({ ...saved, responses: { ...saved.responses, 'another question': lost } }))
  assert.equal((await calibrate()).cost.requestCount, 2)
  // Kept under the key of its own answer, it is as lost.
  await writeFile(path, JSON.stringify({ ...saved, responses: { [Object.keys(saved.responses)[0]!]: lost } }))
  const { calibrations, cost } = await calibrate()
  assert.deepEqual([calibrations[0]!.total, cost.requestCount], [0, 1])
  assert.equal(buyer.asked.length, 1)
})

test('a question that waits for its own earlier answer is not sent when that is lost, and is when it counts', async (context) => {
  for (const [lose, sends, scored] of [[true, 4, 30], [false, 5, 50]] as const) {
    for (const count of [1, 5]) {
      const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), rightAnswers)
      const asked: string[] = []
      const plain: typeof fetch = async (url, init) => {
        if (String(url).endsWith('/chat/completions')) asked.push(questionOf(String(init?.body)))
        return fetch(url, init)
      }
      const calibrate = (fetchFn: typeof fetch, run: string) => calibrateReferenceSets({
        model: 'model-a', references: [bank], passes: 5, config, buyerProxyPort: buyer.port, buyerDataDir: buyer.dataDir, fetchFn, requestLimiter: slots(count),
        checkpointPath: join(buyer.dataDir, `${run}.json`), exchangesPath: join(buyer.dataDir, `${run}.exchanges.json`), maxNewRequests: 100, maxRequests: 100,
      })
      await calibrate(plain, 'plain')
      // Two of the five passes over these questions ask in the same words.
      const twice = asked.find((question, index) => asked.indexOf(question) !== index)
      assert.ok(twice !== undefined && new Set(asked).size === 4)
      buyer.asked.length = 0
      const losing = losingAnswer((body) => lose && questionOf(body) === twice)
      const endpoint: string[] = []
      const { calibrations } = await calibrate(async (url, init) => {
        if (!String(url).startsWith('https://reference.test/')) return losing.fetchFn(url, init)
        endpoint.push(questionOf(String(init?.body)))
        return Response.json({ choices: [{ message: { content: rightAnswers(String(init?.body)) }, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 2 } })
      }, 'losing')
      const sent = [...buyer.asked.map(({ body }) => JSON.stringify(body.messages)), ...endpoint]
      assert.equal(sent.filter((question) => question === twice).length, lose ? 1 : 2)
      assert.equal(sent.length, sends)
      assert.equal(calibrations[0]!.total, scored)
    }
  }
})

test('a refused answer that was paid is in the costs, also after a restart, although its question is asked of another source', async (context) => {
  for (const what of ['its seller moved to another upstream', 'its attestation is not named']) {
    const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), rightAnswers, { namesAttestation: what !== 'its attestation is not named' })
    if (what === 'its seller moved to another upstream') {
      await countTokens(oracleOn(buyer))
      buyer.asked.length = 0
      await buyer.reattest(attestedVerdict('glm-5.3', nonce('c'), { provider: { baseUrl: 'https://upstream.example' } }))
    }
    const endpoint = endpointAnswering(undefined, toOlderBuyer)
    for (let run = 0; run < 2; run += 1) {
      const { cost, exchanges } = await calibrateOn(buyer, endpoint.fetchFn)
      assert.equal(buyer.asked.length, 1, what)
      const sent = buyer.asked.length + endpoint.asked.length
      assert.deepEqual([cost.requestCount, cost.totalUsdMicros], [sent, String(sent * (7 + 2 * 2))], what)
      assert.equal((await exchangesOf(exchanges)).length, endpoint.asked.length, 'a refused answer is no evidence')
    }
  }
})

test('a calibration whose seller check never ends in time stops with its checkpoint when referenceEndpoint cannot be reached either', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer')
  const quick = { ...bank, queryProfile: { ...bank.queryProfile, requestTimeoutMs: 100 } }
  const checkpointPath = join(buyer.dataDir, 'run.json')
  const saved = async () => JSON.parse(await readFile(checkpointPath, 'utf8')) as { requestsUsed: number; responses: Record<string, unknown> }
  const calibrate = (fetchFn: typeof fetch, maxNewRequests = 100, references = [quick]) => calibrateReferenceSets({
    model: 'model-a', references, passes: 1, config, buyerProxyPort: buyer.port, buyerDataDir: buyer.dataDir, fetchFn, requestLimiter: slots(1),
    checkpointPath, exchangesPath: join(buyer.dataDir, 'run.exchanges.json'), maxNewRequests, maxRequests: 100,
  })
  // With time enough: only the run after it is to be late.
  await assert.rejects(calibrate(fetch, 1, [bank]), /request budget exhausted for this run/)
  const before = await saved()
  assert.equal(Object.keys(before.responses).length, 1)
  // The attestation is due again, and its check hangs.
  const now = performance.now.bind(performance)
  context.mock.method(performance, 'now', () => now() + 61_000)
  const stalled = holdingControl(() => true)
  const unreachable: typeof fetch = async (url, init) => {
    if (String(url).startsWith('https://reference.test/')) throw Object.assign(new Error('no connection'), { code: 'ECONNREFUSED' })
    return stalled.fetchFn(url, init)
  }
  await assert.rejects(calibrate(unreachable), /choosing and checking the reference seller timed out after 100ms/)
  assert.ok(stalled.calls() > 0)
  assert.equal(buyer.asked.length, 1, 'no question was sent')
  assert.deepEqual((await saved()).responses, before.responses, 'the paid answer is kept, and no question is recorded as unanswered')
  stalled.release()
})

test('a calibration records what the seller charged, not the maximum price', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer')
  buyer.reprice({ inputUsdPerMillion: 0.5, outputUsdPerMillion: 1 })
  const { cost } = await calibrateOn(buyer)
  assert.equal(cost.totalUsdMicros, String(buyer.asked.length * Math.ceil(7 * 0.5 + 2 * 1)))
})

test('a calibration records what the buyer paid for a reply with cached input', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => (
    { content: 'answer', prompt_tokens: 1_000, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 900 } }
  ))
  buyer.reprice({ inputUsdPerMillion: 1, outputUsdPerMillion: 1, cachedInputUsdPerMillion: 0.1 })
  const { cost } = await calibrateOn(buyer)
  assert.equal(cost.totalUsdMicros, String(buyer.asked.length * (100 + 90 + 2)))
})

test('a seller that cannot be checked takes nothing from the request budget', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer')
  const endpoint = endpointAnswering((path) => path.startsWith('/_antseed/verification') ? new Response('busy', { status: 503 }) : null)
  await calibrateOn(buyer, endpoint.fetchFn)
  const used = async () => (JSON.parse(await readFile(join(buyer.dataDir, 'run.json'), 'utf8')) as { requestsUsed: number }).requestsUsed
  assert.equal(buyer.asked.length, 0)
  assert.equal(await used(), endpoint.asked.length)
})

test('when the seller in use moves to another upstream, another one takes over, and every answer it gave until then is dropped', async (context) => {
  const next = 'f'.repeat(40)
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer', { others: [
    { peerId: next, verdict: attestedVerdict('glm-5.3', nonce('b')), pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } },
  ] })
  assert.equal((await countTokens(oracleOn(buyer)))[0]!.attestation, nonce('a'))
  buyer.asked.length = 0
  await buyer.reattest(attestedVerdict('glm-5.3', nonce('c'), { provider: { baseUrl: 'https://upstream.example' } }))
  const { cost, exchanges } = await calibrateReferenceSets({
    model: 'model-a', references: [bank], passes: 1, config, buyerProxyPort: buyer.port, buyerDataDir: buyer.dataDir,
    checkpointPath: join(buyer.dataDir, 'run.json'), exchangesPath: join(buyer.dataDir, 'run.exchanges.json'), maxNewRequests: 100, maxRequests: 100,
  }).catch(async () => { throw new Error('the calibration did not go on') })
  assert.ok(cost && exchanges)
  assert.ok(buyer.asked.some(({ peerId }) => peerId === next))
  const kept = await readFile(join(buyer.dataDir, 'run.exchanges.json'), 'utf8').catch(() => JSON.stringify(exchanges))
  assert.ok(kept.includes(nonce('b')) && !kept.includes(nonce('c')))
})

test('an answer under way does not count once another one has made its attestation round unusable', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer')
  const { protocol } = chatEndpoint(VENICE)
  const route = { baseUrl: `http://127.0.0.1:${buyer.port}/v1`, peerId: TEE_PEER, service: TEE_SERVICE, upstreamModel: MODEL, dataDir: buyer.dataDir }
  const routes = [route, { ...route, upstream: attestedOn(VENICE, 'glm-5.3') }]
  // The buyer keeps the round, because a question was sent on it.
  assert.equal((await countTokens(oracleOn(buyer)))[0]!.attestation, nonce('a'))
  for (const on of routes) assert.equal(await assertAttestedAnswer(on, { nonce: nonce('a'), protocol }, fetch), nonce('a'))
  await assert.rejects(assertAttestedAnswer(route, { nonce: nonce('a'), protocol: 'anthropic-messages' }, fetch), /but was asked in anthropic-messages/)
  // Also for a bank of the same seller that names its upstream.
  for (const on of routes) await assert.rejects(assertAttestedAnswer(on, { nonce: nonce('a'), protocol }, fetch), /but was asked in anthropic-messages/)
})

test('a seller that the buyer would ask in another protocol than it is attested for is not chosen, and is asked nothing', async (context) => {
  const next = 'f'.repeat(40)
  const url = `${VENICE}/v1/messages`
  const on = enrolledOn(`trusted:antseed-tee:${url}:glm-5.3`, { protocol: 'anthropic-messages', endpoint: url, model: 'glm-5.3' })
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a'), { provider: { endpoint: { protocol: 'anthropic-messages', url } } }), () => 'answer', {
    others: [{ peerId: next, verdict: attestedVerdict('glm-5.3', nonce('b')), pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } }],
  })
  const [counted] = await countTokens(oracleOn(buyer), on)
  assert.match(counted!.failure!, /it would be asked in openai-chat-completions, not in anthropic-messages/)
  assert.deepEqual(buyer.asked, [])
  // A new bank, which any trusted upstream may answer, starts on the other one.
  const search = { baseUrl: `http://127.0.0.1:${buyer.port}/v1`, service: TEE_SERVICE, upstreamModel: MODEL, dataDir: buyer.dataDir, maxPrice: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } }
  assert.equal((await findTeeSeller(search, fetch, undefined, true)).peerId, next)
})

test('the buyer sends a seller nothing when it would ask it in another protocol than when it was chosen', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer')
  const oracle = oracleOn(buyer)
  assert.equal((await countTokens(oracle))[0]!.inputTokens, 7)
  buyer.reroute('anthropic-messages')
  const [refused] = await countTokens(oracle)
  assert.equal(refused!.inputTokens, null)
  assert.match(refused!.failure!, /asked in anthropic-messages/)
  assert.equal(buyer.asked.length, 1)
})

test('a seller that was asked in another protocol than it is attested for after all loses that answer and is asked nothing more', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer')
  const real = globalThis.fetch
  context.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const reply = await real(url, init)
    if (!String(url).endsWith('/chat/completions')) return reply
    const headers = new Headers(reply.headers)
    headers.set('x-antseed-service-protocol', 'anthropic-messages')
    return new Response(await reply.arrayBuffer(), { status: reply.status, headers })
  })
  const oracle = oracleOn(buyer)
  const [first] = await countTokens(oracle)
  assert.equal(first!.inputTokens, null)
  assert.deepEqual(buyer.asked.map(({ peerId }) => peerId), [TEE_PEER])
  const [second] = await countTokens(oracle)
  assert.match(second!.failure!, /no TEE seller can be the reference.*but was asked in anthropic-messages/)
  assert.equal(buyer.asked.length, 1)
})

test('questions rest on one check for a minute only: a seller that moved meanwhile is found before the next one', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer')
  const oracle = oracleOn(buyer)
  await countTokens(oracle)
  await buyer.reattest(attestedVerdict('glm-5.3', nonce('b'), { provider: { baseUrl: 'https://upstream.example' } }))
  const now = performance.now.bind(performance)
  context.mock.method(performance, 'now', () => now() + 61_000)
  assert.match((await countTokens(oracle))[0]!.failure!, /not a trusted reference upstream/)
  assert.equal(buyer.asked.length, 1)
})

test('a failure of the buyer itself keeps the seller', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer', { others: [
    { peerId: 'f'.repeat(40), verdict: attestedVerdict('glm-5.3', nonce('b')), pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } },
  ] })
  const pins: string[] = []
  await askOn(buyer, { config, fetchFn: fetchBut((path, init) => {
    if (!path.endsWith('/chat/completions')) return null
    pins.push(new Headers(init?.headers).get('x-antseed-pin-peer')!)
    return new Response('{"error":{"code":"buyer-budget-too-low"}}', { status: 422, headers: { 'x-antseed-fault-attribution': 'buyer' } })
  }) })
  assert.ok(pins.length > 0)
  assert.deepEqual([...new Set(pins)], [TEE_PEER])
})

test('the seller that failed longest ago is asked when all have failed', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer', { others: [
    { peerId: 'f'.repeat(40), verdict: attestedVerdict('glm-5.3', nonce('b')), pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } },
  ] })
  const search = { baseUrl: `http://127.0.0.1:${buyer.port}/v1`, service: TEE_SERVICE, upstreamModel: MODEL, dataDir: buyer.dataDir, maxPrice: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } }
  const chosen: string[] = []
  for (let round = 0; round < 3; round += 1) {
    const seller = await findTeeSeller(search, fetch)
    chosen.push(seller.peerId)
    dropTeeSeller(search, seller)
  }
  assert.deepEqual(chosen, [TEE_PEER, 'f'.repeat(40), TEE_PEER])
})

test('a search that ends after a newer one leaves the newer one\'s seller droppable', async (context) => {
  const backup = 'f'.repeat(40)
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer', { others: [
    { peerId: backup, verdict: attestedVerdict('glm-5.3', nonce('b')), pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } },
  ] })
  const search = { baseUrl: `http://127.0.0.1:${buyer.port}/v1`, service: TEE_SERVICE, upstreamModel: MODEL, dataDir: buyer.dataDir, maxPrice: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } }
  let release = (): void => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  const slow = findTeeSeller(search, fetchBut(async (path) => { if (path.startsWith('/_antseed/peers?')) await held; return null }))
  const newer = await findTeeSeller(search, fetch, undefined, true)
  release()
  assert.deepEqual([(await slow).peerId, newer.peerId], [TEE_PEER, TEE_PEER])
  dropTeeSeller(search, newer)
  assert.equal((await findTeeSeller(search, fetch)).peerId, backup)
})

test('a search ends although sellers keep failing while it runs', { timeout: 10_000 }, async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer')
  const search = { baseUrl: `http://127.0.0.1:${buyer.port}/v1`, service: TEE_SERVICE, upstreamModel: MODEL, dataDir: buyer.dataDir, maxPrice: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } }
  let reads = 0
  const failing = fetchBut(async (path) => {
    // Meanwhile a newer search finds a seller, which fails.
    if (path.startsWith('/_antseed/verification')) { reads += 1; dropTeeSeller(search, await findTeeSeller(search, fetch, undefined, true)) }
    return null
  })
  assert.equal((await findTeeSeller(search, failing)).peerId, TEE_PEER)
  assert.ok(reads > 0 && reads < 10)
})

test('a seller that failed is preferred again after a while', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer', { others: [other('1', 0.5, attestedVerdict('glm-5.3', nonce('b')))] })
  const search = { baseUrl: `http://127.0.0.1:${buyer.port}/v1`, service: TEE_SERVICE, upstreamModel: MODEL, dataDir: buyer.dataDir, maxPrice: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } }
  const cheap = await findTeeSeller(search, fetch)
  assert.equal(cheap.peerId, '1'.repeat(40))
  dropTeeSeller(search, cheap)
  assert.equal((await findTeeSeller(search, fetch, undefined, true)).peerId, TEE_PEER)
  const now = performance.now.bind(performance)
  context.mock.method(performance, 'now', () => now() + 31 * 60_000)
  assert.equal((await findTeeSeller(search, fetch, undefined, true)).peerId, '1'.repeat(40))
})

test('a request the buyer proxy itself refuses drops no seller and is not repeated', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer', { others: [
    { peerId: 'f'.repeat(40), verdict: attestedVerdict('glm-5.3', nonce('b')), pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } },
  ] })
  const pins: string[] = []
  const endpoint = endpointAnswering((path, init) => {
    if (!path.endsWith('/chat/completions')) return null
    pins.push(new Headers(init?.headers).get('x-antseed-pin-peer')!)
    return new Response('{"error":{"code":"invalid_max_price"}}', { status: 400 })
  })
  await calibrateOn(buyer, endpoint.fetchFn)
  assert.deepEqual([...new Set(pins)], [TEE_PEER])
  assert.equal((JSON.parse(await readFile(join(buyer.dataDir, 'run.json'), 'utf8')) as { requestsUsed: number }).requestsUsed, pins.length + endpoint.asked.length)
})

for (const status of [503, 504]) {
  test(`a calibration goes on at referenceEndpoint when the buyer itself fails with ${status}`, async (context) => {
    const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer')
    const endpoint = endpointAnswering((path) => path.endsWith('/chat/completions')
      ? new Response('{"error":{"code":"buyer-local"}}', { status, headers: { 'x-antseed-fault-attribution': 'buyer' } }) : null)
    await calibrateOn(buyer, endpoint.fetchFn)
    assert.ok(endpoint.asked.length > 0)
  })
}

test('a calibration goes on at referenceEndpoint when the buyer proxy cannot verify the seller', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer')
  await countTokens(oracleOn(buyer))
  let reads = 0
  const endpoint = endpointAnswering((path) => {
    if (path.startsWith('/_antseed/verification')) reads += 1
    return path.endsWith('/chat/completions') ? new Response('failed required verification (Verification busy; retry shortly)', { status: 502 }) : null
  })
  await calibrateReferenceSets({
    model: 'model-a', references: [bank], passes: 1, config, buyerProxyPort: buyer.port, buyerDataDir: buyer.dataDir, fetchFn: endpoint.fetchFn,
    checkpointPath: join(buyer.dataDir, 'run.json'), exchangesPath: join(buyer.dataDir, 'run.exchanges.json'), maxNewRequests: 100, maxRequests: 100,
  })
  assert.ok(reads > 0 && endpoint.asked.length > 0)
})

test('an expired attestation is checked again before an audit rests on it', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer')
  let checks = 0
  const route = { baseUrl: `http://127.0.0.1:${buyer.port}/v1`, peerId: TEE_PEER, service: TEE_SERVICE, upstreamModel: MODEL, dataDir: buyer.dataDir }
  const expiredUntil = (reads: number) => fetchBut(async (path, init) => {
    if (path.endsWith('/check')) checks += 1
    if (path.endsWith('/check') || !path.startsWith('/_antseed/verification') || reads-- <= 0) return null
    const snapshot = await (await fetch(`http://127.0.0.1:${buyer.port}${path}`, init)).json() as { evidence: Array<{ expiresAt: number }> }
    for (const evidence of snapshot.evidence) evidence.expiresAt = Date.now() - 1
    return Response.json(snapshot)
  })
  await currentAttestedUpstream(route, fetch)
  assert.deepEqual(await currentAttestedUpstream(route, expiredUntil(1)), attestedOn(VENICE, 'glm-5.3'))
  assert.ok(checks > 0)
  await assert.rejects(currentAttestedUpstream(route, expiredUntil(2)), /its attestation has expired/)
})

test('a seller is judged by the price of the service, not by its provider\'s defaults', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer')
  buyer.reprice({ inputUsdPerMillion: 9, outputUsdPerMillion: 9, cachedInputUsdPerMillion: 7 }, { inputUsdPerMillion: 1, outputUsdPerMillion: 2 })
  assert.equal((await countTokens(oracleOn(buyer)))[0]!.inputTokens, 7)
})

test('a new search goes on to another seller when the one in use has moved to another upstream', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer', { others: [
    { peerId: 'f'.repeat(40), verdict: attestedVerdict('glm-5.3', nonce('b')), pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } },
  ] })
  assert.equal((await countTokens(oracleOn(buyer)))[0]!.attestation, nonce('a'))
  await buyer.reattest(attestedVerdict('glm-5.3', nonce('c'), { provider: { baseUrl: Z_AI } }))
  await findTeeSeller({ baseUrl: `http://127.0.0.1:${buyer.port}/v1`, service: TEE_SERVICE, upstreamModel: MODEL, upstream: attestedOn(VENICE, 'glm-5.3'), dataDir: buyer.dataDir, maxPrice: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } }, fetch, undefined, true)
  assert.equal((await countTokens(oracleOn(buyer)))[0]!.attestation, nonce('b'))
  assert.deepEqual(buyer.asked.map(({ peerId }) => peerId), [TEE_PEER, 'f'.repeat(40)])
})

test('a bank takes no answer from a seller on another trusted upstream', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a')), () => 'answer', { others: [
    other('1', 0.1, attestedVerdict('glm-5.3', nonce('b'), { provider: { baseUrl: Z_AI } })),
  ] })
  assert.equal((await countTokens(oracleOn(buyer)))[0]!.attestation, nonce('a'))
  assert.deepEqual(buyer.asked.map(({ peerId }) => peerId), [TEE_PEER])
})

test('without a qualifying seller no question is sent, and the reason of each is told', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('a'), { provider: { baseUrl: 'https://upstream.example' } }), () => 'answer')
  const [refused] = await countTokens(oracleOn(buyer))
  assert.equal(refused!.inputTokens, null)
  assert.match(refused!.failure!, /no TEE seller can be the reference for z-ai\/glm-5\.3: .*upstream\.example, which is not a trusted reference upstream/)
  assert.equal(buyer.asked.length, 0)
})

test('an upstream that runs the model in a TEE counts only with its own TEE quote of this round, and only for that model', () => {
  const judged = (baseUrl: string, model: string, boundUpstream?: string) => {
    const verdict = attestedVerdict(model, nonce('a'), { provider: { baseUrl }, bodyInject: null, ...(boundUpstream ? { boundUpstream } : {}) })
    const round = parseAttestationRound(verdict.attestation)
    // The claim passes for a genuine quote that is not bound to the round, too.
    const claims = [...passing, { claim: TEE_PROVIDER_CLAIM, ok: true }]
    const evidence = { sellerNodeVerified: true, claims, sellerConfig: verdict.metadata!['sellerConfig'], attestation: round } as unknown as TeeEvidence
    return judgeTeeReference(evidence, round, { service: TEE_SERVICE, upstreamModel: model })
  }
  for (const origin of ['https://inference.phala.com', 'https://antseed.api.redpill.ai']) {
    assert.deepEqual(judged(origin, MODEL, origin), attestedOn(origin, MODEL))
    assert.match(String(judged(origin, MODEL)), /whose own TEE its attestation does not prove for this round/)
    assert.match(String(judged(origin, MODEL, 'https://gateway.example')), /does not prove for this round/)
    assert.match(String(judged(origin, 'openai/gpt-6.2-sol', origin)), /not known to run openai\/gpt-6\.2-sol in a TEE/)
  }
  // A seller's own gateway in a TEE has a genuine quote as well, and may send the model anywhere.
  assert.match(String(judged('https://gateway.example', MODEL, 'https://gateway.example')), /not a trusted reference upstream/)
})

test('a seller is named by its peer id or qualifies by its attestation, never both', () => {
  const parse = (upstream: object) => VerifierUpstreamSchema.safeParse({ type: 'antseed', ...upstream })
  assert.equal(parse({ requireTee: true }).success, true)
  assert.match(parse({}).error!.issues[0]!.message, /required without requireTee/)
  assert.equal(parse({ requireTee: false }).success, false)
  assert.equal(parse({ peerId: TEE_PEER }).success, true)
  assert.equal(parse({ peerId: TEE_PEER, requireTee: true }).success, false)
})

test('a pinned seller asked without attestation stays one provider', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('1')), () => 'answer')
  const pinned: VerifierCLIConfig = { ...config, upstreams: { attested: { type: 'antseed', peerId: TEE_PEER } } }
  const oracle = bankRouteOracle({ model: 'model-a', config: pinned, catalog: async () => null, buyerProxyPort: buyer.port, buyerDataDir: buyer.dataDir })
  const bank = enrolledOn(`trusted:antseed:${TEE_PEER}:${TEE_SERVICE}`)
  const limiter = createReferenceRequestLimiter(pinned)
  const counted = await oracle.inputTokens(bank, ['one'], { maxTokens: 16, limiter })
  const replied = await oracle.replies(bank, { contents: ['two'], maxTokens: 16 }, { limiter })
  assert.deepEqual([counted.results[0]!.inputTokens, counted.oneProvider, replied.oneProvider, replied.provenOneProvider], [7, true, true, true])
})
