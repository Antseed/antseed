import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { Wallet } from 'ethers'
import {
  KBF_CALIBRATION_METHOD,
  KBF_PROMPT_VARIANT_IDS,
  aggregateKbfSelfTestOutcomes,
  clopperPearsonUpper,
  computeBinomialPower,
  computeMatchVector,
  computeReferenceId,
  createReferenceQueryProfile,
  getKbfPromptVariant,
  validateKbfReferenceV1,
  type KbfReferenceCalibrationV1,
  type KbfReferenceV1,
} from '@antseed/fingerprints'
import {
  CONNECTION_CAPABILITY_RESPONSE_AUTH_V1,
  createResponseAuthPayload,
  encodeHttpRequest,
  encodeHttpResponse,
  verifyResponseAuth,
  type PeerId,
  type PeerInfo,
  type StoredResponseAuth,
} from '@antseed/node'
import { RECEIPT_STORE_FAILED } from '@antseed/node'
import { failureBlame } from './failure-blame.js'
import { WORKER_E2E_CAPABILITY, workerE2EProviderCapability } from '@antseed/node/worker-e2e'
import { adaptBuyerFaultErrorResponse } from '../proxy/buyer-proxy.js'
import { ConcurrencyLimiter } from './audit-concurrency.js'
import { readingsOfEvidence, validateCheckRecordsAgainstSummary } from './audit-checks.js'
import { createBillingScreen, measureBillingReference, validateBilling } from './methods/billing/billing.js'
import { mockBuyerProxy, mockReferenceAsk, sellerWallet } from './methods/billing/billing.test-support.js'
import { INPUT_OVERHEAD_RULE, createInputOverheadScreen, measureInputOverheadReference } from './methods/input-overhead/input-overhead.js'
import { waitUnlessStopped } from './methods/shared/signed-seller-request.js'
import { INPUT_OVERHEAD_CHECK, boundedProbeClock } from './methods/input-overhead/method.js'
import { createIdleBudgetTracker } from './methods/shared/seller-clock.js'
import type { SellerAudit } from './audit-method.js'
import { writeJsonAtomic } from './atomic-files.js'
import type { OutputCapScreen, OutputCapV1 } from './methods/output-cap/output-cap.js'
import { askSellerSigned } from './methods/shared/signed-seller-request.js'
import { addModelAuditProblems, type RunAuditProblems } from './health.js'
import { kbfAuditBatches } from './kbf-batching.js'
import {
  auditableSellerOffers,
  classifyVerificationTarget,
  classifyVerificationTargetServices,
  loadBuyerProxySnapshot,
  readModelAuditCheckpoints,
  auditableSellers,
  sellerOfferTerms,
  nativeProvidersOf,
  verifyModelTarget,
  type ModelVerificationResumeInput,
  type ModelVerificationSkip,
  type ModelVerificationTargetResult,
} from './model-run.js'
import type { ProxyAuditEvidenceV1, ProxyAuditSkipEvidenceV1 } from './proxy-evidence.js'
import { createResponseAuthReader, type ResponseAuthReader } from './response-auth-reader.js'
import { referenceFixture } from './model-audit-fixtures.test-support.js'
import { MODEL_TOKENIZER, OTHER_TOKENIZER, measuredReference, referenceAsk, signedRecord, signedRequestBase64 } from './seller-audit.test-support.js'
import { createTokenizerPrecheckScreen } from './methods/tokens/tokenizer-precheck.js'
import type { SellerClock } from './methods/shared/seller-clock.js'

function peer(overrides: Partial<PeerInfo> = {}): PeerInfo {
  return {
    peerId: '11'.repeat(20) as PeerId,
    displayName: 'Test peer',
    lastSeen: Date.now(),
    providers: ['test'],
    capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1],
    onChainAgentId: 7,
    providerPricing: { test: {
      defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
      services: { 'GPT-5.6-SOL': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } },
    } },
    ...overrides,
  }
}

const targetPolicy = {
  minReputation: 0,
  priceCap: {
    model: 'gpt-5.6-sol',
    reference: { inputUsdPerMillion: 5, outputUsdPerMillion: 30 },
    source: 'catalog' as const,
    ratio: 1,
  },
}

function pricedAt(input: number, output: number, cachedInput?: number): PeerInfo {
  return peer({
    providerPricing: { test: {
      defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
      services: { 'GPT-5.6-SOL': {
        inputUsdPerMillion: input,
        outputUsdPerMillion: output,
        ...(cachedInput === undefined ? {} : { cachedInputUsdPerMillion: cachedInput }),
      } },
    } },
  })
}

function reference(count: number): KbfReferenceV1 {
  const probes = Array.from({ length: count }, (_, index) => ({
    id: `probe-${index + 1}`,
    name: `test probe ${index + 1}`,
    domain: 'test',
    template: `The test probe ${index + 1} value is ___.`,
    consensus: index + 1,
    range: [0, count + 10] as [number, number],
    tolerance: { mode: 'absolute' as const, value: 0 },
  }))
  const power = computeBinomialPower({
    selfHamming: 0,
    selfTotal: count,
    probeCount: count,
    minimumMismatchDelta: 0.1,
    alpha: 0.05,
    cpConfidence: 0.99,
  })
  return {
    version: 2,
    kind: 'kbf',
    referenceId: `reference-${count}`,
    referenceModel: 'gpt-5.6-sol',
    serviceAliases: ['gpt-5.6-sol'],
    createdAt: '2026-08-05T00:00:00.000Z',
    source: 'generated',
    generator: { name: 'test', version: '1', verifierKind: 'kbf', params: {} },
    queryProfile: createReferenceQueryProfile({ upstreamModel: 'gpt-5.6-sol' }),
    selfTest: {
      hamming: 0,
      total: count,
      coverage: 1,
      errorRate: 0,
      outcomes: probes.map((probe) => ({ probeId: probe.id, answers: [probe.consensus], matches: [1] })),
    },
    probes,
    selectedProbeCount: count,
    minimumMismatchDelta: 0.1,
    statisticalPower: power.power,
    statisticalPowerEvidence: {
      test: 'one-sided-binomial',
      alpha: 0.05,
      clopperPearsonConfidence: 0.99,
      selfHamming: 0,
      selfTotal: count,
      probeCount: count,
      p0UpperBound: power.p0,
      alternativeMismatchRate: power.p1,
      criticalMismatchCount: power.criticalMismatchCount,
      power: power.power,
    },
    contrasts: [],
  }
}

async function runTarget(
  count: number,
  answerMode: 'valid' | 'out-of-range' | 'all-wrong' | 'partial-malformed' | 'malformed'
    | 'malformed-first-batch' | 'empty-responses' | 'content-filter' | 'sse' | 'transport-failure' | 'hanging'
    | 'rate-limited' | 'semantic-unavailable' | 'blank-length'
    | 'persistent-blank-length' | 'checkpoint-abort' | 'sampling-rejected' | 'thinking-rejected'
    | 'sparse-then-better' | 'sparse-best-first' | 'wrong-then-down' = 'valid',
  transientFailures = 0,
  authMode: 'verified' | 'missing' | 'unverified' | 'wrong-request' | 'wrong-seller' | 'wrong-service' = 'verified',
  includeCost = true,
  auditTimeoutMs = 10_000,
  resume?: ModelVerificationResumeInput,
  checkpointIdentity?: { runId: string; epoch: string; model: string },
  targetReference: KbfReferenceV1 = reference(count),
  persistence: {
    writeCheckpoint?: typeof writeJsonAtomic
    onFailure?: (directory: string, requestCount: number, abortedRequests: number) => Promise<void>
    proxyFailure?: Response | Error
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-verifier-target-'))
  let requestCount = 0
  let abortedRequests = 0
  let failureCount = 0
  let changedAnswer = false
  let returnedBlankLength = false
  let firstBatchAttempts = 0
  let slowBatchCompleted = false
  let finalBatchStartedAfterSlow = false
  const requests: Array<{ headers: RequestInit['headers']; body: string }> = []
  const fetchFn: typeof fetch = async (_url, init) => {
    requestCount += 1
    const requestBody = init?.body instanceof Uint8Array
      ? new TextDecoder().decode(init.body)
      : String(init?.body ?? '')
    requests.push({ headers: init?.headers ?? {}, body: requestBody })
    if (persistence.proxyFailure instanceof Error) throw persistence.proxyFailure
    if (persistence.proxyFailure) return persistence.proxyFailure.clone()
    const requestId = new Headers(init?.headers).get('x-antseed-request-id')!
    if (answerMode === 'hanging') {
      return await new Promise<Response>((_resolve, reject) => {
        const abort = () => reject(new DOMException('aborted', 'AbortError'))
        if (init?.signal?.aborted) abort()
        else init?.signal?.addEventListener('abort', abort, { once: true })
      })
    }
    if (answerMode === 'semantic-unavailable') {
      return Response.json({
        error: { message: 'Service is temporarily unavailable. Please try again later.' },
      }, { status: 400 })
    }
    const body = JSON.parse(requestBody) as { messages: Array<{ content: string }>; temperature?: number; top_p?: number }
    if (answerMode === 'sampling-rejected' && ('temperature' in body || 'top_p' in body)) {
      return Response.json({
        error: { type: 'invalid_request_error', message: '`temperature` is deprecated for this model.' },
      }, { status: 400 })
    }
    if (answerMode === 'thinking-rejected' && 'reasoning' in body) {
      return Response.json({ error: { message: 'unsupported chat feature for claude messages: reasoning' } }, { status: 400 })
    }
    const prompt = body.messages.filter((message) => (message as { role?: string }).role !== 'assistant').at(-1)?.content ?? ''
    const firstProbe = Number(prompt.match(/test probe (\d+) value is ___/)?.[1] ?? 0)
    if (answerMode === 'checkpoint-abort' && firstProbe === 21) {
      return await new Promise<Response>((_resolve, reject) => {
        const abort = () => {
          abortedRequests += 1
          reject(new DOMException('aborted', 'AbortError'))
        }
        if (init?.signal?.aborted) abort()
        else init?.signal?.addEventListener('abort', abort, { once: true })
      })
    }
    if (answerMode === 'rate-limited' && firstProbe === 11) {
      return new Response('max concurrency reached', { status: 429 })
    }
    if (answerMode === 'rate-limited' && firstProbe === 21) {
      await new Promise((resolve) => setTimeout(resolve, 30))
      slowBatchCompleted = true
    }
    if (answerMode === 'rate-limited' && firstProbe === 31) {
      finalBatchStartedAfterSlow = slowBatchCompleted
    }
    if (prompt.includes('test probe 1 value') && failureCount < transientFailures) {
      failureCount += 1
      return new Response('temporarily unavailable', { status: 502 })
    }
    if (answerMode === 'transport-failure') return new Response('unavailable', { status: 502 })
    // Wrong answers, then every batch past 60% of the questions fails whole, as a seller whose larger batches never answer.
    if (answerMode === 'wrong-then-down' && firstProbe > count * 0.6) return new Response('unavailable', { status: 502 })
    const values = [...prompt.matchAll(/test probe (\d+) value is ___/g)].map((match) => Number(match[1]))
    // Answers kept per attempt of the batch holding probe 1 (the rest are dropped).
    const sparseKeep = firstProbe === 1 && (answerMode === 'sparse-then-better' || answerMode === 'sparse-best-first')
      ? (answerMode === 'sparse-then-better' ? [3, 8, 10] : [4, 2, 3])[firstBatchAttempts++] ?? 10
      : values.length
    const content = values.slice(0, sparseKeep).map((value, index) => {
      if (answerMode === 'out-of-range' && !changedAnswer) {
        changedAnswer = true
        return `(${index + 1}) ${count + 100}`
      }
      // In range but wrong: an out-of-range answer would be unscored instead.
      if (answerMode === 'all-wrong' || answerMode === 'wrong-then-down') return `(${index + 1}) ${(value % count) + 1}`
      if (answerMode === 'partial-malformed' && index > 0) return `(${index + 1}) unknown`
      return `(${index + 1}) ${value}`
    }).join('\n')
    const telemetryHeaders: Record<string, string> = includeCost ? {
      'x-antseed-input-tokens': '100',
      'x-antseed-output-tokens': '20',
      'x-antseed-total-tokens': '120',
      'x-antseed-input-usd-per-million': '1',
      'x-antseed-output-usd-per-million': '2',
      'x-antseed-estimated-cost-usd': '0.00014',
      'x-antseed-token-source': 'usage',
      'x-antseed-provider': 'test',
      'x-antseed-service': 'GPT-5.6-SOL',
    } : {}
    if ((answerMode === 'blank-length' || answerMode === 'persistent-blank-length')
      && prompt.includes('test probe 1 value')
      && (answerMode === 'persistent-blank-length' || !returnedBlankLength)) {
      returnedBlankLength = true
      return Response.json({
        choices: [{ message: { content: null }, finish_reason: 'length' }],
        usage: { completion_tokens: 0 },
      }, {
        headers: { 'x-antseed-request-id': requestId, ...telemetryHeaders },
      })
    }
    if (answerMode === 'sse') {
      return new Response([
        'event: response.output_text.delta',
        `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: content })}`,
        '',
        'event: response.output_text.done',
        `data: ${JSON.stringify({ type: 'response.output_text.done', text: content })}`,
        '',
        'data: [DONE]',
        '',
      ].join('\n'), { headers: {
        'content-type': 'text/event-stream',
        'x-antseed-request-id': requestId,
        ...telemetryHeaders,
      } })
    }
    const responseBody = answerMode === 'malformed' || (answerMode === 'malformed-first-batch' && firstProbe === 1)
      ? { choices: [{ message: {} }] }
      : answerMode === 'empty-responses'
        ? { object: 'response', status: 'completed', output: [] }
        : answerMode === 'content-filter'
          ? { choices: [{ message: { content: null }, finish_reason: 'content_filter' }] }
          : { choices: [{ message: { content } }] }
    return Response.json(responseBody, {
      headers: { 'x-antseed-request-id': requestId, ...telemetryHeaders },
    })
  }
  const responseAuthReader: ResponseAuthReader = {
    async waitForVerified(input) {
      if (authMode === 'missing') {
        return {
          requestId: input.requestId, status: 'missing', responseAuth: null, signedPreimages: null,
          failureReason: 'missing',
        }
      }
      const record = {
        version: 1 as const,
        requestId: authMode === 'wrong-request' ? 'wrong-request' : input.requestId,
        buyerPeerId: '22'.repeat(20),
        sellerPeerId: authMode === 'wrong-seller' ? '33'.repeat(20) : input.sellerPeerId,
        advertisedService: authMode === 'wrong-service' ? 'wrong-service' : input.advertisedService,
        provider: 'test',
        statusCode: 200,
        requestHash: `0x${'44'.repeat(32)}`,
        responseHash: `0x${'55'.repeat(32)}`,
        responseStartedAt: Date.now(),
        responseCompletedAt: Date.now(),
        signature: `0x${'66'.repeat(65)}`,
        receivedAt: Date.now(),
        verified: authMode !== 'unverified',
        verificationError: authMode === 'unverified' ? 'bad signature' : null,
        requestPreimage: null,
        responsePreimage: null,
      }
      const valid = authMode === 'verified'
      return {
        requestId: input.requestId,
        status: valid ? 'verified' : 'invalid',
        responseAuth: record,
        signedPreimages: valid ? {
          encoding: 'antseed-http-codec-v1',
          signatureEncoding: 'antseed-response-auth-signing-v1',
          requestBase64: 'AA==',
          responseBase64: 'AA==',
          responseAuthSigningBase64: 'AA==',
          requestHash: record.requestHash,
          responseHash: record.responseHash,
        } : null,
        failureReason: valid ? null : authMode,
      }
    },
    close() {},
  }
  try {
    const result = await verifyModelTarget({
      context: {
        priceCap: undefined,
        proxy: {
          baseUrl: 'http://127.0.0.1:8377',
          statePath: join(directory, 'buyer.state.json'),
          pid: process.pid,
          peers: [peer()],
        },
        evidenceDir: directory,
        requestTimeoutMs: 10_000,
        auditTimeoutMs,
        responseAuthReader,
        batchConcurrency: 2,
        batchConcurrencyPromotionLatencyMs: 30_000,
        batchLimiter: new ConcurrencyLimiter(2),
        fetchFn,
        sleepFn: async () => undefined,
        ...persistence,
      },
      target: peer(),
      service: 'GPT-5.6-SOL',
      reference: targetReference,
      auditId: resume ? `0x${'88'.repeat(32)}` : undefined,
      resume,
      checkpointIdentity,
    })
    if (result.status === 'SKIPPED') throw new Error(`unexpected skipped target: ${result.reason}`)
    const evidence = JSON.parse(await readFile(result.evidencePath, 'utf8')) as ProxyAuditEvidenceV1
    assert.equal(evidence.buyerProxy.statePath, 'buyer.state.json', 'published evidence must not show the machine\'s file paths')
    const checkpoints = await readModelAuditCheckpoints(directory)
    return { result, evidence, checkpoints, requestCount, requests, finalBatchStartedAfterSlow }
  } catch (error) {
    await persistence.onFailure?.(directory, requestCount, abortedRequests)
    throw error
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test('transient audit checkpoint failure retries storage only and retains concurrent completions', async () => {
  let writes = 0
  const run = await runTarget(40, 'valid', 0, 'verified', true, 10_000, undefined, {
    runId: 'checkpoint-test', epoch: '2026-10-06', model: 'gpt-5.6-sol',
  }, reference(40), {
    writeCheckpoint: async (path, value) => {
      writes += 1
      if (writes === 2) throw new Error('temporary checkpoint failure')
      await writeJsonAtomic(path, value)
    },
  })
  assert.equal(writes, 5)
  assert.equal(run.requestCount, 4)
  assert.equal(run.result.status, 'SAME')
  assert.deepEqual(run.checkpoints[0]?.checkpoint.exchanges.map((exchange) => exchange.batchIndex), [0, 1, 2, 3])
})

test('runtime accepts a cryptographically verified enrolled routed alias without redundant requests', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-runtime-alias-'))
  const seller = new Wallet(`0x${'12'.repeat(32)}`)
  const buyer = new Wallet(`0x${'34'.repeat(32)}`)
  const target = peer({ peerId: seller.address.slice(2).toLowerCase() as PeerId })
  const enrolled = referenceFixture('claude-opus-5.5', 40)
  enrolled.serviceAliases.push('claude-opus-5-5')
  enrolled.referenceId = computeReferenceId(enrolled)
  const reference = validateKbfReferenceV1(enrolled, { minimumStatisticalPower: 1e-9 })
  const records = new Map<string, StoredResponseAuth>()
  let requestCount = 0
  const reader = createResponseAuthReader({
    getResponseAuth: (requestId) => records.get(requestId) ?? null,
  })
  try {
    const result = await verifyModelTarget({
      target,
      service: 'CLAUDE-OPUS-5.5',
      reference,
      context: {
        priceCap: undefined,
        proxy: { baseUrl: 'http://127.0.0.1:8377', statePath: join(directory, 'buyer.json'), pid: 1, peers: [target] },
        evidenceDir: directory,
        requestTimeoutMs: 1_000,
        auditTimeoutMs: 10_000,
        responseAuthReader: reader,
        batchConcurrency: 2,
        batchConcurrencyPromotionLatencyMs: 30_000,
        batchLimiter: new ConcurrencyLimiter(2),
        sleepFn: async () => undefined,
        fetchFn: async (_url, init) => {
          requestCount += 1
          const requestId = new Headers(init?.headers).get('x-antseed-request-id')!
          const body = JSON.parse(Buffer.from(init!.body as Uint8Array).toString()) as { model: string; messages: Array<{ content: string }> }
          const content = [...body.messages.at(-1)!.content.matchAll(/test value (\d+) is ___/g)]
            .map((match, index) => `(${index + 1}) ${match[1]}`).join('\n')
          body.model = 'claude-opus-5-5'
          const headers = { 'content-type': 'application/json' }
          const request = { requestId, method: 'POST', path: '/v1/chat/completions', headers, body: Buffer.from(JSON.stringify(body)) }
          const response = { requestId, statusCode: 200, headers, body: Buffer.from(JSON.stringify({ choices: [{ message: { content } }] })) }
          const expected = { request, response, sellerPeerId: target.peerId, buyerPeerId: buyer.address, advertisedService: body.model }
          const payload = createResponseAuthPayload({ ...expected, provider: 'test', responseStartedAt: 1, responseCompletedAt: 2 }, seller)
          assert.equal(verifyResponseAuth(payload, expected).valid, true)
          records.set(requestId, {
            ...payload, receivedAt: 3, verified: true, verificationError: null,
            requestPreimage: encodeHttpRequest(request), responsePreimage: encodeHttpResponse(response),
          })
          return new Response(response.body, { headers: { ...headers, 'x-antseed-request-id': requestId } })
        },
      },
    })
    assert.equal(result.status, 'SAME')
    assert.equal(requestCount, 4)
    const evidence = JSON.parse(await readFile(result.evidencePath!, 'utf8')) as ProxyAuditEvidenceV1
    for (const exchange of evidence.exchanges) {
      assert.equal(exchange.attemptCount, 1)
      assert.equal(exchange.responseAuth.record?.advertisedService, 'claude-opus-5-5')
    }
  } finally {
    reader.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('persistent audit checkpoint failure stops concurrent work and preserves the durable checkpoint', async () => {
  let writes = 0
  let observedFailure = false
  const cause = new Error('disk full')
  await assert.rejects(runTarget(100, 'valid', 0, 'verified', true, 10_000, undefined, {
    runId: 'checkpoint-test', epoch: '2026-10-06', model: 'gpt-5.6-sol',
  }, reference(100), {
    writeCheckpoint: async (path, value) => {
      writes += 1
      if (writes > 1) throw cause
      await writeJsonAtomic(path, value)
    },
    onFailure: async (directory, requestCount) => {
      observedFailure = true
      assert.equal(requestCount, 3)
      const checkpoints = await readModelAuditCheckpoints(directory)
      assert.equal(checkpoints.length, 1)
      assert.deepEqual(checkpoints[0]?.checkpoint.exchanges.map((exchange) => exchange.batchIndex), [0])
    },
  }), (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /audit stopped.*checkpoint.*last durable checkpoint/i)
    assert.equal(error.cause, cause)
    return true
  })
  assert.equal(observedFailure, true)
  assert.equal(writes, 3)
})

test('persistent checkpoint failure aborts an in-flight request without a paid retry', async () => {
  let writes = 0
  let observedAbort = false
  const startedAt = Date.now()
  await assert.rejects(runTarget(100, 'checkpoint-abort', 0, 'verified', true, 10_000, undefined, {
    runId: 'checkpoint-abort', epoch: '2026-10-06', model: 'gpt-5.6-sol',
  }, reference(100), {
    writeCheckpoint: async (path, value) => {
      writes += 1
      if (writes > 1) throw new Error('disk full')
      await writeJsonAtomic(path, value)
    },
    onFailure: async (directory, requestCount, abortedRequests) => {
      assert.equal(requestCount, 3)
      assert.equal(abortedRequests, 1)
      assert.equal((await readModelAuditCheckpoints(directory))[0]?.checkpoint.exchanges.length, 1)
      observedAbort = true
    },
  }), /audit stopped.*checkpoint/)
  assert.equal(writes, 3)
  assert.equal(observedAbort, true)
  assert.ok(Date.now() - startedAt < 2_000)
})

for (const [name, failure, code, retryable, requestCount] of [
  ['429', Response.json({ error: { message: 'unsupported Chat feature for Claude Messages: n' } }, { status: 429 }), 'rate_limited', true, 5],
  ['500', Response.json({ error: { message: 'unsupported Chat feature for Claude Messages: reasoning' } }, { status: 500 }), 'transport_error', true, 5],
  ['network', new TypeError('fetch failed'), 'transport_error', true, 5],
  ['unrelated 422', Response.json({ error: { message: 'unsupported account feature: n' } }, { status: 422 }), 'transport_error', false, 4],
  ['unobserved parameter', Response.json({ error: { message: 'unsupported Chat feature for Claude Messages: custom' } }, { status: 400 }), 'transport_error', false, 4],
] as const) {
  test(`${name} remains outside the observed unsupported-parameter classification`, async () => {
    const run = await runTarget(40, 'valid', 0, 'verified', true, 10_000, undefined, undefined, reference(40), {
      proxyFailure: failure,
    })
    assert.equal(run.result.status, 'UNDETERMINED')
    assert.equal(run.requestCount, requestCount)
    assert.equal(run.evidence.exchanges[0]?.outcomeReason?.code, code)
    assert.equal(run.evidence.exchanges[0]?.outcomeReason?.retryable, retryable)
  })
}

for (const status of [400, 422]) {
  for (const parameter of ['n', 'reasoning']) {
    test(`unsupported Claude Messages ${parameter} HTTP ${status} skips after one request`, async () => {
      const message = `unsupported Chat feature for Claude Messages: ${parameter}`
      const run = await runSkippedTarget(Response.json({ error: { message } }, { status }))
      assert.equal(run.requestCount, 1)
      assert.equal(run.result.code, 'request_profile_incompatible')
      assert.equal(run.result.outcomeReason?.retryable, false)
      assert.equal(run.result.outcomeReason?.nextAction, 'inspect verifier evidence')
      assert.equal(run.evidence.exchange.attemptCount, 1)
      assert.equal(run.evidence.exchange.outcomeReason?.summary, message)
      assert.ok(run.evidence.exchange.matches.every((match) => match === null))
    })
  }
}

async function runSingleTarget(response: Response): Promise<{
  result: ModelVerificationTargetResult | ModelVerificationSkip
  evidence: ProxyAuditEvidenceV1 | ProxyAuditSkipEvidenceV1
  requestCount: number
}> {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-verifier-skip-'))
  let requestCount = 0
  try {
    const result = await verifyModelTarget({
      context: {
        priceCap: undefined,
        proxy: {
          baseUrl: 'http://127.0.0.1:8377',
          statePath: join(directory, 'buyer.state.json'),
          pid: process.pid,
          peers: [peer()],
        },
        evidenceDir: directory,
        requestTimeoutMs: 10_000,
        auditTimeoutMs: 10_000,
        responseAuthReader: {
          async waitForVerified() { throw new Error('unexpected ResponseAuth wait') },
          close() {},
        },
        batchConcurrency: 2,
        batchConcurrencyPromotionLatencyMs: 30_000,
        batchLimiter: new ConcurrencyLimiter(2),
        fetchFn: async () => {
          requestCount += 1
          return response.clone()
        },
        sleepFn: async () => undefined,
      },
      target: peer(),
      service: 'GPT-5.6-SOL',
      reference: reference(100),
      auditId: `0x${'77'.repeat(32)}`,
    })
    assert.ok(result.evidencePath, 'evidencePath must be recorded')
    const evidence = JSON.parse(await readFile(result.evidencePath, 'utf8')) as ProxyAuditEvidenceV1 | ProxyAuditSkipEvidenceV1
    assert.equal(evidence.buyerProxy.statePath, 'buyer.state.json', 'published evidence must not show the machine\'s file paths')
    return { result, evidence, requestCount }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function runSkippedTarget(response: Response): Promise<{
  result: ModelVerificationSkip
  evidence: ProxyAuditSkipEvidenceV1
  requestCount: number
}> {
  const run = await runSingleTarget(response)
  assert.equal(run.result.status, 'SKIPPED')
  return { result: run.result, evidence: run.evidence as ProxyAuditSkipEvidenceV1, requestCount: run.requestCount }
}

test('the buyer\'s own 402 is a deposit shortfall for the health snapshot; a seller\'s copy of it is not', async () => {
  const shortfall = async (body: unknown, attribution: 'buyer' | 'peer') => {
    const adapted = adaptBuyerFaultErrorResponse({
      requestId: 'r1', statusCode: 402, headers: { 'content-type': 'application/json', 'x-antseed-fault-attribution': attribution },
      body: Buffer.from(JSON.stringify(body)),
    }, 'openai-chat-completions')
    const { result } = await runSingleTarget(new Response(Buffer.from(adapted.body), { status: adapted.statusCode }))
    assert.equal(result.status, 'UNDETERMINED')
    const problems: RunAuditProblems = { failedModels: new Map(), depositShortfall: null }
    addModelAuditProblems(problems, { model: 'model-a', results: [result], failures: [] })
    return problems.depositShortfall
  }
  const answer = { error: 'payment_required', code: 'insufficient_deposits', message: 'buyer deposits balance is zero' }
  assert.match(await shortfall(answer, 'buyer') ?? '', /USDC deposit does not cover it/)
  assert.equal(await shortfall({ error: answer }, 'peer'), null)
  assert.equal(await shortfall({ error: { code: 'antseed_buyer_fault', param: 'insufficient_deposits', message: 'x' } }, 'peer'), null)
})

test('target eligibility requires ResponseAuth and preserves advertised model spelling', () => {
  assert.deepEqual(classifyVerificationTarget(peer({ capabilities: [] }), 'gpt-5.6-sol', targetPolicy), {
    eligible: false,
    code: 'missing_response_auth',
    service: 'GPT-5.6-SOL',
    reason: `missing ${CONNECTION_CAPABILITY_RESPONSE_AUTH_V1}`,
  })
  assert.deepEqual(classifyVerificationTarget(peer(), 'gpt-5.6-sol', targetPolicy), {
    eligible: true,
    service: 'GPT-5.6-SOL',
  })
  assert.deepEqual(classifyVerificationTarget(peer(), 'missing-model', targetPolicy), {
    eligible: false,
    code: 'model_not_advertised',
    service: null,
    reason: 'model not advertised',
  })
})

test('target eligibility skips colony pool worker-encrypted routes while keeping plaintext services auditable', () => {
  const offer = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }
  const colonyPool = peer({
    peerId: '22'.repeat(20) as PeerId,
    providers: ['colony-pool'],
    capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1, WORKER_E2E_CAPABILITY, workerE2EProviderCapability('colony-pool')],
    providerPricing: { 'colony-pool': { defaults: offer, services: { 'GPT-5.6-SOL': offer } } },
  })
  assert.deepEqual(classifyVerificationTarget(colonyPool, 'gpt-5.6-sol', targetPolicy), {
    eligible: false,
    code: 'policy_rejected',
    service: 'GPT-5.6-SOL',
    reason: 'colony pool worker encryption is not audited',
  })
  assert.deepEqual(auditableSellers([colonyPool], ['gpt-5.6-sol'], targetPolicy), [])

  // Mixed peer: its colony-pool service is skipped, while its ordinary plaintext service stays auditable.
  const mixed = peer({
    peerId: '33'.repeat(20) as PeerId,
    providers: ['openai', 'colony-pool'],
    capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1, WORKER_E2E_CAPABILITY, workerE2EProviderCapability('colony-pool')],
    providerPricing: {
      openai: { defaults: offer, services: { 'plain-model': offer } },
      'colony-pool': { defaults: offer, services: { 'GPT-5.6-SOL': offer } },
    },
  })
  assert.deepEqual(classifyVerificationTarget(mixed, 'gpt-5.6-sol', targetPolicy), {
    eligible: false,
    code: 'policy_rejected',
    service: 'GPT-5.6-SOL',
    reason: 'colony pool worker encryption is not audited',
  })
  assert.deepEqual(classifyVerificationTarget(mixed, 'plain-model', targetPolicy), {
    eligible: true,
    service: 'plain-model',
  })
  assert.deepEqual(auditableSellers([mixed], ['gpt-5.6-sol'], targetPolicy), [])
  assert.deepEqual(auditableSellers([mixed], ['plain-model'], targetPolicy), [
    { peerId: mixed.peerId, service: 'plain-model', protocols: ['openai-chat-completions'] },
  ])

  // The ordinary provider may list the service only in the protocol matrix, at its default price: the buyer sends plaintext.
  const matrixOnly = {
    ...mixed,
    providers: ['openai', 'colony-pool'],
    providerPricing: { ...mixed.providerPricing, openai: { defaults: offer, services: {} } },
    providerServiceApiProtocols: { openai: { services: { 'gpt-5.6-sol': ['openai-chat-completions' as const] } } },
  }
  assert.equal(classifyVerificationTarget(matrixOnly, 'gpt-5.6-sol', targetPolicy).eligible, true)

  // Announcing WORKER_E2E_CAPABILITY without the provider-scoped cap on an ordinary provider still takes plaintext traffic, so it stays audited.
  const spoofedPlaintext = peer({
    peerId: '44'.repeat(20) as PeerId,
    providers: ['openai'],
    capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1, WORKER_E2E_CAPABILITY],
    providerPricing: { openai: { defaults: offer, services: { 'GPT-5.6-SOL': offer } } },
  })
  assert.deepEqual(classifyVerificationTarget(spoofedPlaintext, 'gpt-5.6-sol', targetPolicy), {
    eligible: true,
    service: 'GPT-5.6-SOL',
  })

  // Unattributed colony-pool listing (routed provider does not explicitly list the service): the buyer encrypts it, so it is skipped.
  const unattributedPool = peer({
    peerId: '55'.repeat(20) as PeerId,
    providers: ['colony-pool'],
    capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1, WORKER_E2E_CAPABILITY],
    providerPricing: {},
    defaultInputUsdPerMillion: 1,
    defaultOutputUsdPerMillion: 1,
    metadata: {
      peerId: '55'.repeat(20) as PeerId,
      version: 1,
      providers: [{ provider: 'other', services: ['GPT-5.6-SOL'], maxConcurrency: 1 }],
      region: 'us',
      timestamp: Date.now(),
      signature: '00',
    } as unknown as PeerInfo['metadata'],
  })
  assert.deepEqual(classifyVerificationTarget(unattributedPool, 'gpt-5.6-sol', targetPolicy), {
    eligible: false,
    code: 'policy_rejected',
    service: 'GPT-5.6-SOL',
    reason: 'colony pool worker encryption is not audited',
  })
})

test('target eligibility matches advertised spellings of the same model like buyer routing', () => {
  const advertising = (service: string, price = 1) => peer({
    providerPricing: { test: {
      defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
      services: { [service]: { inputUsdPerMillion: price, outputUsdPerMillion: price } },
    } },
  })
  for (const service of ['openai/GPT-5.6-Sol', 'gpt-5-6-sol', 'gpt-5.6-sol-latest']) {
    assert.deepEqual(classifyVerificationTarget(advertising(service), 'gpt-5.6-sol', targetPolicy), {
      eligible: true,
      service,
    })
  }
  // Pricing is read from the matched service, so a renamed listing cannot dodge the price check.
  const overpriced = classifyVerificationTarget(advertising('openai/gpt-5.6-sol', 40), 'gpt-5.6-sol', targetPolicy)
  assert.equal(overpriced.eligible ? null : overpriced.code, 'price_above_reference')
  assert.equal(classifyVerificationTarget(advertising('gpt-5.6'), 'gpt-5.6-sol', targetPolicy).eligible, false)
})

test('target eligibility prefers the exact advertised id over a canonical match', () => {
  const both = peer({
    providerPricing: { test: {
      defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
      services: {
        'openai/gpt-5.6-sol': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
        'GPT-5.6-SOL': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
      },
    } },
  })
  assert.deepEqual(classifyVerificationTarget(both, 'gpt-5.6-sol', targetPolicy), { eligible: true, service: 'GPT-5.6-SOL' })
})

test('target eligibility applies the buyer reputation minimum before audit', () => {
  assert.deepEqual(classifyVerificationTarget(peer({ reputationScore: 20 }), 'gpt-5.6-sol', {
    ...targetPolicy,
    minReputation: 50,
  }), {
    eligible: false,
    code: 'reputation_below_minimum',
    service: 'GPT-5.6-SOL',
    reason: 'peer reputation 20 is below buyer minimum 50',
  })
})

test('target eligibility audits sellers priced at or below the model reference price', () => {
  assert.deepEqual(classifyVerificationTarget(pricedAt(4, 20), 'gpt-5.6-sol', targetPolicy), {
    eligible: true, service: 'GPT-5.6-SOL',
  })
  assert.deepEqual(classifyVerificationTarget(pricedAt(5, 30, 5), 'gpt-5.6-sol', targetPolicy), {
    eligible: true, service: 'GPT-5.6-SOL',
  })
})

test('target eligibility skips sellers priced above the model reference price', () => {
  assert.deepEqual(classifyVerificationTarget(pricedAt(6, 31), 'gpt-5.6-sol', targetPolicy), {
    eligible: false,
    code: 'price_above_reference',
    service: 'GPT-5.6-SOL',
    reason: 'priced $6/$31 per 1M, above the gpt-5.6-sol reference $5/$30 · not audited',
  })
  // Either side above the reference is enough.
  assert.equal((classifyVerificationTarget(pricedAt(5, 30.01), 'gpt-5.6-sol', targetPolicy) as { code?: string }).code,
    'price_above_reference')
  // The seller's price for the model counts, not its cheaper default.
  assert.equal(classifyVerificationTarget(pricedAt(16.99, 84.99), 'gpt-5.6-sol', targetPolicy).eligible, false)
})

test('target eligibility refuses cached input priced above input, as the buyer router does', () => {
  // The buyer would refuse this offer, so auditing it could only end UNDETERMINED.
  assert.deepEqual(classifyVerificationTarget(pricedAt(4, 30, 4.5), 'gpt-5.6-sol', targetPolicy), {
    eligible: false,
    code: 'policy_rejected',
    service: 'GPT-5.6-SOL',
    reason: 'the advertised price for GPT-5.6-SOL is invalid (cached input $4.5 per 1M is above input $4), so the buyer refuses it · not audited',
  })
  assert.equal(classifyVerificationTarget(pricedAt(5, 30, 5), 'gpt-5.6-sol', targetPolicy).eligible, true)
})

test('an invalid offer for the model is not replaced by the seller\'s valid default price', () => {
  // The model's own offer is invalid ($0.594 cached input against $0.0068 input), next to valid
  // defaults. The buyer refuses that offer, so every audit request would fail.
  const peer = { ...pricedAt(0.0068, 0.0137, 0.594), defaultInputUsdPerMillion: 0.02, defaultOutputUsdPerMillion: 0.12 }
  const result = classifyVerificationTarget(peer, 'gpt-5.6-sol', targetPolicy)
  assert.equal(result.eligible, false)
  assert.equal((result as { code?: string }).code, 'policy_rejected')
  assert.match((result as { reason?: string }).reason ?? '', /cached input \$0\.594 per 1M is above input \$0\.0068/)
})

test('auditPriceRatio allows sellers up to that multiple of the reference price', () => {
  const tenPercent = { ...targetPolicy, priceCap: { ...targetPolicy.priceCap, ratio: 1.1 } }
  assert.equal(classifyVerificationTarget(pricedAt(5.5, 33), 'gpt-5.6-sol', tenPercent).eligible, true)
  assert.deepEqual(classifyVerificationTarget(pricedAt(5.6, 33), 'gpt-5.6-sol', tenPercent), {
    eligible: false,
    code: 'price_above_reference',
    service: 'GPT-5.6-SOL',
    reason: 'priced $5.6/$33 per 1M, above the gpt-5.6-sol reference $5/$30 × 1.1 · not audited',
  })
})

test('target eligibility uses buyer trust signals instead of seller-reported reputation', () => {
  assert.deepEqual(classifyVerificationTarget(peer({
    reputationScore: 0,
    onChainChannelCount: 100,
    onChainTotalVolumeUsdcMicros: 100_000_000,
    onChainUsageEpoch: 1,
    onChainUsageShareBps: 10_000,
    onChainPoolPowerShareBps: 10_000,
  }), 'gpt-5.6-sol', { ...targetPolicy, minReputation: 75 }), {
    eligible: true,
    service: 'GPT-5.6-SOL',
  })
})

test('target eligibility respects the wash-trading trust veto', () => {
  assert.deepEqual(classifyVerificationTarget(peer({
    reputationScore: 100,
    onChainChannelCount: 100,
    onChainTotalVolumeUsdcMicros: 100_000_000,
    onChainUsageEpoch: 1,
    onChainUsageShareBps: 10_000,
    onChainPoolPowerShareBps: 10_000,
    onChainWashFlagged: true,
  }), 'gpt-5.6-sol', { ...targetPolicy, minReputation: 1 }), {
    eligible: false,
    code: 'reputation_below_minimum',
    service: 'GPT-5.6-SOL',
    reason: 'peer reputation 0 is below buyer minimum 1',
  })
})

test('target eligibility tolerates persisted partial metadata without provider announcements', () => {
  const persistedPeer = peer({
    metadata: { capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1] } as PeerInfo['metadata'],
  })

  assert.deepEqual(classifyVerificationTarget(persistedPeer, 'gpt-5.6-sol', targetPolicy), {
    eligible: true,
    service: 'GPT-5.6-SOL',
  })
})

test('target aliases select one eligible advertised spelling without duplicating the seller', () => {
  const aliasedPeer = peer({
    providerPricing: { test: {
      defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
      services: {
        'claude-opus-4-6': { inputUsdPerMillion: 6, outputUsdPerMillion: 31 },
        'claude-opus-4.6': { inputUsdPerMillion: 4, outputUsdPerMillion: 20 },
      },
    } },
  })

  assert.deepEqual(classifyVerificationTargetServices(
    aliasedPeer,
    ['claude-opus-4-6', 'claude-opus-4.6'],
    targetPolicy,
  ), {
    eligible: true,
    service: 'claude-opus-4.6',
  })
})

test('an exact alias wins over a canonical spelling, whatever the alias order', () => {
  // The seller lists the canonical spelling (priced high) and the exact second alias (priced low).
  const listing = peer({
    providerPricing: { test: {
      defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
      services: {
        'openai/gpt-5.6-sol': { inputUsdPerMillion: 40, outputUsdPerMillion: 40 },
        'gpt5.6-sol': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
      },
    } },
  })
  assert.deepEqual(classifyVerificationTargetServices(listing, ['gpt-5.6-sol', 'gpt5.6-sol'], targetPolicy), {
    eligible: true,
    service: 'gpt5.6-sol',
  })
  // With no exact name listed, the canonical spelling is audited.
  const renamed = peer({
    providerPricing: { test: {
      defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
      services: { 'openai/gpt-5-6-sol-latest': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } },
    } },
  })
  assert.deepEqual(classifyVerificationTargetServices(renamed, ['gpt-5.6-sol', 'gpt5.6-sol'], targetPolicy), {
    eligible: true,
    service: 'openai/gpt-5-6-sol-latest',
  })
})

test('the tokenizer pre-check\'s crowd is every peer the buyer would audit for the model, one entry per peer', () => {
  const id = (byte: string) => byte.repeat(20) as PeerId
  const sells = (peerId: PeerId, service: string, overrides: Partial<PeerInfo> = {}) => peer({
    peerId,
    providerPricing: { test: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { [service]: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } } },
    reputationScore: 90,
    ...overrides,
  })
  const peers: PeerInfo[] = [
    // Sellers the run may not audit (finished, held, judged by another auditor, or outside `--peer`) are in it:
    // the list does not depend on the run's targets.
    sells(id('a1'), 'gpt-5.6-sol'),
    sells(id('a2'), 'openai/gpt-5.6-sol'),
    // The same peer listed twice is one entry.
    sells(id('a1'), 'gpt-5.6-sol'),
    // Left out: a peer the buyer would refuse, or one that does not sell the model.
    sells(id('b1'), 'gpt-5.6-sol', { providerPricing: { test: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { 'gpt-5.6-sol': { inputUsdPerMillion: 90, outputUsdPerMillion: 90 } } } } }),
    sells(id('b2'), 'gpt-5.6-sol', { reputationScore: 20 }),
    sells(id('b3'), 'gpt-5.6-sol', { capabilities: [] }),
    sells(id('b4'), 'other-model'),
  ]
  const policy = { ...targetPolicy, minReputation: 50 }
  const crowd = auditableSellers(peers, ['gpt-5.6-sol', 'openai/gpt-5.6-sol'], policy)
  assert.deepEqual(crowd, [
    { peerId: id('a1'), service: 'gpt-5.6-sol' },
    { peerId: id('a2'), service: 'openai/gpt-5.6-sol' },
  ])
  for (const left of ['b1', 'b2', 'b3', 'b4']) {
    assert.equal(classifyVerificationTargetServices(peers.find((entry) => entry.peerId === id(left))!, ['gpt-5.6-sol'], policy).eligible, false, left)
  }
})

test('buyer proxy snapshot requires a connected live daemon and parses peers', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-verifier-proxy-state-'))
  try {
    await writeFile(join(directory, 'buyer.state.json'), JSON.stringify({
      state: 'connected',
      pid: process.pid,
      port: 8377,
      discoveredPeers: [peer()],
    }))
    const snapshot = await loadBuyerProxySnapshot(directory)
    assert.equal(snapshot.baseUrl, 'http://127.0.0.1:8377')
    assert.equal(snapshot.pid, process.pid)
    assert.equal(snapshot.peers.length, 1)
    assert.equal(snapshot.settings, null)
    await writeFile(join(directory, 'buyer.state.json'), JSON.stringify({
      state: 'connected',
      pid: process.pid,
      port: 8377,
      discoveredPeers: [peer()],
      settings: {
        minPeerReputation: 5,
        maxPricing: { inputUsdPerMillion: 10, outputUsdPerMillion: 50 },
      },
    }))
    assert.deepEqual((await loadBuyerProxySnapshot(directory)).settings, {
      minPeerReputation: 5,
      maxPricing: { inputUsdPerMillion: 10, outputUsdPerMillion: 50 },
      maxReserveAmountUsdc: null,
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('proxy runtime uses dynamic reference sizes and pins every batch', async () => {
  for (const count of [100, 110, 500]) {
    const run = await runTarget(count)
    assert.equal(run.result.status, 'SAME')
    assert.equal(run.result.probeCount, count)
    assert.equal(run.result.parsedProbeCount, count)
    assert.equal(run.result.correctProbeCount, count)
    assert.equal(run.result.incorrectProbeCount, 0)
    assert.equal(run.result.correctRate, 1)
    assert.equal(run.result.requestCount, count / 10)
    assert.equal(run.requestCount, count / 10)
    assert.equal(run.evidence.result.selectedProbeCount, count)
    assert.equal(run.evidence.result.parsedProbeCount, count)
    assert.equal(run.evidence.evidenceLevel, 'proxy-observation-with-verified-response-auth-no-payment-evidence')
    assert.equal(run.evidence.exchanges.every((exchange) => exchange.responseAuth.status === 'verified'), true)
    assert.deepEqual({ ...run.result.cost, estimatedCostUsd: 0 }, {
      inputTokens: count * 10,
      outputTokens: count * 2,
      totalTokens: count * 12,
      estimatedCostUsd: 0,
      pricedExchangeCount: count / 10,
      missingCostExchangeCount: 0,
    })
    assert.ok(Math.abs(run.result.cost.estimatedCostUsd - (count / 10) * 0.00014) < 1e-12)
    assert.deepEqual(run.evidence.result.cost, run.result.cost)
    for (const request of run.requests) {
      assert.equal((request.headers as Record<string, string>)['x-antseed-pin-peer'], '11'.repeat(20))
    }
  }
})

test('audit batches use recorded crypto-random prompt variants', async () => {
  const run = await runTarget(500)
  assert.equal(run.result.status, 'SAME')
  const used = new Set<string>()
  for (const exchange of run.evidence.exchanges) {
    const variantId = exchange.promptVariantId
    assert.ok(variantId && KBF_PROMPT_VARIANT_IDS.includes(variantId))
    used.add(variantId)
    const body = JSON.parse(Buffer.from(exchange.request.bodyBase64, 'base64').toString('utf8')) as {
      messages: Array<{ role: string; content: string }>
    }
    const variant = getKbfPromptVariant(variantId)
    assert.equal(body.messages[0]?.content, variant.systemPrompt)
    assert.equal(body.messages[1]?.content.startsWith(variant.task), true)
  }
  assert.ok(used.size > 1, 'expected more than one prompt variant across 50 batches')
})

test('audits send the reference thinking suppression but no other reference-endpoint settings', async () => {
  const legacy = reference(100)
  legacy.queryProfile.reasoningStrategy = 'bare'
  legacy.queryProfile.requestOverrides = { reasoning_effort: 'none', reasoning: { effort: 'low' }, provider: { order: ['X'] } }
  legacy.queryProfile.requestOmissions = ['temperature', 'top_p']
  const run = await runTarget(100, 'valid', 0, 'verified', true, 10_000, undefined, undefined, legacy)
  assert.equal(run.result.status, 'SAME')
  assert.equal(run.requests.length, 10)
  for (const request of run.requests) {
    const body = JSON.parse(request.body) as Record<string, unknown>
    assert.equal(body.temperature, 0)
    assert.equal(body.max_tokens, legacy.queryProfile.maxTokensPerRequest)
    assert.equal(body.stream, false)
    // `n` and `top_p` are left out, as in the KBF reference code: Anthropic-Messages-only
    // sellers reject `n`, and several upstreams reject `top_p` (Kimi K3, Opus 5, Opus 4.6).
    assert.equal(body.n, undefined)
    assert.equal(body.top_p, undefined)
    // Without per-seller discovery (`sellerThinking` unset), the target gets the reference's suppression.
    assert.equal(body.reasoning_effort, 'none')
    assert.deepEqual(body.reasoning, { effort: 'low' })
    assert.equal(body.provider, undefined)
  }
})

test('audits append the reference prefill and record nothing when the seller accepts it', async () => {
  const prefilled = reference(40)
  prefilled.generator.params.referenceEndpointRequest = {
    reasoningStrategy: 'prefill', requestOverrides: {}, requestOmissions: [], assistantPrefill: '<think></think>',
  }
  const run = await runTarget(40, 'valid', 0, 'verified', true, 10_000, undefined, undefined, prefilled)
  assert.equal(run.result.status, 'SAME')
  for (const exchange of run.evidence.exchanges) {
    assert.equal(exchange.omittedThinkingSuppression, undefined)
    const sent = JSON.parse(Buffer.from(exchange.request.bodyBase64, 'base64').toString('utf8')) as {
      messages: Array<{ role: string; content: string }>
    }
    assert.deepEqual(sent.messages.at(-1), { role: 'assistant', content: '<think></think>' })
  }
})

test('a seller refusing the thinking suppression is re-asked without it and the omission is recorded', async () => {
  const suppressed = reference(40)
  suppressed.generator.params.referenceEndpointRequest = {
    reasoningStrategy: 'reasoning-effort-none', requestOverrides: { reasoning: { effort: 'none' } }, requestOmissions: [],
  }
  const run = await runTarget(40, 'thinking-rejected', 0, 'verified', true, 10_000, undefined, undefined, suppressed)
  assert.equal(run.result.status, 'SAME')
  const bodies = run.requests.map((request) => JSON.parse(request.body) as Record<string, unknown>)
  const refused = bodies.filter((body) => 'reasoning' in body)
  assert.ok(refused.length >= 1 && refused.length <= 2, `expected at most one refused request per concurrent batch, got ${refused.length}`)
  for (const exchange of run.evidence.exchanges) {
    assert.equal(exchange.omittedThinkingSuppression, true)
    const sent = JSON.parse(Buffer.from(exchange.request.bodyBase64, 'base64').toString('utf8')) as Record<string, unknown>
    assert.equal('reasoning' in sent, false)
    assert.equal(sent.temperature, 0)
  }
})

test('proxy runtime retries transient failures', async () => {
  const run = await runTarget(100, 'valid', 2)
  assert.equal(run.result.status, 'SAME')
  assert.equal(run.requestCount, 12)
  assert.equal(run.evidence.exchanges[0]?.attemptCount, 3)
})

test('proxy runtime retries one verified blank length response without usable token telemetry', async () => {
  const run = await runTarget(100, 'blank-length')
  const firstExchange = run.evidence.exchanges[0]
  const firstBatchRequests = run.requests.filter((request) => request.body.includes('test probe 1 value'))

  assert.equal(run.result.status, 'SAME')
  assert.equal(run.requestCount, 11)
  assert.equal(firstExchange?.attemptCount, 2)
  assert.equal(firstExchange?.requestIds.length, 2)
  assert.notEqual(firstExchange?.requestIds[0], firstExchange?.requestIds[1])
  assert.equal(firstExchange?.attemptCosts?.length, 2)
  assert.equal(firstExchange?.responseAuth.status, 'verified')
  assert.equal(firstBatchRequests.length, 2)
  assert.equal(firstBatchRequests[0]?.body, firstBatchRequests[1]?.body)
})

test('proxy runtime re-asks a persistently blank batch twice, then keeps the result', async () => {
  const run = await runTarget(100, 'persistent-blank-length')

  assert.equal(run.requestCount, 12)
  assert.equal(run.evidence.exchanges[0]?.attemptCount, 3)
  assert.equal(run.evidence.exchanges[0]?.requestIds.length, 3)
  assert.equal(run.evidence.exchanges[0]?.attemptCosts?.length, 3)
  // The other nine batches still give 90% coverage, so the audit reaches a verdict.
  assert.equal(run.result.status, 'SAME')
  assert.equal(run.result.parsedProbeCount, 90)
})

test('a batch missing any answer is re-asked until it is complete', async () => {
  const run = await runTarget(100, 'sparse-then-better')
  const first = run.evidence.exchanges[0]!
  // Attempts gave 3, 8 and 10 answers: the 8-answer try is still re-asked, and the full one is kept.
  assert.equal(first.attemptCount, 3)
  assert.equal(first.requestIds.length, 3)
  assert.equal(first.attemptCosts?.length, 3)
  assert.equal(first.answers.filter((answer) => answer !== null).length, 10)
  assert.equal(first.responseAuth.requestId, first.requestIds[2])
  assert.equal(run.requestCount, 12)
  assert.equal(run.result.status, 'SAME')
  assert.equal(run.result.parsedProbeCount, 100)
  assert.equal(run.evidence.result.stats.targetHamming, 0)
})

test('a low-coverage batch keeps its best attempt after two re-asks', async () => {
  const run = await runTarget(100, 'sparse-best-first')
  const first = run.evidence.exchanges[0]!
  assert.equal(first.attemptCount, 3)
  assert.equal(first.requestIds.length, 3)
  // Attempts gave 4, 2 and 3 answers; the first (4 answers) is kept with its own ResponseAuth.
  assert.equal(first.answers.filter((answer) => answer !== null).length, 4)
  assert.equal(first.responseAuth.requestId, first.requestIds[0])
  assert.equal(run.requestCount, 12)
})

test('stale model advertisement skips after one model-not-found response', async () => {
  const run = await runSkippedTarget(Response.json({
    error: {
      type: 'invalid_request_error',
      code: 'model_not_found',
      message: 'Service "GPT-5.6-SOL" is not served by this peer.',
    },
  }, { status: 400 }))
  assert.equal(run.requestCount, 1)
  assert.equal(run.result.code, 'stale_model_advertisement')
  assert.match(run.result.reason, /advertised GPT-5\.6-SOL/)
  assert.equal(run.evidence.exchange.attemptCount, 1)
})

test('an upstream "Unknown model" answer is a stale advertisement, not an audit failure', async () => {
  const run = await runSkippedTarget(Response.json({
    error: { type: 'invalid_request_error', message: 'Unknown model: claude-sonnet-5.5' },
  }, { status: 400 }))
  assert.equal(run.requestCount, 1)
  assert.equal(run.result.code, 'stale_model_advertisement')
})

test('deleted upstream credentials skip after the first batch with a structured reason', async () => {
  const run = await runSkippedTarget(Response.json({
    code: 'GROUP_DELETED',
    message: 'API Key group was deleted',
  }, { status: 403 }))
  assert.equal(run.requestCount, 1)
  assert.equal(run.result.code, 'upstream_credentials_invalid')
  assert.equal(run.result.outcomeReason?.nextAction, 'seller must repair credentials')
  assert.equal(run.evidence.result.outcomeReason?.code, 'upstream_credentials_invalid')
})

test('a seller refusing temperature is detected, asked without it and judged', async () => {
  const run = await runTarget(40, 'sampling-rejected')
  assert.equal(run.result.status, 'SAME')
  const bodies = run.requests.map((request) => JSON.parse(request.body) as Record<string, unknown>)
  const withSampling = bodies.filter((body) => 'temperature' in body || 'top_p' in body)
  assert.ok(withSampling.length >= 1 && withSampling.length <= 2, `expected at most one refused request per concurrent batch, got ${withSampling.length}`)
  assert.equal(bodies.length, run.evidence.exchanges.length + withSampling.length)
  for (const exchange of run.evidence.exchanges) {
    assert.deepEqual(exchange.omittedSamplingFields, ['temperature'])
    const sent = JSON.parse(Buffer.from(exchange.request.bodyBase64, 'base64').toString('utf8')) as Record<string, unknown>
    assert.equal('temperature' in sent, false)
    assert.equal('top_p' in sent, false)
  }
})

test('a seller is judged against the calibration of its set, sent in the same batches, and the evidence carries it', async () => {
  const base = reference(40)
  const outcomes = base.probes.map((probe, index) => {
    const answers = [index < 4 ? probe.consensus + 5 : probe.consensus]
    return { probeId: probe.id, answers, matches: computeMatchVector(answers, [probe]) }
  })
  const calibration: KbfReferenceCalibrationV1 = {
    version: 1, method: KBF_CALIBRATION_METHOD, passes: 1, ...aggregateKbfSelfTestOutcomes(outcomes), calibratedAt: '2026-08-06T00:00:00.000Z',
    batches: kbfAuditBatches(base.probes).map((batch, batchIndex) => ({
      pass: 0, batchIndex, probeIds: batch.probes.map((probe) => probe.id), promptVariantId: 'v1', attempts: 1,
    })),
  }
  const calibrated = { ...base, calibration }
  calibrated.referenceId = computeReferenceId(calibrated)
  const run = await runTarget(40, 'valid', 0, 'verified', true, 10_000, undefined, undefined, calibrated)
  assert.equal(run.evidence.result.stats.selfHamming, 4)
  assert.equal(run.evidence.result.stats.selfTotal, 40)
  assert.ok(run.evidence.result.stats.p0Cp99! > clopperPearsonUpper(base.selfTest.hamming, base.selfTest.total, 0.99))
  assert.deepEqual(run.evidence.reference.calibration, calibration)
  assert.deepEqual(run.evidence.exchanges.map((exchange) => exchange.probeIds), calibration.batches.map((batch) => batch.probeIds))
})

test('canonical audits send temperature and record no omission', async () => {
  const run = await runTarget(40)
  for (const exchange of run.evidence.exchanges) {
    assert.equal(exchange.omittedSamplingFields, undefined)
    const sent = JSON.parse(Buffer.from(exchange.request.bodyBase64, 'base64').toString('utf8')) as Record<string, unknown>
    assert.equal(sent.temperature, 0)
  }
})

test('canonical temperature rejection skips after the first batch', async () => {
  const run = await runSkippedTarget(Response.json({
    error: { message: 'invalid temperature: only 0.6 is allowed for this model' },
  }, { status: 400 }))
  assert.equal(run.requestCount, 1)
  assert.equal(run.result.code, 'request_profile_incompatible')
  assert.equal(run.result.outcomeReason?.source, 'request_profile')
})

test('proxy runtime reduces seller concurrency after HTTP 429', async () => {
  const run = await runTarget(40, 'rate-limited')
  // Three of four batches answered: 75% coverage is enough for a verdict.
  assert.equal(run.result.status, 'SAME')
  assert.equal(run.result.parsedProbeCount, 30)
  assert.equal(run.evidence.exchanges[1]?.response?.statusCode, 429)
  assert.equal(run.evidence.exchanges[1]?.attemptCount, 5)
  assert.equal(run.finalBatchStartedAfterSlow, true)
})

test('an out-of-range answer is unscored, not counted wrong, and its batch is re-asked', async () => {
  const run = await runTarget(100, 'out-of-range')
  // Only the first try returns the out-of-range answer; the re-ask answers every probe.
  assert.equal(run.result.status, 'SAME')
  assert.equal(run.requestCount, 11)
  assert.equal(run.result.parsedProbeCount, 100)
  assert.equal(run.evidence.result.stats.targetHamming, 0)
  assert.equal(run.evidence.result.stats.targetTotal, 100)
  const reasked = run.evidence.exchanges.find((exchange) => exchange.attemptCount === 2)
  assert.ok(reasked, 'the batch with the out-of-range answer is asked twice')
})

for (const answerMode of ['malformed', 'empty-responses', 'content-filter'] as const) {
  test(`${answerMode} completed responses are unavailable and produce UNDETERMINED`, async () => {
    const run = await runTarget(100, answerMode)
    assert.equal(run.result.status, 'UNDETERMINED')
    assert.equal(run.result.parsedProbeCount, 0)
    assert.equal(run.evidence.result.stats.targetHamming, 0)
    assert.equal(run.evidence.result.stats.targetTotal, 0)
    assert.equal(run.result.outcomeReason?.code, 'malformed_output')
    assert.equal(run.result.outcomeReason?.affectedBatchCount, 10)
    assert.equal(run.result.outcomeReason?.nextAction, 'seller must return parseable output')
    // Each empty batch is asked three times (first try plus two re-asks), as in the KBF reference code.
    assert.equal(run.requestCount, 30)
    assert.equal(run.evidence.exchanges.every((exchange) => exchange.attemptCount === 3), true)
    assert.equal(run.evidence.exchanges.every((exchange) => (
      exchange.status === 'succeeded'
      && exchange.outcomeReason?.code === 'malformed_output'
      && exchange.matches.every((match) => match === null)
    )), true)
  })
}

test('fully parsed wrong answers are DIFF', async () => {
  const run = await runTarget(100, 'all-wrong')
  assert.equal(run.result.status, 'DIFF')
  assert.equal(run.result.parsedProbeCount, 100)
  assert.equal(run.evidence.result.stats.targetHamming, 100)
  assert.equal(run.evidence.result.stats.targetTotal, 100)
  assert.equal(run.result.outcomeReason, null)
})

test('kbf-coverage-v1: a seller whose answers are far off and whose other batches fail is DIFF under 0.8 coverage, and its evidence names the rule', async () => {
  const run = await runTarget(100, 'wrong-then-down')
  assert.equal(run.result.parsedProbeCount, 60)
  assert.equal(run.evidence.result.stats.targetTotal, 60)
  assert.equal(run.evidence.result.stats.targetHamming, 60)
  assert.equal(run.result.status, 'DIFF')
  assert.equal(run.evidence.result.verdict, 'DIFF')
  assert.equal(run.evidence.result.coverageRule, 'kbf-coverage-v1')
  assert.equal(run.result.coverageRule, 'kbf-coverage-v1')
  assert.match(run.evidence.result.verdictReason ?? '', /over 60 scored answers \(kbf-coverage-v1\), though coverage 0\.6000 is below 0\.8/)
  assert.deepEqual(run.evidence.exchanges.map((exchange) => exchange.status), [...Array(6).fill('succeeded'), ...Array(4).fill('failed')])
})

test('selective omissions are unscored, and a batch missing most answers is re-asked', async () => {
  const run = await runTarget(100, 'partial-malformed')
  // Every attempt answers only the first probe of each batch: 10 scored answers is under half.
  assert.equal(run.result.status, 'UNDETERMINED')
  assert.equal(run.result.parsedProbeCount, 10)
  assert.equal(run.evidence.result.stats.targetHamming, 0)
  assert.equal(run.evidence.result.stats.targetTotal, 10)
  assert.equal(run.requestCount, 30)
  assert.equal(run.evidence.exchanges.every((exchange) => (
    exchange.matches[0] === 1
    && exchange.matches.slice(1).every((match) => match === null)
    && exchange.outcomeReason === null
    && exchange.attemptCount === 3
  )), true)
})

test('one wholly malformed batch is left unscored and can be repaired by resume', async () => {
  const first = await runTarget(100, 'malformed-first-batch')
  // 90% of probes scored: enough for a verdict, the malformed batch is simply left out.
  assert.equal(first.result.status, 'SAME')
  assert.equal(first.result.parsedProbeCount, 90)
  assert.equal(first.evidence.exchanges[0]?.outcomeReason?.code, 'malformed_output')
  assert.equal(first.evidence.exchanges[0]?.attemptCount, 3)
  assert.equal(first.evidence.exchanges[0]?.matches.every((match) => match === null), true)

  const resumed = await runTarget(100, 'valid', 0, 'verified', true, 10_000, {
    parentAuditId: first.result.auditId,
    reservationAuditId: first.result.auditId,
    parentEvidenceHash: first.result.evidenceHash,
    exchanges: first.evidence.exchanges,
  })
  assert.equal(resumed.result.status, 'SAME')
  assert.equal(resumed.requestCount, 1)
  assert.deepEqual(resumed.evidence.resume?.reusedBatchIndexes, [1, 2, 3, 4, 5, 6, 7, 8, 9])
})

test('responses SSE is decoded even when the request used stream false', async () => {
  const run = await runTarget(100, 'sse')
  assert.equal(run.result.status, 'SAME')
  assert.equal(run.result.parsedProbeCount, 100)
  assert.equal(run.evidence.result.stats.targetHamming, 0)
})

test('exhausted transport retries produce UNDETERMINED evidence', async () => {
  const run = await runTarget(100, 'transport-failure')
  assert.equal(run.result.status, 'UNDETERMINED')
  assert.equal(run.result.parsedProbeCount, 0)
  assert.equal(run.evidence.result.stats.targetTotal, 0)
  assert.equal(run.requestCount, 5)
  assert.equal(run.evidence.exchanges.every((exchange) => exchange.status === 'failed'), true)
  assert.equal(run.result.outcomeReason?.code, 'transport_error')
  assert.equal(run.result.outcomeReason?.affectedBatchCount, 10)
  assert.equal(run.result.cost.pricedExchangeCount, 0)
  assert.equal(run.result.cost.missingCostExchangeCount, 10)
})

test('semantic temporarily-unavailable HTTP 400 retries and remains resumable', async () => {
  const run = await runTarget(100, 'semantic-unavailable')
  assert.equal(run.requestCount, 5)
  assert.equal(run.result.status, 'UNDETERMINED')
  assert.equal(run.result.outcomeReason?.code, 'temporarily_unavailable')
  assert.equal(run.result.outcomeReason?.retryable, true)
})

test('resume reuses authenticated batches and requests only unresolved batches', async () => {
  const first = await runTarget(40, 'rate-limited')
  assert.equal(first.evidence.exchanges[1]?.status, 'failed')
  const resumed = await runTarget(40, 'valid', 0, 'verified', true, 10_000, {
    parentAuditId: first.result.auditId,
    reservationAuditId: first.result.auditId,
    parentEvidenceHash: first.result.evidenceHash,
    exchanges: first.evidence.exchanges,
  })
  assert.equal(resumed.result.status, 'SAME')
  assert.equal(resumed.requestCount, 1)
  assert.deepEqual(resumed.evidence.resume?.reusedBatchIndexes, [0, 2, 3])
  assert.equal(resumed.evidence.resume?.reservationAuditId, first.result.auditId)
  assert.equal(resumed.result.cost.pricedExchangeCount, 1)
  assert.equal(resumed.result.cumulativeCost?.pricedExchangeCount, 4)
})

test('repeated resume preserves the original seller reservation audit id', async () => {
  const first = await runTarget(40, 'rate-limited')
  const second = await runTarget(40, 'rate-limited', 0, 'verified', true, 10_000, {
    parentAuditId: first.result.auditId,
    reservationAuditId: first.result.auditId,
    parentEvidenceHash: first.result.evidenceHash,
    exchanges: first.evidence.exchanges,
  })
  const third = await runTarget(40, 'valid', 0, 'verified', true, 10_000, {
    parentAuditId: second.result.auditId,
    reservationAuditId: second.evidence.resume?.reservationAuditId ?? second.result.auditId,
    parentEvidenceHash: second.result.evidenceHash,
    exchanges: second.evidence.exchanges,
  })

  assert.equal(third.result.status, 'SAME')
  assert.equal(third.evidence.resume?.parentAuditId, second.result.auditId)
  assert.equal(third.evidence.resume?.reservationAuditId, first.result.auditId)
})

test('batch checkpoints retain run identity for interrupted-run discovery', async () => {
  const run = await runTarget(40, 'rate-limited', 0, 'verified', true, 10_000, undefined, {
    runId: 'run-checkpoint',
    epoch: '42',
    model: 'gpt-5.6-sol',
  })
  assert.equal(run.checkpoints.length, 1)
  assert.equal(run.checkpoints[0]?.checkpoint.runId, 'run-checkpoint')
  assert.equal(run.checkpoints[0]?.checkpoint.epoch, '42')
  assert.equal(run.checkpoints[0]?.checkpoint.model, 'gpt-5.6-sol')
  assert.equal(run.checkpoints[0]?.checkpoint.exchanges.length, 4)
})

test('checkpoint discovery ignores pre-resume checkpoints without run identity', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-verifier-legacy-checkpoint-'))
  try {
    const checkpointDirectory = join(directory, '.checkpoints')
    await mkdir(checkpointDirectory, { recursive: true })
    await writeFile(join(checkpointDirectory, 'legacy.json'), JSON.stringify({
      version: 1,
      kind: 'antseed-verifier-audit-checkpoint',
      auditId: 'legacy-audit',
      exchanges: [],
    }))
    assert.deepEqual(await readModelAuditCheckpoints(directory), [])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('seller audit deadline aborts all remaining batches', async () => {
  const startedAt = Date.now()
  const run = await runTarget(100, 'hanging', 0, 'verified', true, 25)
  assert.equal(run.result.status, 'UNDETERMINED')
  assert.equal(run.result.parsedProbeCount, 0)
  assert.equal(Date.now() - startedAt < 1_000, true)
  assert.equal(run.evidence.exchanges.every((exchange) => (
    exchange.failureReason?.includes('seller sent no answer for 25ms')
  )), true)
})

test('successful exchanges without telemetry remain explicitly unpriced', async () => {
  const run = await runTarget(100, 'valid', 0, 'verified', false)
  assert.equal(run.result.cost.estimatedCostUsd, 0)
  assert.equal(run.result.cost.pricedExchangeCount, 0)
  assert.equal(run.result.cost.missingCostExchangeCount, 10)
  assert.equal(run.evidence.exchanges.every((exchange) => exchange.cost === null), true)
})

for (const authMode of ['missing', 'unverified', 'wrong-request', 'wrong-seller', 'wrong-service'] as const) {
  test(`${authMode} ResponseAuth forces an UNDETERMINED verdict`, async () => {
    const run = await runTarget(100, 'valid', 0, authMode)
    assert.equal(run.result.status, 'UNDETERMINED')
    assert.match(run.evidence.result.verdictReason ?? '', /lacked valid verified ResponseAuth/)
  })
}

// ── Seller thinking discovery (KBF reference code `discover_thinking_strategy`, per endpoint) ──

/** `null`: the seller never answers this request. */
type FakeSeller = (body: Record<string, unknown>) => { content: string; reasoningTokens: number; finishReason?: string } | Response | null

function verifiedReader(): ResponseAuthReader {
  return {
    async waitForVerified(input) {
      const record = {
        version: 1 as const, requestId: input.requestId, buyerPeerId: '22'.repeat(20), sellerPeerId: input.sellerPeerId,
        advertisedService: input.advertisedService, provider: 'test', statusCode: 200,
        requestHash: `0x${'44'.repeat(32)}`, responseHash: `0x${'55'.repeat(32)}`,
        responseStartedAt: Date.now(), responseCompletedAt: Date.now(), signature: `0x${'66'.repeat(65)}`,
        receivedAt: Date.now(), verified: true, verificationError: null, requestPreimage: null, responsePreimage: null,
      }
      return {
        requestId: input.requestId, status: 'verified', responseAuth: record,
        signedPreimages: {
          encoding: 'antseed-http-codec-v1', signatureEncoding: 'antseed-response-auth-signing-v1',
          requestBase64: 'AA==', responseBase64: 'AA==', responseAuthSigningBase64: 'AA==',
          requestHash: record.requestHash, responseHash: record.responseHash,
        },
        failureReason: null,
      }
    },
    close() {},
  }
}

/** Correct answers to whatever the request asks: the test probes, or the fixed discovery batch. */
function correctAnswers(body: Record<string, unknown>): string {
  const prompt = (body.messages as Array<{ role: string; content: string }>).filter((message) => message.role !== 'assistant').at(-1)!.content
  const probes = [...prompt.matchAll(/test probe (\d+) value is ___/g)].map((match) => Number(match[1]))
  const values = probes.length > 0 ? probes : [78.37, 79, 299792458, 1538, 206, 12, 100, 9.81, 8, 0]
  return values.map((value, index) => `(${index + 1}) ${value}`).join('\n')
}

const isDiscovery = (body: Record<string, unknown>) => JSON.stringify(body.messages).includes('atomic number of gold')

/** A seller whose model thinks whatever it is told and needs ~3,000 tokens before answering. */
const thinkingSeller: FakeSeller = (body) => (body.max_tokens as number) < 4_000
  ? { content: '', reasoningTokens: body.max_tokens as number, finishReason: 'length' }
  : { content: correctAnswers(body), reasoningTokens: 3_000 }

async function auditWithDiscovery(
  seller: FakeSeller,
  options: {
    cache?: Map<string, Promise<import('./proxy-evidence.js').SellerThinkingDiscoveryV1>>
    count?: number
    /** Each batch request takes this long before the seller answers. */
    batchDelayMs?: number
    auditTimeoutMs?: number
    auditMaxTimeoutMs?: number
    batchConcurrency?: number
    /** Each checkpoint write takes this much longer: the auditor's own time between batches. */
    checkpointDelayMs?: number
    reference?: KbfReferenceV1
    reader?: ResponseAuthReader
    outputCap?: OutputCapScreen<KbfReferenceV1>
    onCheckpoint?: (checkpoint: unknown) => void
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-verifier-thinking-'))
  const bodies: Array<Record<string, unknown>> = []
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(new TextDecoder().decode(init!.body as Uint8Array)) as Record<string, unknown>
    bodies.push(body)
    const requestId = new Headers(init?.headers).get('x-antseed-request-id')!
    if (options.batchDelayMs && !isDiscovery(body)) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, options.batchDelayMs)
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(new DOMException('aborted', 'AbortError'))
        }, { once: true })
      })
    }
    const reply = seller(body)
    if (reply === null) {
      return await new Promise<never>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
      })
    }
    if (reply instanceof Response) return reply
    return Response.json({
      choices: [{ message: { content: reply.content }, finish_reason: reply.finishReason ?? 'stop' }],
      usage: { completion_tokens: reply.reasoningTokens + 20, completion_tokens_details: { reasoning_tokens: reply.reasoningTokens } },
    }, { headers: {
      'x-antseed-request-id': requestId,
      'x-antseed-input-tokens': '100', 'x-antseed-output-tokens': '20', 'x-antseed-total-tokens': '120',
      'x-antseed-input-usd-per-million': '1', 'x-antseed-output-usd-per-million': '2',
      'x-antseed-estimated-cost-usd': '0.00014', 'x-antseed-token-source': 'usage',
      'x-antseed-provider': 'test', 'x-antseed-service': 'GPT-5.6-SOL',
    } })
  }
  const count = options.count ?? 40
  try {
    const result = await verifyModelTarget({
      context: {
        priceCap: undefined,
        proxy: { baseUrl: 'http://127.0.0.1:8377', statePath: join(directory, 'buyer.state.json'), pid: process.pid, peers: [peer()] },
        evidenceDir: directory,
        requestTimeoutMs: 10_000,
        auditTimeoutMs: options.auditTimeoutMs ?? 10_000,
        ...(options.auditMaxTimeoutMs ? { auditMaxTimeoutMs: options.auditMaxTimeoutMs } : {}),
        responseAuthReader: options.reader ?? verifiedReader(),
        batchConcurrency: options.batchConcurrency ?? 2,
        batchConcurrencyPromotionLatencyMs: 30_000,
        batchLimiter: new ConcurrencyLimiter(2),
        fetchFn,
        sleepFn: async () => undefined,
        sellerThinking: options.cache ?? new Map(),
        ...(options.outputCap ? { outputCap: options.outputCap } : {}),
        ...(options.checkpointDelayMs || options.onCheckpoint ? {
          writeCheckpoint: async (path: string, value: unknown) => {
            options.onCheckpoint?.(value)
            await new Promise((resolve) => setTimeout(resolve, options.checkpointDelayMs))
            await writeJsonAtomic(path, value)
          },
        } : {}),
      },
      target: peer(),
      service: 'GPT-5.6-SOL',
      reference: options.reference ?? reference(count),
    })
    if (result.status === 'SKIPPED') throw new Error(`unexpected skip: ${result.reason}`)
    const evidence = JSON.parse(await readFile(result.evidencePath, 'utf8')) as ProxyAuditEvidenceV1
    return {
      result,
      evidence,
      discoveryBodies: bodies.filter(isDiscovery),
      batchBodies: bodies.filter((body) => !isDiscovery(body)),
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test('a seller that thinks whatever it is told is audited with 50x the token budget, as in the KBF reference code', async () => {
  const cache = new Map()
  const run = await auditWithDiscovery(thinkingSeller, { cache })
  const discovery = run.evidence.sellerThinking!
  assert.equal(discovery.method, 'kbf-reference-code-2026-09-30')
  assert.equal(discovery.strategy, 'bare-expanded')
  assert.deepEqual(discovery.attempts.map((attempt) => attempt.strategy), [
    'reasoning-effort-none', 'reasoning-effort-minimal', 'disable-thinking', 'enable-thinking-false', 'prefill', 'bare', 'bare-expanded',
  ])
  assert.deepEqual(discovery.attempts.map((attempt) => attempt.maxTokens), [800, 800, 800, 800, 800, 800, 40_000])
  assert.equal(discovery.attempts.at(-1)!.validAnswers, 10)
  for (const attempt of discovery.attempts) assert.equal(attempt.requestIds.length, 1)
  assert.equal(run.discoveryBodies.length, 7)
  // Every batch gets the room to think and answer, without suppression fields.
  assert.equal(discovery.maxTokens, 40_000)
  for (const body of run.batchBodies) {
    assert.equal(body.max_tokens, 40_000)
    assert.equal('reasoning' in body, false)
  }
  assert.equal(run.result.status, 'SAME')
  assert.equal(run.result.parsedProbeCount, 40)
  // The discovery requests are paid for and counted with the audit's batches.
  assert.equal(run.result.cost.pricedExchangeCount, 7 + run.batchBodies.length)

  // The seller's next audit in the run (e.g. a close call's extra set) reuses the discovery.
  const next = await auditWithDiscovery(thinkingSeller, { cache })
  assert.equal(next.discoveryBodies.length, 0)
  assert.equal(next.evidence.sellerThinking!.reused, true)
  assert.equal(next.evidence.sellerThinking!.strategy, 'bare-expanded')
  assert.equal(next.result.cost.pricedExchangeCount, next.batchBodies.length)
  for (const body of next.batchBodies) assert.equal(body.max_tokens, 40_000)
})

test('the first strategy a seller honours is used, and its batches keep the reference budget', async () => {
  // Honours `reasoning: {effort: "none"}`; would think through anything else.
  const run = await auditWithDiscovery((body) => (body.reasoning as { effort?: string } | undefined)?.effort === 'none'
    ? { content: correctAnswers(body), reasoningTokens: 0 }
    : thinkingSeller(body))
  assert.equal(run.evidence.sellerThinking!.strategy, 'reasoning-effort-none')
  assert.equal(run.discoveryBodies.length, 1)
  for (const body of run.batchBodies) {
    assert.deepEqual(body.reasoning, { effort: 'none' })
    assert.equal(body.max_tokens, reference(40).queryProfile.maxTokensPerRequest)
  }
  assert.equal(run.result.status, 'SAME')
})

test('a strategy the seller accepts but ignores (reasoning tokens > 0) is passed over', async () => {
  // Accepts `reasoning` but still thinks a little; only `thinking: {type: "disabled"}` works.
  const run = await auditWithDiscovery((body) => body.thinking
    ? { content: correctAnswers(body), reasoningTokens: 0 }
    : { content: correctAnswers(body), reasoningTokens: 120 })
  const discovery = run.evidence.sellerThinking!
  assert.deepEqual(discovery.attempts.map((attempt) => [attempt.strategy, attempt.validAnswers, attempt.reasoningTokens]), [
    ['reasoning-effort-none', 10, 120],
    ['reasoning-effort-minimal', 10, 120],
    ['disable-thinking', 10, 0],
  ])
  assert.equal(discovery.strategy, 'disable-thinking')
  for (const body of run.batchBodies) assert.deepEqual(body.thinking, { type: 'disabled' })
})

test('discovery stops at an unreachable seller and the audit falls back to the reference suppression', async () => {
  const run = await auditWithDiscovery(() => new Response('unavailable', { status: 502 }))
  const discovery = run.evidence.sellerThinking!
  assert.equal(discovery.strategy, null)
  assert.match(discovery.failure ?? '', /HTTP 502/)
  // Three tries each of the first two strategies, then nothing more is sent.
  assert.equal(run.discoveryBodies.length, 6)
  assert.deepEqual(discovery.attempts.map((attempt) => attempt.requestIds.length), [3, 3, 0, 0, 0, 0, 0])
  assert.equal(run.result.status, 'UNDETERMINED')
  for (const body of run.batchBodies) assert.equal(body.max_tokens, reference(40).queryProfile.maxTokensPerRequest)
})

/** What the buyer proxy answers for a seller's 200 that said it failed, and for one that is only empty. */
const failed200 = () => Response.json({ error: { type: 'api_error', message: 'The seller could not complete this request' } }, { status: 424 })
const empty200 = () => Response.json({ choices: [{ message: { role: 'assistant', content: null }, finish_reason: 'stop' }] })

for (const table of [true, false]) {
  test(`discovery reads a 200 that said it failed (424) as an empty answer, not a refused setting (thinking table: ${table})`, async () => {
    const base = reference(40)
    const bank: KbfReferenceV1 = table
      ? { ...base, referenceModel: 'claude-opus-5.5', generator: { ...base.generator, params: { referenceProvider: { pinned: { provider: 'anthropic' } } } } }
      : { ...base, generator: { ...base.generator, params: {
        referenceEndpointRequest: { reasoningStrategy: 'reasoning-effort-minimal' },
        thinkingDiscovery: { target: { strategy: 'reasoning-effort-minimal' } },
      } } }
    const audit = async (first: () => Response) => {
      const cache: NonNullable<Parameters<typeof auditWithDiscovery>[1]>['cache'] = new Map()
      let asked = 0
      const seller: FakeSeller = (body) => isDiscovery(body) && (asked += 1) === 1 ? first() : { content: correctAnswers(body), reasoningTokens: 0 }
      const run = await auditWithDiscovery(seller, { reference: bank, cache })
      const { strategy, attempts } = run.evidence.sellerThinking!
      // The run's next audit of the seller, such as a close call's extra questions, shares the discovery.
      const next = await auditWithDiscovery(seller, { reference: bank, cache })
      return {
        strategy, attempts: attempts.map(({ requestIds, ...attempt }) => ({ ...attempt, requests: requestIds.length })),
        settings: run.batchBodies.map((body) => body.reasoning_effort ?? body.reasoning), again: next.discoveryBodies.length, status: run.result.status,
      }
    }
    const failed = await audit(failed200)
    assert.deepEqual(failed, await audit(empty200))
    assert.deepEqual(failed.attempts.map((attempt) => attempt.strategy), table ? ['chat-reasoning-effort-low'] : ['reasoning-effort-minimal', 'reasoning-effort-none'])
    assert.equal(failed.again, 0)
    // A refused setting still gets its fallback or nearest equivalent.
    const refused = await audit(() => new Response('refused', { status: 400 }))
    assert.equal(refused.attempts[1]!.strategy, table ? 'chat-reasoning-effort-minimal' : 'reasoning-effort-low')
  })
}

test('question batches answered with a 200 that said it failed (424) are asked no more often than empty ones', async () => {
  const batches = async (reply: () => Response) => (await auditWithDiscovery((body) => isDiscovery(body)
    ? { content: correctAnswers(body), reasoningTokens: 0 }
    : reply())).batchBodies.length
  // Four batches: an empty 200 (unsigned here) is asked once more, a 424 never.
  assert.equal(await batches(failed200), 4)
  assert.equal(await batches(empty200), 8)
})

test('a slow seller that keeps answering finishes its audit past the idle limit', async () => {
  // Reasoning models take 30-90 s per batch, so 17 batches outlast a fixed 10-minute total.
  const honest: FakeSeller = (body) => ({ content: correctAnswers(body), reasoningTokens: 0 })
  const run = await auditWithDiscovery(honest, { batchDelayMs: 40, auditTimeoutMs: 250, batchConcurrency: 1, count: 80 })
  // Eight batches one after another take ~320 ms, more than the 250 ms idle limit, but each answers in time.
  assert.equal(run.result.status, 'SAME')
  assert.equal(run.result.parsedProbeCount, 80)
})

test('the auditor\'s own time between batches does not count as the seller being idle', async () => {
  // A slow checkpoint write (a busy disk, a loaded host) is not the seller's silence.
  const honest: FakeSeller = (body) => ({ content: correctAnswers(body), reasoningTokens: 0 })
  const run = await auditWithDiscovery(honest, { batchDelayMs: 20, auditTimeoutMs: 100, batchConcurrency: 1, checkpointDelayMs: 150 })
  assert.equal(run.result.status, 'SAME')
  assert.equal(run.result.parsedProbeCount, 40)
})

test('a seller that stops answering mid-audit is cut off at the idle limit', async () => {
  let batches = 0
  const stalls: FakeSeller = (body) => {
    if (!isDiscovery(body) && (batches += 1) >= 3) return null
    return { content: correctAnswers(body), reasoningTokens: 0 }
  }
  const run = await auditWithDiscovery(stalls, { auditTimeoutMs: 100, batchConcurrency: 1 })
  assert.deepEqual(run.evidence.exchanges.map((exchange) => exchange.status), ['succeeded', 'succeeded', 'failed', 'failed'])
  assert.match(run.evidence.exchanges[2]!.failureReason ?? '', /seller sent no answer for 100ms/)
})

test('an audit stops at its total time limit, and says it was the auditor\'s limit', async () => {
  const honest: FakeSeller = (body) => ({ content: correctAnswers(body), reasoningTokens: 0 })
  // Two 400 ms batches answer by 800 ms, 300 ms before the 1100 ms limit (the limit counts the auditor's own time
  // too, which a busy CI runner stretches); the third would end at 1200 ms at the earliest, so it and the fourth
  // stop at the limit.
  const run = await auditWithDiscovery(honest, { batchDelayMs: 400, auditTimeoutMs: 600, auditMaxTimeoutMs: 1100, batchConcurrency: 1 })
  assert.deepEqual(run.evidence.exchanges.map((exchange) => exchange.status), ['succeeded', 'succeeded', 'failed', 'failed'])
  for (const exchange of run.evidence.exchanges.slice(2)) {
    assert.equal(exchange.failureReason, 'seller audit reached its time limit of 1100ms')
  }
  assert.equal(run.result.parsedProbeCount, 20)
})

/**
 * A seller audit with the billing check on a fake clock (`setTimeout` and `Date`): the questions take `questionMs` of
 * the seller's request time in all, spread over the four batches, and every pause between billing calls takes
 * `gapMs`. `onBillingCall` runs inside each billing request, before the seller answers it. The seller bills honestly.
 */
async function auditWithBilling(t: TestContext, options: {
  auditMaxTimeoutMs: number
  questionMs: number
  gapMs: number
  onBillingCall?: (call: number) => void
  /** The seller's connection drops when the audit stops it: a batch still out then fails rather than answers. */
  dropWhenStopped?: boolean
  /** An earlier attempt's checkpoint this audit resumes from. */
  resume?: ModelVerificationResumeInput
  auditId?: string
}) {
  const baseNow = Date.parse('2026-12-01T00:00:00.000Z')
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: baseNow })
  t.mock.method(performance, 'now', () => Date.now() - baseNow)
  const directory = await mkdtemp(join(tmpdir(), 'antseed-verifier-billing-clock-'))
  try {
    const service = 'GPT-5.6-SOL'
    const wallet = sellerWallet()
    const target = peer({
      peerId: wallet.peerId as PeerId,
      providerServiceApiProtocols: { test: { services: { [service]: ['openai-chat-completions'] } } },
    } as Partial<PeerInfo>)
    const proxy = mockBuyerProxy(new Map([[wallet.peerId, { behaviour: { protocols: ['openai-chat-completions'], cache: 'exact' }, wallet, service }]]))
    let billingCalls = 0
    const billing = createBillingScreen<KbfReferenceV1>({
      sellers: [{ peerId: wallet.peerId, service }],
      reference: async () => measureBillingReference({ ask: mockReferenceAsk() }),
      proxyBaseUrl: 'http://127.0.0.1:8377',
      responseAuthReader: proxy.responseAuthReader,
      limiter: new ConcurrencyLimiter(4),
      fetchFn: async (url, init) => {
        billingCalls += 1
        options.onBillingCall?.(billingCalls)
        return proxy.fetchFn(url, init)
      },
      gapMs: () => options.gapMs,
      pause: async (ms) => { t.mock.timers.tick(ms) },
    })
    const count = 40
    const fetchFn: typeof fetch = async (_url, init) => {
      const body = JSON.parse(new TextDecoder().decode(init!.body as Uint8Array)) as Record<string, unknown>
      const requestId = new Headers(init?.headers).get('x-antseed-request-id')!
      // The seller takes its share of the questions' time to answer each batch.
      t.mock.timers.tick(options.questionMs / (count / 10))
      if (options.dropWhenStopped && init?.signal?.aborted) throw new DOMException('aborted', 'AbortError')
      return Response.json({
        choices: [{ message: { content: correctAnswers(body) }, finish_reason: 'stop' }],
        usage: { completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 0 } },
      }, { headers: {
        'x-antseed-request-id': requestId,
        'x-antseed-input-tokens': '100', 'x-antseed-output-tokens': '20', 'x-antseed-total-tokens': '120',
        'x-antseed-input-usd-per-million': '1', 'x-antseed-output-usd-per-million': '2',
        'x-antseed-estimated-cost-usd': '0.00014', 'x-antseed-token-source': 'usage',
        'x-antseed-provider': 'test', 'x-antseed-service': service,
      } })
    }
    const result = await verifyModelTarget({
      context: {
        priceCap: undefined,
        proxy: { baseUrl: 'http://127.0.0.1:8377', statePath: join(directory, 'buyer.state.json'), pid: process.pid, peers: [target] },
        evidenceDir: directory,
        // Longer than any batch on the fake clock: only the audit's own limits stop a request.
        requestTimeoutMs: 2 * 60 * 60_000,
        auditTimeoutMs: 30 * 60_000,
        auditMaxTimeoutMs: options.auditMaxTimeoutMs,
        responseAuthReader: verifiedReader(),
        batchConcurrency: 1,
        batchConcurrencyPromotionLatencyMs: 30_000,
        batchLimiter: new ConcurrencyLimiter(1),
        fetchFn,
        sleepFn: async () => undefined,
        billing,
      },
      target,
      service,
      reference: reference(count),
      // A checkpoint names its run, so a later attempt finds it.
      checkpointIdentity: { runId: 'run-billing-clock', epoch: '1', model: 'gpt-5.6-sol' },
      ...(options.auditId ? { auditId: options.auditId } : {}),
      ...(options.resume ? { resume: options.resume } : {}),
    })
    if (result.status === 'SKIPPED') throw new Error(`unexpected skip: ${result.reason}`)
    const evidence = JSON.parse(await readFile(result.evidencePath, 'utf8')) as ProxyAuditEvidenceV1
    const checkpoints = await readModelAuditCheckpoints(directory)
    return { result, evidence, peerId: wallet.peerId, billingCalls, checkpoints }
  } finally {
    t.mock.timers.reset()
    await rm(directory, { recursive: true, force: true })
  }
}

test('the pauses between billing calls are off the audit\'s total time, and the seller\'s own request time stays on it', async (t) => {
  // The questions leave 2 minutes of the hour; the billing check's 20 pauses of 11.5 s take almost 4 minutes.
  const paused = await auditWithBilling(t, { auditMaxTimeoutMs: 60 * 60_000, questionMs: 58 * 60_000, gapMs: 11_500 })
  const billing = paused.evidence.billing!
  assert.equal(billing.outcome, 'clean', billing.reason ?? '')
  assert.deepEqual(billing.sessions.map((session) => session.calls.length), [8, 8, 7])
  assert.equal(billing.judgement!.answeredCalls, 23)
  validateBilling(JSON.parse(JSON.stringify(billing)), { auditedPeerId: paused.peerId, auditedService: paused.evidence.target.service })

  // A billing request the seller takes 3 minutes to answer, with 2 minutes left, still ends the audit at its limit.
  const slow = await auditWithBilling(t, {
    auditMaxTimeoutMs: 60 * 60_000, questionMs: 58 * 60_000, gapMs: 11_500,
    onBillingCall: (call) => { if (call === 3) t.mock.timers.tick(3 * 60_000) },
  })
  const stopped = slow.evidence.billing!
  assert.equal(stopped.outcome, 'inconclusive')
  assert.equal(stopped.reason, 'the audit was stopped while the billing check was running')
  assert.ok(stopped.sessions.length > 0)
  assert.ok(stopped.sessions.flatMap((session) => session.calls).length < 23)
  validateBilling(JSON.parse(JSON.stringify(stopped)), { auditedPeerId: slow.peerId, auditedService: slow.evidence.target.service })
})

test('a billing check the audit\'s time limit stops before it starts is stored as stopped, not left out', async (t) => {
  // The third question batch takes the audit past its hour, so no billing call is sent.
  const run = await auditWithBilling(t, { auditMaxTimeoutMs: 60 * 60_000, questionMs: 4 * 21 * 60_000, gapMs: 11_500 })
  const billing = run.evidence.billing
  assert.ok(billing, 'the evidence stores the billing check')
  assert.equal(billing.outcome, 'inconclusive')
  assert.equal(billing.reason, 'the audit was stopped before the billing check started')
  assert.deepEqual(billing.sessions, [])
  assert.equal(billing.judgement!.answeredCalls, 0)
  assert.equal(run.result.billing?.outcome, 'inconclusive')
  const reading = readingsOfEvidence(run.evidence, null).find((entry) => entry.check === 'billing')
  assert.equal(reading?.outcome, 'inconclusive')
  validateBilling(JSON.parse(JSON.stringify(billing)), { auditedPeerId: run.peerId, auditedService: run.evidence.target.service })
  validateCheckRecordsAgainstSummary(run.evidence, run.result)
})

test('a resumed audit asks a billing check its checkpoint stores as stopped before it started', async (t) => {
  // The first attempt runs out of its hour in the questions; its checkpoint stores the billing check as stopped.
  const first = await auditWithBilling(t, { auditMaxTimeoutMs: 60 * 60_000, questionMs: 4 * 21 * 60_000, gapMs: 11_500 })
  assert.equal(first.billingCalls, 0)
  const checkpoint = first.checkpoints[0]!.checkpoint
  assert.equal(checkpoint.records.billing?.reason, 'the audit was stopped before the billing check started')
  assert.deepEqual(checkpoint.records.billing?.sessions, [])
  // The resume has the whole hour and a fast seller: it asks the billing check rather than keep the stopped record.
  const resumed = await auditWithBilling(t, {
    auditMaxTimeoutMs: 60 * 60_000, questionMs: 60_000, gapMs: 11_500, auditId: `0x${'88'.repeat(32)}`,
    resume: {
      parentAuditId: first.result.auditId,
      reservationAuditId: checkpoint.reservationAuditId ?? first.result.auditId,
      parentEvidenceHash: first.result.evidenceHash,
      exchanges: checkpoint.exchanges,
      records: checkpoint.records,
    },
  })
  const billing = resumed.evidence.billing!
  assert.equal(resumed.billingCalls, 23, `billing calls ${resumed.billingCalls}, record ${billing.outcome}: ${billing.reason}`)
  assert.equal(billing.outcome, 'clean', billing.reason ?? '')
  assert.equal(billing.reason, null)
  assert.equal(billing.judgement!.answeredCalls, 23)
  validateBilling(JSON.parse(JSON.stringify(billing)), { auditedPeerId: resumed.peerId, auditedService: resumed.evidence.target.service })
})

test('one failed discovery strategy does not end the discovery', async () => {
  // One 502 from a seller that answers its first batch seconds later must not drop its discovery.
  let discoveryRequests = 0
  const flaky: FakeSeller = (body) => {
    if (isDiscovery(body) && (discoveryRequests += 1) <= 3) return new Response('bad gateway', { status: 502 })
    return { content: correctAnswers(body), reasoningTokens: 0 }
  }
  const run = await auditWithDiscovery(flaky)
  const discovery = run.evidence.sellerThinking!
  assert.equal(discovery.strategy, 'reasoning-effort-minimal')
  assert.deepEqual(discovery.attempts.map((attempt) => attempt.status), [502, null])
  assert.equal(run.result.status, 'SAME')
})

test('once the buyer keeps no receipts, an audit stops after its first request and is not the seller\'s failure', async () => {
  const reader = createResponseAuthReader({ getResponseAuth: () => null })
  let asked = 0
  const seller: FakeSeller = () => {
    asked += 1
    return Response.json({ error: { type: 'server_error', code: RECEIPT_STORE_FAILED, message: 'the buyer\'s receipt database (verification.db) does not work' } }, { status: 503, headers: { 'x-antseed-buyer-error': RECEIPT_STORE_FAILED } })
  }
  await assert.rejects(auditWithDiscovery(seller, { reader }), (error: Error) => failureBlame(null, error.message) === 'auditor')
  assert.equal(asked, 1)
  await assert.rejects(auditWithDiscovery(seller, { reader }), /receipt database/)
  assert.equal(asked, 1, 'the next audit asks nothing')
})

test('a request the buyer refuses for lack of free deposit ends its audit alone, as the auditor\'s own failure', async () => {
  const refusal = () => Response.json(
    { error: { type: 'api_error', code: 'antseed_buyer_fault', message: 'You are out of Antseed credits for this request.', param: 'insufficient_deposits' } },
    { status: 402, headers: { 'x-antseed-fault-attribution': 'buyer' } },
  )
  const isOwnFailure = (error: Error) => /deposit is free/.test(error.message) && failureBlame(null, error.message) === 'auditor'
  const reader = { ...createResponseAuthReader({ getResponseAuth: () => null }), ...verifiedReader() }
  const honest: FakeSeller = (body) => ({ content: correctAnswers(body), reasoningTokens: 0 })

  let batches = 0
  const questions: FakeSeller = (body) => (!isDiscovery(body) && (batches += 1) === 2 ? refusal() : honest(body))
  await assert.rejects(auditWithDiscovery(questions, { reader, batchConcurrency: 1 }), isOwnFailure)
  assert.equal(batches, 2, 'nothing more is asked')

  // A test after the questions, also when it asks another seller of the model.
  const checkpoints: unknown[] = []
  const outputCap: OutputCapScreen<KbfReferenceV1> = {
    ready: async () => ({}) as never,
    check: async () => {
      const asked = await askSellerSigned({
        proxyBaseUrl: 'http://127.0.0.1:8377', peerId: 'b'.repeat(40), service: 'GPT-5.6-SOL', responseAuthReader: reader,
        limiter: new ConcurrencyLimiter(1), fetchFn: async () => refusal(),
      }, {})
      assert.equal(asked.statusCode, 402)
      return { rule: 'output-cap-v1', outcome: 'inconclusive', reason: 'no reading', asks: [] } as unknown as OutputCapV1
    },
  }
  await assert.rejects(auditWithDiscovery(honest, { reader, outputCap, onCheckpoint: (value) => checkpoints.push(value) }), isOwnFailure)
  assert.ok(checkpoints.length > 0 && checkpoints.every((value) => Object.keys((value as { records: object }).records).length === 0), 'a retry asks the test again')

  assert.equal(reader.failed!.aborted, false)
  assert.equal((await auditWithDiscovery(honest, { reader })).result.status, 'SAME', 'the other audits go on')
  // A seller's own 402 is its answer.
  const refusing: FakeSeller = (body) => (isDiscovery(body) ? honest(body) : Response.json({ error: { code: 'antseed_buyer_fault' } }, { status: 402, headers: { 'x-antseed-fault-attribution': 'peer' } }))
  assert.equal((await auditWithDiscovery(refusing, { reader })).result.status, 'UNDETERMINED')
})

test('a failed discovery is not reused by the next audit of the seller', async () => {
  const cache: NonNullable<Parameters<typeof auditWithDiscovery>[1]>['cache'] = new Map()
  let down = true
  const seller: FakeSeller = (body) => isDiscovery(body) && down
    ? new Response('unavailable', { status: 503 })
    : { content: correctAnswers(body), reasoningTokens: 0 }
  const first = await auditWithDiscovery(seller, { cache })
  assert.equal(first.evidence.sellerThinking!.strategy, null)
  assert.equal(cache.size, 0)
  down = false
  const second = await auditWithDiscovery(seller, { cache })
  assert.equal(second.evidence.sellerThinking!.strategy, 'reasoning-effort-none')
  assert.equal(second.evidence.sellerThinking!.reused, undefined)
})

test('answers inside a <think> block are ignored, as the reference code strips them before parsing', async () => {
  const run = await auditWithDiscovery((body) => isDiscovery(body)
    ? { content: correctAnswers(body), reasoningTokens: 0 }
    : { content: `<think>${correctAnswers(body).replace(/\) \d+/g, ') 999')}</think>\n${correctAnswers(body)}`, reasoningTokens: 0 })
  assert.equal(run.result.status, 'SAME')
  assert.equal(run.result.parsedProbeCount, 40)
})

test('a version 1 checkpoint restarts its audit clean; a version 2 checkpoint carries its finished test records', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-checkpoint-version-'))
  try {
    await mkdir(join(directory, '.checkpoints'), { recursive: true })
    const base = {
      kind: 'antseed-verifier-audit-checkpoint', parentAuditId: null, runId: 'run-1', epoch: '7', model: 'model-a',
      targetPeerId: 'aa'.repeat(20), service: 'model-a', referenceId: 'sha256:a', queryProfileHash: '0x00', probeIds: ['p1'],
      exchanges: [], updatedAt: '2026-11-19T00:00:00.000Z',
    }
    // Written before every test ran in one audit: it holds no test records, so its audit is not resumed.
    await writeFile(join(directory, '.checkpoints', 'old.json'), JSON.stringify({ ...base, version: 1, auditId: 'old' }))
    const records = { outputCap: { rule: { id: 'output-cap-v1' }, outcome: 'pass', reason: 'within', asks: [] } }
    await writeFile(join(directory, '.checkpoints', 'new.json'), JSON.stringify({ ...base, version: 2, auditId: 'new', records }))
    const checkpoints = await readModelAuditCheckpoints(directory)
    assert.deepEqual(checkpoints.map((entry) => entry.checkpoint.auditId), ['new'])
    assert.deepEqual(checkpoints[0]!.checkpoint.records, records)
    // A version 2 checkpoint without its records is not one this CLI wrote.
    await writeFile(join(directory, '.checkpoints', 'bad.json'), JSON.stringify({ ...base, version: 2, auditId: 'bad' }))
    await assert.rejects(readModelAuditCheckpoints(directory), /invalid verifier audit checkpoint/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('sellerOfferTerms gives the billing check the APIs and the valid prices a seller announces for the service, and leaves out what it does not', () => {
  const announced = {
    ...pricedAt(2, 10, 0.2),
    providerServiceApiProtocols: { test: { services: { 'GPT-5.6-SOL': ['openai-responses', 'openai-chat-completions'] } } },
  } as PeerInfo
  assert.deepEqual(sellerOfferTerms(announced, 'gpt-5.6-sol'), {
    protocols: ['openai-chat-completions', 'openai-responses'],
    pricing: { inputUsdPerMillion: 2, outputUsdPerMillion: 10, cachedInputUsdPerMillion: 0.2 },
    provider: 'test',
  })
  // A name the seller lists differently cased is the same service.
  assert.deepEqual(sellerOfferTerms(announced, 'GPT-5.6-SOL'), sellerOfferTerms(announced, 'gpt-5.6-sol'))
  // Prices that are no valid offer are left out: each call is then priced at what its try was billed at.
  const invalid = { ...announced, providerPricing: { test: { defaults: { inputUsdPerMillion: -1, outputUsdPerMillion: 1 }, services: { 'GPT-5.6-SOL': { inputUsdPerMillion: -1, outputUsdPerMillion: 1 } } } } } as PeerInfo
  assert.equal(sellerOfferTerms(invalid, 'gpt-5.6-sol').pricing, undefined)
  assert.deepEqual(sellerOfferTerms(invalid, 'gpt-5.6-sol').protocols, ['openai-chat-completions', 'openai-responses'])
  // A service the seller does not list has no APIs or prices; its provider is only a guess from the APIs it speaks.
  assert.deepEqual(sellerOfferTerms(announced, 'another-model'), { provider: 'test' })
  // No provider speaks the API the probe is written in: a probe could only be translated, so there is none to name.
  const embeddings = { ...announced, providerServiceApiProtocols: { test: { services: { 'GPT-5.6-SOL': ['openai-images'] } } } } as PeerInfo
  assert.equal(sellerOfferTerms(embeddings, 'gpt-5.6-sol').provider, null)
})

test('the crowd carries the APIs each seller advertises for the service, so the billing check asks a backer in its own API', () => {
  const id = (byte: string) => byte.repeat(20) as PeerId
  const priced = { test: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { 'claude-test': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } } }
  const peers: PeerInfo[] = [
    peer({ peerId: id('c1'), providerPricing: priced, reputationScore: 90, providerServiceApiProtocols: { test: { services: { 'claude-test': ['anthropic-messages'] } } } } as Partial<PeerInfo>),
    peer({ peerId: id('c2'), providerPricing: priced, reputationScore: 90 }),
  ]
  assert.deepEqual(auditableSellers(peers, ['claude-test'], { ...targetPolicy, minReputation: 50 }), [
    { peerId: id('c1'), service: 'claude-test', protocols: ['anthropic-messages'] },
    { peerId: id('c2'), service: 'claude-test' },
  ])
})

test('sellerOfferTerms and auditableSellers prefer healthy native billing protocols and fall back to failing offers only when none is healthy', () => {
  const id = (byte: string) => byte.repeat(20) as PeerId
  const model = 'claude-sonnet-5'
  const priced = { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { [model]: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } }
  const policy = { ...targetPolicy, minReputation: 50 }
  // One peer, two providers of the model: its Messages offer fails its own health check, its Chat offer is healthy.
  const mixed = peer({
    peerId: id('e1'),
    providers: ['anthropic', 'openai-compat'],
    providerPricing: { anthropic: priced, 'openai-compat': priced },
    providerServiceApiProtocols: {
      anthropic: { services: { [model]: ['anthropic-messages'] } },
      'openai-compat': { services: { [model]: ['openai-chat-completions'] } },
    },
    providerServiceHealth: {
      anthropic: { services: { [model]: { status: 'failing', reason: 'timeout' } } },
      'openai-compat': { services: { [model]: { status: 'healthy' } } },
    },
    reputationScore: 90,
  } as Partial<PeerInfo>)
  // The billing check asks in the healthy API (chat+cc), never in the failing one (messages+cc).
  assert.deepEqual(sellerOfferTerms(mixed, model).protocols, ['openai-chat-completions'])
  assert.deepEqual(auditableSellers([mixed], [model], policy), [{ peerId: id('e1'), service: model, protocols: ['openai-chat-completions'] }])

  // A peer whose only billing protocol is failing still has it: a failing offer is better than none.
  const failing = peer({
    peerId: id('e2'),
    providers: ['anthropic'],
    providerPricing: { anthropic: priced },
    providerServiceApiProtocols: { anthropic: { services: { [model]: ['anthropic-messages'] } } },
    providerServiceHealth: { anthropic: { services: { [model]: { status: 'failing', reason: 'timeout' } } } },
    reputationScore: 90,
  } as Partial<PeerInfo>)
  assert.deepEqual(sellerOfferTerms(failing, model).protocols, ['anthropic-messages'])
  assert.deepEqual(auditableSellers([failing], [model], policy), [{ peerId: id('e2'), service: model, protocols: ['anthropic-messages'] }])
})

test('a slow input overhead reference after the tokenizer pre-check\'s requests leaves a fast seller its question batches', async (t) => {
  const baseNow = Date.parse('2026-12-01T00:00:00.000Z')
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: baseNow })
  t.mock.method(performance, 'now', () => Date.now() - baseNow)
  const directory = await mkdtemp(join(tmpdir(), 'antseed-verifier-overhead-clock-'))
  try {
    const auditMaxTimeoutMs = 10 * 60_000
    const service = 'GPT-5.6-SOL'
    const target = peer()
    const asked = { precheck: 0, overhead: 0, batches: 0 }
    // The seller answers the pre-check's requests at once; the first one starts the audit's total clock.
    const tokenizerPrecheck = {
      ready: async () => null,
      check: async (_seller: unknown, _bank: unknown, clock: SellerClock) => {
        for (let request = 0; request < 2; request += 1) {
          clock.start()
          clock.finish(true)
          asked.precheck += 1
        }
        return null
      },
    }
    // The input overhead check's reference answers after longer than the audit's whole time; the seller then at once.
    const inputOverhead = {
      ready: async () => {
        t.mock.timers.tick(auditMaxTimeoutMs + 60_000)
        return null
      },
      check: async (_seller: unknown, _bank: unknown, clock: SellerClock) => {
        clock.start()
        clock.finish(true)
        asked.overhead += 1
        return null
      },
    }
    const count = 40
    const fetchFn: typeof fetch = async (_url, init) => {
      asked.batches += 1
      const body = JSON.parse(new TextDecoder().decode(init!.body as Uint8Array)) as Record<string, unknown>
      const requestId = new Headers(init?.headers).get('x-antseed-request-id')!
      return Response.json({
        choices: [{ message: { content: correctAnswers(body) }, finish_reason: 'stop' }],
        usage: { completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 0 } },
      }, { headers: {
        'x-antseed-request-id': requestId,
        'x-antseed-input-tokens': '100', 'x-antseed-output-tokens': '20', 'x-antseed-total-tokens': '120',
        'x-antseed-input-usd-per-million': '1', 'x-antseed-output-usd-per-million': '2',
        'x-antseed-estimated-cost-usd': '0.00014', 'x-antseed-token-source': 'usage',
        'x-antseed-provider': 'test', 'x-antseed-service': service,
      } })
    }
    const result = await verifyModelTarget({
      context: {
        priceCap: undefined,
        proxy: { baseUrl: 'http://127.0.0.1:8377', statePath: join(directory, 'buyer.state.json'), pid: process.pid, peers: [target] },
        evidenceDir: directory,
        requestTimeoutMs: 2 * 60 * 60_000,
        // The audit's longest time is never below the idle limit.
        auditTimeoutMs: 5 * 60_000,
        auditMaxTimeoutMs,
        responseAuthReader: verifiedReader(),
        batchConcurrency: 1,
        batchConcurrencyPromotionLatencyMs: 30_000,
        batchLimiter: new ConcurrencyLimiter(1),
        fetchFn,
        sleepFn: async () => undefined,
        tokenizerPrecheck: tokenizerPrecheck as never,
        inputOverhead: inputOverhead as never,
      },
      target,
      service,
      reference: reference(count),
    })
    assert.deepEqual([asked.precheck, asked.overhead], [2, 1])
    if (result.status === 'SKIPPED') throw new Error(`unexpected skip: ${result.reason}`)
    const evidence = JSON.parse(await readFile(result.evidencePath, 'utf8')) as ProxyAuditEvidenceV1
    assert.equal(asked.batches, count / 10, `the seller was asked ${asked.batches} of ${count / 10} question batches`)
    assert.deepEqual(evidence.exchanges.map((exchange) => exchange.status), ['succeeded', 'succeeded', 'succeeded', 'succeeded'])
    assert.equal(result.parsedProbeCount, count)
  } finally {
    t.mock.timers.reset()
    await rm(directory, { recursive: true, force: true })
  }
})

test('classifyVerificationTarget, auditableSellers, and sellerOfferTerms enforce the audit price cap and terms on the dispatched native billing offer', () => {
  const id = (byte: string) => byte.repeat(20) as PeerId
  const model = 'claude-sonnet-5'
  const offer = (input: number, output: number) => ({
    defaults: { inputUsdPerMillion: input, outputUsdPerMillion: output },
    services: { [model]: { inputUsdPerMillion: input, outputUsdPerMillion: output } },
  })
  const policy = {
    minReputation: 50,
    priceCap: { ...targetPolicy.priceCap, model, reference: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 } },
  }
  const twoOffers = (peerId: PeerId, chat: ReturnType<typeof offer>, messages: ReturnType<typeof offer>) => peer({
    peerId,
    providers: ['openai-compat', 'anthropic'],
    providerPricing: { 'openai-compat': chat, anthropic: messages },
    providerServiceApiProtocols: {
      'openai-compat': { services: { [model]: ['openai-chat-completions'] } },
      anthropic: { services: { [model]: ['anthropic-messages'] } },
    },
    reputationScore: 90,
  } as Partial<PeerInfo>)
  // The billing check probes the Messages offer natively: its price, above the cap, is the one the audit pays.
  const mixed = twoOffers(id('f1'), offer(1, 2), offer(5, 20))
  const classified = classifyVerificationTarget(mixed, model, policy)
  assert.equal(classified.eligible, false, JSON.stringify(classified))
  assert.equal((classified as { code?: string }).code, 'price_above_reference')
  // Left out of the billing crowd, whose probes would pay that offer, and kept in the Chat crowd, asked within the cap.
  assert.deepEqual(auditableSellers([mixed], [model], policy, 'billing'), [])
  assert.deepEqual(auditableSellers([mixed], [model], policy).map((entry) => entry.peerId), [id('f1')])
  assert.deepEqual(sellerOfferTerms(mixed, model).pricing, { inputUsdPerMillion: 5, outputUsdPerMillion: 20 })

  // Both offers within the cap: audited, and the billing check reads the Messages offer's prices.
  const within = twoOffers(id('f2'), offer(1, 2), offer(1.5, 3))
  assert.equal(classifyVerificationTarget(within, model, policy).eligible, true)
  assert.deepEqual(sellerOfferTerms(within, model).pricing, { inputUsdPerMillion: 1.5, outputUsdPerMillion: 3 })
})

test('the native billing offer gates a seller only when the billing check is on', () => {
  const id = (byte: string) => byte.repeat(20) as PeerId
  const model = 'claude-sonnet-5'
  const offer = (input: number, output: number, cachedInput?: number) => ({
    defaults: { inputUsdPerMillion: input, outputUsdPerMillion: output, ...(cachedInput !== undefined ? { cachedInputUsdPerMillion: cachedInput } : {}) },
    services: { [model]: { inputUsdPerMillion: input, outputUsdPerMillion: output, ...(cachedInput !== undefined ? { cachedInputUsdPerMillion: cachedInput } : {}) } },
  })
  const capped = { ...targetPolicy.priceCap, model, reference: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 } }
  const twoOffers = (peerId: PeerId, messages: ReturnType<typeof offer>) => peer({
    peerId,
    providers: ['openai-compat', 'anthropic'],
    providerPricing: { 'openai-compat': offer(1, 2), anthropic: messages },
    providerServiceApiProtocols: {
      'openai-compat': { services: { [model]: ['openai-chat-completions'] } },
      anthropic: { services: { [model]: ['anthropic-messages'] } },
    },
    reputationScore: 90,
  } as Partial<PeerInfo>)
  // Both sellers' Chat offers ($1/$2, combined $3) win Chat dispatch and are within the cap;
  // one's native Messages offer is dearer ($5/$20), the other's is invalid ($5/$20 with cached $10 > input $5).
  const sellers = [
    { seller: twoOffers(id('f3'), offer(5, 20)), code: 'price_above_reference' },
    { seller: twoOffers(id('f4'), offer(5, 20, 10)), code: 'policy_rejected' },
  ]
  // By contrast, a negative-priced Messages offer (-$1/$2, combined $1 < $3) wins Chat dispatch via route planning,
  // so it is refused even when billing is off.
  assert.equal(classifyVerificationTarget(twoOffers(id('f7'), offer(-1, 2)), model, { minReputation: 50, priceCap: capped, billingEnabled: false }).eligible, false)

  // With the billing check off no native probe is sent, so the native offer blocks none of the other checks.
  const off = { minReputation: 50, priceCap: capped, billingEnabled: false }
  for (const { seller } of sellers) {
    assert.deepEqual(classifyVerificationTarget(seller, model, off), { eligible: true, service: model })
    assert.deepEqual(classifyVerificationTargetServices(seller, [model], off), { eligible: true, service: model })
  }
  assert.deepEqual(auditableSellers(sellers.map(({ seller }) => seller), [model], off).map((entry) => entry.peerId), [id('f3'), id('f4')])

  // With it on, or left unset, the audit would pay the native offer, so both sellers are refused.
  for (const on of [
    { minReputation: 50, priceCap: capped, billingEnabled: true },
    { minReputation: 50, priceCap: capped },
  ]) {
    for (const { seller, code } of sellers) {
      const classified = classifyVerificationTarget(seller, model, on)
      assert.equal(classified.eligible, false, JSON.stringify(classified))
      assert.equal((classified as { code?: string }).code, code)
      const byServices = classifyVerificationTargetServices(seller, [model], on)
      assert.equal((byServices as { code?: string }).code, code)
    }
    assert.deepEqual(auditableSellers(sellers.map(({ seller }) => seller), [model], on, 'billing'), [])
    // The Chat crowd is asked on the Chat offers alone, within the cap: both sellers stay in it.
    assert.deepEqual(auditableSellers(sellers.map(({ seller }) => seller), [model], on).map((entry) => entry.peerId), [id('f3'), id('f4')])
  }
})

test('a question-only extension is not held to the native billing cap, while the offer its questions are asked on still is', () => {
  const id = (byte: string) => byte.repeat(20) as PeerId
  const model = 'claude-sonnet-5'
  const offer = (input: number, output: number, cachedInput?: number) => ({
    defaults: { inputUsdPerMillion: input, outputUsdPerMillion: output, ...(cachedInput !== undefined ? { cachedInputUsdPerMillion: cachedInput } : {}) },
    services: { [model]: { inputUsdPerMillion: input, outputUsdPerMillion: output, ...(cachedInput !== undefined ? { cachedInputUsdPerMillion: cachedInput } : {}) } },
  })
  const priceCap = { ...targetPolicy.priceCap, model, reference: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 } }
  const twoOffers = (peerId: PeerId, chat: ReturnType<typeof offer>, messages: ReturnType<typeof offer>) => peer({
    peerId,
    providers: ['openai-compat', 'anthropic'],
    providerPricing: { 'openai-compat': chat, anthropic: messages },
    providerServiceApiProtocols: {
      'openai-compat': { services: { [model]: ['openai-chat-completions'] } },
      anthropic: { services: { [model]: ['anthropic-messages'] } },
    },
    reputationScore: 90,
  } as Partial<PeerInfo>)
  const policy = { minReputation: 50, priceCap }
  // Only the native Messages offer is above the cap ($5/$20), or invalid ($5/$20 with cached $10 > input $5);
  // Chat ($1/$2, combined $3) wins Chat dispatch.
  for (const messages of [offer(5, 20), offer(5, 20, 10)]) {
    const seller = twoOffers(id('f5'), offer(1, 2), messages)
    assert.deepEqual(classifyVerificationTarget(seller, model, { ...policy, work: 'extension' }), { eligible: true, service: model })
    assert.deepEqual(classifyVerificationTargetServices(seller, [model], { ...policy, work: 'extension' }), { eligible: true, service: model })
    for (const full of [{ ...policy, work: 'full' as const }, policy]) assert.equal(classifyVerificationTarget(seller, model, full).eligible, false)
  }
  // The offer the questions are dispatched to ($3/$1, combined $4 < $5) exceeds the $2 input cap: refused for an extension too.
  const dear = twoOffers(id('f6'), offer(3, 1), offer(2, 3))
  const extension = classifyVerificationTarget(dear, model, { ...policy, work: 'extension' })
  assert.equal(extension.eligible, false, JSON.stringify(extension))
  assert.equal((extension as { code?: string }).code, 'price_above_reference')
})

test('a billing check stopped when the first question batch hits the audit deadline is recorded as stopped without sending any billing call', async (t) => {
  // The first question batch alone takes 61 minutes of the audit's hour, and the seller's answer is cut off with it.
  const run = await auditWithBilling(t, { auditMaxTimeoutMs: 60 * 60_000, questionMs: 4 * 61 * 60_000, gapMs: 11_500, dropWhenStopped: true })
  assert.equal(run.evidence.exchanges[0]!.status, 'failed')
  assert.equal(run.evidence.exchanges[0]!.outcomeReason?.code, 'deadline_exceeded')
  assert.equal(run.billingCalls, 0)
  const billing = run.evidence.billing
  assert.ok(billing, 'the evidence stores the billing check')
  assert.equal(billing.outcome, 'inconclusive')
  assert.equal(billing.reason, 'the audit was stopped before the billing check started')
  assert.deepEqual(billing.sessions, [])
  assert.equal(billing.judgement!.answeredCalls, 0)
  assert.equal(run.result.billing?.outcome, 'inconclusive')
  validateBilling(JSON.parse(JSON.stringify(billing)), { auditedPeerId: run.peerId, auditedService: run.evidence.target.service })
  validateCheckRecordsAgainstSummary(run.evidence, run.result)
})

test('a long input-overhead probe exceeding a short seller idle timeout ends inconclusive without preventing the audit questions from running', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-verifier-overhead-idle-'))
  try {
    const service = 'GPT-5.6-SOL'
    const target = peer()
    const count = 40
    const reader = verifiedReader()
    let longAsks = 0
    const fetchFn: typeof fetch = async (_url, init) => {
      const body = JSON.parse(new TextDecoder().decode(init!.body as Uint8Array)) as Record<string, unknown>
      const content = (body.messages as Array<{ content: string }>).at(-1)!.content
      const requestId = new Headers(init?.headers).get('x-antseed-request-id')!
      if (content.length >= INPUT_OVERHEAD_RULE.textChars) {
        // The long text takes longer than the seller's idle limit, far less than the request's own time limit.
        longAsks += 1
        await waitUnlessStopped(350, init?.signal ?? undefined)
        if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError')
        return new Response('unavailable', { status: 503 })
      }
      return Response.json({
        choices: [{ message: { content: correctAnswers(body) }, finish_reason: 'stop' }],
        usage: { completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 0 } },
      }, { headers: {
        'x-antseed-request-id': requestId,
        'x-antseed-input-tokens': '100', 'x-antseed-output-tokens': '20', 'x-antseed-total-tokens': '120',
        'x-antseed-input-usd-per-million': '1', 'x-antseed-output-usd-per-million': '2',
        'x-antseed-estimated-cost-usd': '0.00014', 'x-antseed-token-source': 'usage',
        'x-antseed-provider': 'test', 'x-antseed-service': service,
      } })
    }
    const measured = await measureInputOverheadReference({ ask: referenceAsk() })
    const inputOverhead = createInputOverheadScreen({
      sellers: [{ peerId: target.peerId, service }],
      reference: async () => measured,
      proxyBaseUrl: 'http://127.0.0.1:8377',
      responseAuthReader: reader,
      limiter: new ConcurrencyLimiter(2),
      requestTimeoutMs: 5_000,
      fetchFn,
    })
    const result = await verifyModelTarget({
      context: {
        priceCap: undefined,
        proxy: { baseUrl: 'http://127.0.0.1:8377', statePath: join(directory, 'buyer.state.json'), pid: process.pid, peers: [target] },
        evidenceDir: directory,
        requestTimeoutMs: 5_000,
        auditTimeoutMs: 150,
        auditMaxTimeoutMs: 10_000,
        responseAuthReader: reader,
        batchConcurrency: 1,
        batchConcurrencyPromotionLatencyMs: 30_000,
        batchLimiter: new ConcurrencyLimiter(1),
        fetchFn,
        sleepFn: async () => undefined,
        inputOverhead,
      },
      target,
      service,
      reference: reference(count),
    })
    assert.ok(longAsks > 0, 'the seller was asked the long text')
    if (result.status === 'SKIPPED') throw new Error(`unexpected skip: ${result.reason}`)
    const evidence = JSON.parse(await readFile(result.evidencePath, 'utf8')) as ProxyAuditEvidenceV1
    assert.equal(evidence.inputOverhead?.outcome, 'inconclusive')
    assert.deepEqual(evidence.exchanges.map((exchange) => exchange.status), ['succeeded', 'succeeded', 'succeeded', 'succeeded'])
    assert.equal(result.parsedProbeCount, count)
    assert.equal(result.questionsStatus, 'SAME')
    assert.equal(result.status, 'SAME')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('the long input-overhead probe still ends at once when the audit itself is stopped while it is out, and its own time limit never stops the audit', async () => {
  // A parent clock as the audit keeps it, with a long idle limit: only the audit's own stop can end the probe here.
  const audit = new AbortController()
  const parent: SellerClock = { signal: audit.signal, start: () => audit.signal, finish: () => {}, idleMs: 60_000 }
  const service = 'GPT-5.6-SOL'
  const target = peer()
  let longSignal: AbortSignal | null = null
  let abortedAfterMs: number | null = null
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(new TextDecoder().decode(init!.body as Uint8Array)) as Record<string, unknown>
    const content = (body.messages as Array<{ content: string }>).at(-1)!.content
    assert.ok(content.length >= INPUT_OVERHEAD_RULE.textChars, 'only the long text is asked')
    const signal = init!.signal!
    longSignal = signal
    const sent = Date.now()
    // The seller never answers: the request ends only when its signal fires.
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
    abortedAfterMs = Date.now() - sent
    throw new DOMException('aborted', 'AbortError')
  }
  const measured = await measureInputOverheadReference({ ask: referenceAsk() })
  const own = createInputOverheadScreen({
    sellers: [{ peerId: target.peerId, service }],
    reference: async () => measured,
    proxyBaseUrl: 'http://127.0.0.1:8377',
    responseAuthReader: verifiedReader(),
    limiter: new ConcurrencyLimiter(2),
    requestTimeoutMs: 60_000,
    fetchFn,
  })
  const screen = INPUT_OVERHEAD_CHECK.screen(own as never)
  const checked = screen.check({ seller: { peerId: target.peerId, service }, bank: reference(40), clock: parent } as unknown as SellerAudit)
  while (longSignal === null) await waitUnlessStopped(5, undefined)
  assert.equal((longSignal as AbortSignal).aborted, false)
  audit.abort()
  const record = await checked as { outcome?: string } | null
  assert.equal((longSignal as AbortSignal).aborted, true, 'the audit\'s stop reaches the probe')
  assert.ok(abortedAfterMs !== null && abortedAfterMs < 1_000, `the probe ended ${abortedAfterMs}ms after the audit stopped`)
  assert.notEqual(record?.outcome, 'clean')
  assert.notEqual(record?.outcome, 'inflated')

  // The probe's own limit ends only the probe: the audit's clock runs on, and closing it leaves no timer behind.
  const quiet = new AbortController()
  const bounded = boundedProbeClock({ signal: quiet.signal, start: () => quiet.signal, finish: () => {}, idleMs: 30 })
  const out = bounded.start()
  await waitUnlessStopped(200, out)
  assert.equal(out.aborted, true, 'the probe stops after its idle limit')
  assert.equal(quiet.signal.aborted, false, 'the audit is not stopped by the probe\'s limit')
  bounded.finish(false)
  bounded.close()
})

test('native billing preflight checks the exact case-distinct listing a probe naming its provider is dispatched to', () => {
  const id = (byte: string) => byte.repeat(20) as PeerId
  const model = 'claude-sonnet-5'
  const cased = 'Claude-Sonnet-5'
  const policy = {
    minReputation: 50,
    priceCap: { ...targetPolicy.priceCap, model, reference: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 } },
  }
  const protocols = { gateway: { services: { [model]: ['openai-chat-completions'], [cased]: ['anthropic-messages'] } } }
  // One provider lists the model twice, spelled apart: the Chat listing within the cap, the Messages listing above it.
  // A request naming the provider goes to the cheaper Chat listing, so Messages cannot be reached untranslated and the
  // check probes Chat, at the Chat listing's price.
  const mixedCase = peer({
    peerId: id('d1'),
    providers: ['gateway'],
    providerPricing: { gateway: {
      defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
      services: {
        [model]: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
        [cased]: { inputUsdPerMillion: 5, outputUsdPerMillion: 20 },
      },
    } },
    providerServiceApiProtocols: protocols,
    reputationScore: 90,
  } as Partial<PeerInfo>)
  assert.deepEqual(classifyVerificationTarget(mixedCase, model, policy), { eligible: true, service: model })
  assert.deepEqual(sellerOfferTerms(mixedCase, model), {
    protocols: ['openai-chat-completions'], pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, provider: 'gateway',
  })

  // The Messages listing has no price of its own: the buyer prices it at its provider's defaults, above the cap.
  const defaulted = peer({
    peerId: id('d2'),
    providers: ['chat', 'gateway'],
    providerPricing: {
      chat: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { [model]: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } },
      gateway: { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 20 } },
    },
    providerServiceApiProtocols: {
      chat: { services: { [model]: ['openai-chat-completions'] } },
      gateway: { services: { [cased]: ['anthropic-messages'] } },
    },
    metadata: { providers: [{ provider: 'chat', services: [model] }, { provider: 'gateway', services: [cased] }] } as unknown as PeerInfo['metadata'],
    reputationScore: 90,
  } as Partial<PeerInfo>)
  const fallback = classifyVerificationTarget(defaulted, model, policy)
  assert.equal(fallback.eligible, false, JSON.stringify(fallback))
  assert.equal((fallback as { code?: string }).code, 'price_above_reference')
  const terms = sellerOfferTerms(defaulted, model)
  assert.deepEqual(terms.pricing, { inputUsdPerMillion: 5, outputUsdPerMillion: 20 })
  assert.equal(terms.provider, 'gateway')
})

test('native billing preflight prices the provider the buyer dispatches to when two provider names differ only in case', () => {
  const id = (byte: string) => byte.repeat(20) as PeerId
  const model = 'claude-sonnet-5'
  const policy = {
    minReputation: 50,
    priceCap: { ...targetPolicy.priceCap, model, reference: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 } },
  }
  const offer = (input: number, output: number) => ({
    defaults: { inputUsdPerMillion: input, outputUsdPerMillion: output },
    services: { [model]: { inputUsdPerMillion: input, outputUsdPerMillion: output } },
  })
  // The buyer dispatches a Messages request to the first provider whose name matches in any case: the dearer one,
  // listed before its lowercase twin within the cap. Chat ($0.5/$1) beats both on combined price so Chat stays in cap.
  const twins = peer({
    peerId: id('d3'),
    providers: ['openai-compat', 'Anthropic', 'anthropic'],
    providerPricing: { 'openai-compat': offer(0.5, 1), Anthropic: offer(5, 20), anthropic: offer(1, 2) },
    providerServiceApiProtocols: {
      'openai-compat': { services: { [model]: ['openai-chat-completions'] } },
      Anthropic: { services: { [model]: ['anthropic-messages'] } },
      anthropic: { services: { [model]: ['anthropic-messages'] } },
    },
    reputationScore: 90,
  } as Partial<PeerInfo>)
  const classified = classifyVerificationTarget(twins, model, policy)
  assert.equal(classified.eligible, false, JSON.stringify(classified))
  assert.equal((classified as { code?: string }).code, 'price_above_reference')
  assert.deepEqual(auditableSellers([twins], [model], policy, 'billing'), [])
  assert.deepEqual(auditableSellers([twins], [model], policy).map((entry) => entry.peerId), [id('d3')])
  assert.deepEqual(sellerOfferTerms(twins, model).pricing, { inputUsdPerMillion: 5, outputUsdPerMillion: 20 })
  // When Chat ties with the lowercase twin ($1/$2), route planning breaks the tie alphabetically to `anthropic`,
  // which buyer-core prices at `Anthropic` ($5/$20, above cap), so the Chat crowd excludes it too.
  const tiedTwins = { ...twins, providerPricing: { ...twins.providerPricing, 'openai-compat': offer(1, 2) } } as PeerInfo
  assert.deepEqual(auditableSellers([tiedTwins], [model], policy), [])

  // A single provider listed in mixed case is still priced at its own offer.
  const single = peer({
    peerId: id('d4'),
    providers: ['openai-compat', 'Anthropic'],
    providerPricing: { 'openai-compat': offer(1, 2), Anthropic: offer(5, 20) },
    providerServiceApiProtocols: {
      'openai-compat': { services: { [model]: ['openai-chat-completions'] } },
      Anthropic: { services: { [model]: ['anthropic-messages'] } },
    },
    reputationScore: 90,
  } as Partial<PeerInfo>)
  const singleClassified = classifyVerificationTarget(single, model, policy)
  assert.equal(singleClassified.eligible, false, JSON.stringify(singleClassified))
  assert.equal((singleClassified as { code?: string }).code, 'price_above_reference')
  assert.deepEqual(sellerOfferTerms(single, model).pricing, { inputUsdPerMillion: 5, outputUsdPerMillion: 20 })
})

test('native billing preflight holds the buyer-billed price to the cap when the first provider twin omits the model or the model is described only in the API map', () => {
  const id = (byte: string) => byte.repeat(20) as PeerId
  const model = 'claude-sonnet-5'
  const policy = {
    minReputation: 50,
    priceCap: { ...targetPolicy.priceCap, model, reference: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 } },
  }
  const offer = (input: number, output: number, serviceName = model) => ({
    defaults: { inputUsdPerMillion: input, outputUsdPerMillion: output },
    services: { [serviceName]: { inputUsdPerMillion: input, outputUsdPerMillion: output } },
  })
  // Layout 1: two case-variant providers where the first lists only another model and the second lists the audited model
  // on Messages above the cap. Buyer-core has no route price and falls back to its session map ($5/$20 from the last
  // provider listing the model), so preflight must reject it and leave it out of the billing crowd while keeping Chat.
  const omittedFirstTwin = peer({
    peerId: id('d5'),
    providers: ['openai-compat', 'Anthropic', 'anthropic'],
    providerPricing: {
      'openai-compat': offer(1, 2),
      Anthropic: offer(1, 2, 'other-model'),
      anthropic: offer(5, 20),
    },
    providerServiceApiProtocols: {
      'openai-compat': { services: { [model]: ['openai-chat-completions'] } },
      Anthropic: { services: { 'other-model': ['anthropic-messages'] } },
      anthropic: { services: { [model]: ['anthropic-messages'] } },
    },
    reputationScore: 90,
  } as Partial<PeerInfo>)
  const twinClassified = classifyVerificationTarget(omittedFirstTwin, model, policy)
  assert.equal(twinClassified.eligible, false, JSON.stringify(twinClassified))
  assert.equal((twinClassified as { code?: string }).code, 'price_above_reference')
  assert.deepEqual(auditableSellers([omittedFirstTwin], [model], policy, 'billing'), [])
  assert.deepEqual(auditableSellers([omittedFirstTwin], [model], policy).map((entry) => entry.peerId), [id('d5')])
  assert.deepEqual(sellerOfferTerms(omittedFirstTwin, model).pricing, { inputUsdPerMillion: 5, outputUsdPerMillion: 20 })

  // Layout 2: the Messages provider describes the model only in its API map (no per-service price entry), so buyer-core
  // prices the route at the provider's defaults ($5/$20).
  const apiMapOnly = peer({
    peerId: id('d6'),
    providers: ['openai-compat', 'anthropic'],
    providerPricing: {
      'openai-compat': offer(1, 2),
      anthropic: { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 20 }, services: {} },
    },
    providerServiceApiProtocols: {
      'openai-compat': { services: { [model]: ['openai-chat-completions'] } },
      anthropic: { services: { [model]: ['anthropic-messages'] } },
    },
    reputationScore: 90,
  } as Partial<PeerInfo>)
  const apiClassified = classifyVerificationTarget(apiMapOnly, model, policy)
  assert.equal(apiClassified.eligible, false, JSON.stringify(apiClassified))
  assert.equal((apiClassified as { code?: string }).code, 'price_above_reference')
  assert.deepEqual(auditableSellers([apiMapOnly], [model], policy, 'billing'), [])
  assert.deepEqual(auditableSellers([apiMapOnly], [model], policy).map((entry) => entry.peerId), [id('d6')])
  assert.deepEqual(sellerOfferTerms(apiMapOnly, model).pricing, { inputUsdPerMillion: 5, outputUsdPerMillion: 20 })
})

test('a slow long input-overhead probe stays off the parent audit total clock so the first question batch still has its time', async (t) => {
  const baseNow = Date.parse('2026-12-01T00:00:00.000Z')
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: baseNow })
  t.mock.method(performance, 'now', () => Date.now() - baseNow)
  const directory = await mkdtemp(join(tmpdir(), 'antseed-verifier-overhead-total-'))
  try {
    const auditTimeoutMs = 5 * 60_000
    const auditMaxTimeoutMs = 6 * 60_000
    const service = 'GPT-5.6-SOL'
    const target = peer()
    const count = 40
    const base = verifiedReader()
    // The long-text asks' signed usage and bytes, by request ID; every other request is read as the plain reader reads it.
    const signedLong = new Map<string, { tokens: number; body: Uint8Array }>()
    const reader: ResponseAuthReader = {
      async waitForVerified(input) {
        const answer = await base.waitForVerified(input)
        const long = signedLong.get(input.requestId)
        if (!long || !answer.signedPreimages) return answer
        return {
          ...answer,
          responseAuth: signedRecord(input),
          signedPreimages: {
            ...answer.signedPreimages,
            requestBase64: signedRequestBase64(input.requestId, long.body),
            responseBase64: Buffer.from(encodeHttpResponse({
              requestId: input.requestId, statusCode: 200, headers: {},
              body: new TextEncoder().encode(JSON.stringify({ usage: { prompt_tokens: long.tokens } })),
            })).toString('base64'),
          },
        }
      },
      close() {},
    }
    const costHeaders = {
      'x-antseed-input-tokens': '100', 'x-antseed-output-tokens': '20', 'x-antseed-total-tokens': '120',
      'x-antseed-input-usd-per-million': '1', 'x-antseed-output-usd-per-million': '2',
      'x-antseed-estimated-cost-usd': '0.00014', 'x-antseed-token-source': 'usage',
      'x-antseed-provider': 'test', 'x-antseed-service': service,
    }
    let longAsks = 0
    const fetchFn: typeof fetch = async (_url, init) => {
      const raw = init!.body as Uint8Array
      const body = JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown>
      const content = (body.messages as Array<{ content: string }>).at(-1)!.content
      const requestId = new Headers(init?.headers).get('x-antseed-request-id')!
      if (content.length >= INPUT_OVERHEAD_RULE.textChars) {
        // Each ask takes 4 minutes, within the probe's 5-minute idle limit; the two together (8m) outlast the 6m audit total clock.
        longAsks += 1
        const ask = longAsks
        t.mock.timers.tick(4 * 60_000)
        if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError')
        // The first ask is over the line, so the seller is asked again; the second is within it.
        signedLong.set(requestId, { tokens: 7 + MODEL_TOKENIZER(content) + (ask === 1 ? 500 : 0), body: raw })
        return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }, { headers: { 'x-antseed-request-id': requestId, ...costHeaders } })
      }
      return Response.json({
        choices: [{ message: { content: correctAnswers(body) }, finish_reason: 'stop' }],
        usage: { completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 0 } },
      }, { headers: { 'x-antseed-request-id': requestId, ...costHeaders } })
    }
    // The pre-check runs first on the audit's clock: its first request starts the audit's total clock.
    const tokenizerPrecheck = {
      ready: async () => null,
      check: async (_seller: unknown, _bank: unknown, clock: SellerClock) => {
        clock.start()
        clock.finish(true)
        return null
      },
    }
    const measured = await measureInputOverheadReference({ ask: referenceAsk() })
    const inputOverhead = createInputOverheadScreen({
      sellers: [{ peerId: target.peerId, service }],
      reference: async () => measured,
      proxyBaseUrl: 'http://127.0.0.1:8377',
      responseAuthReader: reader,
      limiter: new ConcurrencyLimiter(2),
      requestTimeoutMs: 10 * 60_000,
      fetchFn,
    })
    const result = await verifyModelTarget({
      context: {
        priceCap: undefined,
        proxy: { baseUrl: 'http://127.0.0.1:8377', statePath: join(directory, 'buyer.state.json'), pid: process.pid, peers: [target] },
        evidenceDir: directory,
        requestTimeoutMs: 10 * 60_000,
        auditTimeoutMs,
        auditMaxTimeoutMs,
        responseAuthReader: reader,
        batchConcurrency: 1,
        batchConcurrencyPromotionLatencyMs: 30_000,
        batchLimiter: new ConcurrencyLimiter(1),
        fetchFn,
        sleepFn: async () => undefined,
        tokenizerPrecheck: tokenizerPrecheck as never,
        inputOverhead,
      },
      target,
      service,
      reference: reference(count),
    })
    assert.equal(longAsks, 2, 'the seller was asked the long text twice')
    if (result.status === 'SKIPPED') throw new Error(`unexpected skip: ${result.reason}`)
    const evidence = JSON.parse(await readFile(result.evidencePath, 'utf8')) as ProxyAuditEvidenceV1
    assert.equal(evidence.inputOverhead?.outcome, 'clean', JSON.stringify(evidence.inputOverhead?.reason ?? null))
    assert.equal(evidence.exchanges.length, 4)
    assert.deepEqual(evidence.exchanges.map((exchange) => exchange.status), ['succeeded', 'succeeded', 'succeeded', 'succeeded'])
    assert.equal(result.parsedProbeCount, count)
    assert.equal(result.questionsStatus, 'SAME')
    assert.equal(result.status, 'SAME')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('tokenizer crowd keeps a peer with an in-cap Chat offer and an above-cap native Messages offer so a mismatch is corroborated', async () => {
  const id = (byte: string) => byte.repeat(20) as PeerId
  const model = 'claude-sonnet-5'
  const offer = (input: number, output: number) => ({
    defaults: { inputUsdPerMillion: input, outputUsdPerMillion: output },
    services: { [model]: { inputUsdPerMillion: input, outputUsdPerMillion: output } },
  })
  const policy = {
    minReputation: 50,
    priceCap: { ...targetPolicy.priceCap, model, reference: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 } },
  }
  const twoOffers = (peerId: PeerId, chat: ReturnType<typeof offer>, messages: ReturnType<typeof offer>) => peer({
    peerId,
    providers: ['openai-compat', 'anthropic'],
    providerPricing: { 'openai-compat': chat, anthropic: messages },
    providerServiceApiProtocols: {
      'openai-compat': { services: { [model]: ['openai-chat-completions'] } },
      anthropic: { services: { [model]: ['anthropic-messages'] } },
    },
    reputationScore: 90,
  } as Partial<PeerInfo>)
  const audited = twoOffers(id('e5'), offer(1, 2), offer(1.5, 3))
  // The backer's Chat offer, where the pre-check asks it, is within the cap; only its native Messages offer is above it.
  const backer = twoOffers(id('e6'), offer(1, 2), offer(5, 20))
  const crowdSellers = auditableSellers([audited, backer], [model], policy)
  assert.ok(crowdSellers.map((entry) => entry.peerId).includes(backer.peerId), JSON.stringify(crowdSellers))

  // The audited seller counts with another tokenizer; the backer counts as the reference does.
  const counts = new Map<string, (content: string) => number>([[audited.peerId, OTHER_TOKENIZER], [backer.peerId, MODEL_TOKENIZER]])
  const signed = new Map<string, number>()
  const bodies = new Map<string, Uint8Array>()
  const fetchFn: typeof fetch = async (_url, init) => {
    const headers = new Headers(init?.headers)
    const requestId = headers.get('x-antseed-request-id')!
    const raw = init!.body as Uint8Array
    bodies.set(requestId, raw)
    const content = (JSON.parse(new TextDecoder().decode(raw)) as { messages: Array<{ content: string }> }).messages[0]!.content
    signed.set(requestId, counts.get(headers.get('x-antseed-pin-peer')!)!(content))
    return Response.json({}, {
      headers: {
        'x-antseed-request-id': requestId,
        'x-antseed-input-tokens': '100', 'x-antseed-output-tokens': '10', 'x-antseed-total-tokens': '110',
        'x-antseed-input-usd-per-million': '1', 'x-antseed-output-usd-per-million': '2', 'x-antseed-estimated-cost-usd': '0.00012',
      },
    })
  }
  const responseAuthReader: ResponseAuthReader = {
    async waitForVerified(input) {
      return {
        requestId: input.requestId,
        status: 'verified',
        responseAuth: signedRecord(input),
        signedPreimages: {
          encoding: 'antseed-http-codec-v1',
          signatureEncoding: 'antseed-response-auth-signing-v1',
          requestBase64: signedRequestBase64(input.requestId, bodies.get(input.requestId)),
          responseBase64: Buffer.from(encodeHttpResponse({
            requestId: input.requestId, statusCode: 200, headers: {},
            body: new TextEncoder().encode(JSON.stringify({ usage: { prompt_tokens: signed.get(input.requestId) } })),
          })).toString('base64'),
          responseAuthSigningBase64: 'AA==',
          requestHash: `0x${'44'.repeat(32)}`,
          responseHash: `0x${'55'.repeat(32)}`,
        },
        failureReason: null,
      }
    },
    close() {},
  }
  const screen = createTokenizerPrecheckScreen<null>({
    sellers: crowdSellers,
    reference: async () => measuredReference(),
    proxyBaseUrl: 'http://127.0.0.1:8390',
    responseAuthReader,
    limiter: new ConcurrencyLimiter(4),
    fetchFn,
  })
  const record = await screen.check({ peerId: audited.peerId, service: model }, null)
  assert.equal(record.outcome, 'mismatch', record.reason ?? '')
  assert.equal(record.crowd?.corroborated, true)
  assert.equal(record.crowd?.backers.some((entry) => entry.peerId === backer.peerId), true)
})

test('audit preflight applies the price cap to the Chat offer the proxy actually dispatches', () => {
  const id = (byte: string) => byte.repeat(20) as PeerId
  const model = 'claude-sonnet-5'
  const policy = {
    minReputation: 50,
    priceCap: { ...targetPolicy.priceCap, model, reference: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 } },
  }
  // Offer 1 ($1/$4, combined $5) is within the $2/$4 cap; Offer 2 ($3/$1, combined $4) has the lower combined price
  // so the buyer proxy dispatches Offer 2 for Chat, which exceeds the $2 input cap.
  const cheaperCombinedOverInputCap = peer({
    peerId: id('f1'),
    providers: ['chat-first', 'chat-dispatched', 'messages-in-cap'],
    providerPricing: {
      'chat-first': { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 4 }, services: { [model]: { inputUsdPerMillion: 1, outputUsdPerMillion: 4 } } },
      'chat-dispatched': { defaults: { inputUsdPerMillion: 3, outputUsdPerMillion: 1 }, services: { [model]: { inputUsdPerMillion: 3, outputUsdPerMillion: 1 } } },
      'messages-in-cap': { defaults: { inputUsdPerMillion: 2, outputUsdPerMillion: 3 }, services: { [model]: { inputUsdPerMillion: 2, outputUsdPerMillion: 3 } } },
    },
    providerServiceApiProtocols: {
      'chat-first': { services: { [model]: ['openai-chat-completions'] } },
      'chat-dispatched': { services: { [model]: ['openai-chat-completions'] } },
      'messages-in-cap': { services: { [model]: ['anthropic-messages'] } },
    },
    reputationScore: 90,
  } as Partial<PeerInfo>)

  // Rejected by full target audit (even though native Messages is in cap and the first Chat offer is in cap),
  // rejected when billing is disabled, and excluded from the Chat crowd.
  const verdict = classifyVerificationTarget(cheaperCombinedOverInputCap, model, policy)
  assert.equal(verdict.eligible, false, JSON.stringify(verdict))
  assert.equal(verdict.code, 'price_above_reference')
  const chatOnlyVerdict = classifyVerificationTarget(cheaperCombinedOverInputCap, model, { ...policy, billingEnabled: false })
  assert.equal(chatOnlyVerdict.eligible, false, JSON.stringify(chatOnlyVerdict))
  assert.equal(chatOnlyVerdict.code, 'price_above_reference')
  assert.deepEqual(auditableSellers([cheaperCombinedOverInputCap], [model], policy), [])
})

test('billing witness selection gates only on the planned native route price, ignoring an unrelated above-cap Chat offer', () => {
  const id = (byte: string) => byte.repeat(20) as PeerId
  const model = 'claude-sonnet-5'
  const policy = {
    minReputation: 50,
    priceCap: { ...targetPolicy.priceCap, model, reference: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 } },
  }
  // Chat offer ($3/$1, combined $4) wins Chat dispatch and exceeds the $2 input cap;
  // native Messages offer ($2/$3, combined $5) is within the $2/$4 cap.
  const aboveCapChatInCapMessages = peer({
    peerId: id('f2'),
    providers: ['openai-compat', 'anthropic'],
    providerPricing: {
      'openai-compat': { defaults: { inputUsdPerMillion: 3, outputUsdPerMillion: 1 }, services: { [model]: { inputUsdPerMillion: 3, outputUsdPerMillion: 1 } } },
      anthropic: { defaults: { inputUsdPerMillion: 2, outputUsdPerMillion: 3 }, services: { [model]: { inputUsdPerMillion: 2, outputUsdPerMillion: 3 } } },
    },
    providerServiceApiProtocols: {
      'openai-compat': { services: { [model]: ['openai-chat-completions'] } },
      anthropic: { services: { [model]: ['anthropic-messages'] } },
    },
    reputationScore: 90,
  } as Partial<PeerInfo>)
  // Converse: in-cap Chat + above-cap native Messages is NOT a billing witness.
  const inCapChatAboveCapMessages = peer({
    peerId: id('f3'),
    providers: ['openai-compat', 'anthropic'],
    providerPricing: {
      'openai-compat': { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { [model]: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } },
      anthropic: { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 20 }, services: { [model]: { inputUsdPerMillion: 5, outputUsdPerMillion: 20 } } },
    },
    providerServiceApiProtocols: {
      'openai-compat': { services: { [model]: ['openai-chat-completions'] } },
      anthropic: { services: { [model]: ['anthropic-messages'] } },
    },
    reputationScore: 90,
  } as Partial<PeerInfo>)

  // A peer announcing a native protocol whose native offer price cannot be read is excluded as a billing witness.
  const unpricedNativePeer = peer({
    peerId: id('f4'),
    providers: ['anthropic'],
    providerPricing: {},
    providerServiceApiProtocols: {
      anthropic: { services: { [model]: ['anthropic-messages'] } },
    },
    defaultInputUsdPerMillion: undefined,
    defaultOutputUsdPerMillion: undefined,
    reputationScore: 90,
  } as Partial<PeerInfo>)

  // Full target audit and Chat crowd reject the above-cap-Chat peer.
  assert.equal(classifyVerificationTarget(aboveCapChatInCapMessages, model, policy).eligible, false)
  assert.deepEqual(auditableSellers([aboveCapChatInCapMessages], [model], policy), [])
  // Billing witness selection includes the peer whose native Messages route is in cap, and excludes the converse and unpriced native peer.
  assert.deepEqual(
    auditableSellers([aboveCapChatInCapMessages, inCapChatAboveCapMessages, unpricedNativePeer], [model], policy, 'billing').map((entry) => entry.peerId),
    [aboveCapChatInCapMessages.peerId],
  )
})

test('createIdleBudgetTracker measures elapsed idle time monotonically even when the wall clock steps backward', async () => {
  const realDateNow = Date.now
  let wallOffsetMs = 0
  Date.now = () => realDateNow() + wallOffsetMs
  let expiredAt: number | null = null
  const tracker = createIdleBudgetTracker(120, () => { expiredAt = performance.now() })
  try {
    tracker.start()
    await new Promise((resolve) => setTimeout(resolve, 60))
    // Step the wall clock backward by 60 seconds during an unanswered try.
    wallOffsetMs = -60_000
    tracker.finish(false)
    // The next try must receive only the ~60ms remaining idle budget, not 60,060ms.
    const restartAt = performance.now()
    tracker.start()
    await new Promise((resolve) => setTimeout(resolve, 180))
    assert.ok(expiredAt !== null, 'idle budget tracker must expire within the remaining monotonic budget after a backward wall-clock jump')
    assert.ok(expiredAt - restartAt < 180, `expired too late: ${expiredAt - restartAt}ms`)
  } finally {
    tracker.close()
    Date.now = realDateNow
  }
})

test('LazyAuditDeadline measures elapsed total audit time monotonically even when the wall clock steps backward', async (t) => {
  const baseNow = Date.parse('2026-12-01T00:00:00.000Z')
  let wallOffsetMs = 0
  let monotonicMs = 0
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: baseNow })
  t.mock.method(Date, 'now', () => baseNow + monotonicMs + wallOffsetMs)
  t.mock.method(performance, 'now', () => monotonicMs)
  const advance = (ms: number) => {
    monotonicMs += ms
    t.mock.timers.tick(ms)
  }
  const directory = await mkdtemp(join(tmpdir(), 'antseed-verifier-max-monotonic-'))
  try {
    const service = 'GPT-5.6-SOL'
    const target = peer()
    let calls = 0
    // Start the total clock with a 6-minute pre-check ask (within 10-minute idle), step the wall clock backward
    // by 30 minutes, finish the ask (resetting idle to 10 minutes), then pause off-clock for 1 minute:
    // the total clock must subtract monotonic elapsed time (6m, leaving 6m of the 12m total budget) rather than
    // inflating `maxLeftMs` from the backward wall-clock jump, so the 7-minute question batch aborts on max time.
    const tokenizerPrecheck = {
      ready: async () => null,
      check: async (_seller: unknown, _bank: unknown, clock: SellerClock) => {
        clock.start()
        advance(6 * 60_000)
        wallOffsetMs = -30 * 60_000
        clock.finish(true)
        await clock.offClock!(async () => {
          advance(60_000)
        })
        return null
      },
    }
    const fetchFn: typeof fetch = async (_url, init) => {
      calls += 1
      advance(7 * 60_000)
      if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError')
      const body = JSON.parse(new TextDecoder().decode(init!.body as Uint8Array)) as Record<string, unknown>
      const requestId = new Headers(init?.headers).get('x-antseed-request-id')!
      return Response.json({
        choices: [{ message: { content: correctAnswers(body) }, finish_reason: 'stop' }],
        usage: { completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 0 } },
      }, { headers: { 'x-antseed-request-id': requestId } })
    }
    const result = await verifyModelTarget({
      context: {
        priceCap: undefined,
        proxy: { baseUrl: 'http://127.0.0.1:8377', statePath: join(directory, 'buyer.state.json'), pid: process.pid, peers: [target] },
        evidenceDir: directory,
        requestTimeoutMs: 2 * 60 * 60_000,
        auditTimeoutMs: 10 * 60_000,
        auditMaxTimeoutMs: 12 * 60_000,
        responseAuthReader: verifiedReader(),
        batchConcurrency: 1,
        batchConcurrencyPromotionLatencyMs: 30_000,
        batchLimiter: new ConcurrencyLimiter(1),
        fetchFn,
        sleepFn: async () => undefined,
        tokenizerPrecheck: tokenizerPrecheck as never,
      },
      target,
      service,
      reference: reference(10),
    })
    if (result.status === 'SKIPPED') throw new Error(`unexpected skip: ${result.reason}`)
    assert.equal(result.status, 'UNDETERMINED')
    assert.match(result.outcomeReason?.summary ?? '', /seller audit reached its time limit of/)
    assert.equal(calls, 1)
  } finally {
    t.mock.timers.reset()
    await rm(directory, { recursive: true, force: true })
  }
})

test('the billing switch gates the native price check and auditableSellerOffers preserves replayable offers per peer', () => {
  const id = (byte: string) => byte.repeat(20) as PeerId
  const model = 'claude-opus-5.5'
  const configuredAlias = 'custom-opus-alias'
  const priceCap = { ...targetPolicy.priceCap, model, reference: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 } }
  const offer = (input: number, output: number, service: string) => ({
    defaults: { inputUsdPerMillion: input, outputUsdPerMillion: output },
    services: { [service]: { inputUsdPerMillion: input, outputUsdPerMillion: output } },
  })
  const seller = peer({
    peerId: id('e1'),
    providers: ['openai-compat', 'anthropic'],
    providerPricing: {
      'openai-compat': offer(1, 2, model),
      anthropic: offer(5, 20, model),
    },
    providerServiceApiProtocols: {
      'openai-compat': { services: { [model]: ['openai-chat-completions'] } },
      anthropic: { services: { [model]: ['anthropic-messages'] } },
    },
    reputationScore: 90,
  } as Partial<PeerInfo>)
  assert.equal(classifyVerificationTarget(seller, model, { minReputation: 50, priceCap, billingEnabled: false }).eligible, true)
  assert.equal(classifyVerificationTarget(seller, model, { minReputation: 50, priceCap, billingEnabled: true }).eligible, false)

  // Peer advertising both a configured alias (listed first in services) and a built-in alias: auditableSellerOffers
  // preserves BOTH eligible offers on both Chat and billing routes so checks can apply replay admission per peer.
  const dualAliasPeer = peer({
    peerId: id('e2'),
    providers: ['openai-compat', 'anthropic'],
    providerPricing: {
      'openai-compat': {
        defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
        services: {
          [configuredAlias]: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
          [model]: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
        },
      },
      anthropic: {
        defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
        services: {
          [configuredAlias]: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
          [model]: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
        },
      },
    },
    providerServiceApiProtocols: {
      'openai-compat': { services: { [configuredAlias]: ['openai-chat-completions'], [model]: ['openai-chat-completions'] } },
      anthropic: { services: { [configuredAlias]: ['anthropic-messages'], [model]: ['anthropic-messages'] } },
    },
    reputationScore: 90,
  } as Partial<PeerInfo>)
  const policy = { minReputation: 50, priceCap, billingEnabled: true }
  assert.deepEqual(
    auditableSellerOffers([dualAliasPeer], [configuredAlias, model], policy, 'chat').map((entry) => entry.service),
    [configuredAlias, model],
  )
  assert.deepEqual(
    auditableSellerOffers([dualAliasPeer], [configuredAlias, model], policy, 'billing').map((entry) => entry.service),
    [configuredAlias, model],
  )
})

test('native billing price gate honors buyer-core isRequestFreeByPrice before session-map fallback for free case-variant providers while rejecting paid fallbacks', () => {
  const id = (byte: string) => byte.repeat(20) as PeerId
  const model = 'claude-sonnet-5'
  const policy = {
    minReputation: 50,
    priceCap: { ...targetPolicy.priceCap, model, reference: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 } },
    billingEnabled: true,
  }
  // Free case-variant fixture matching telemetry.test.ts:
  // - 'chat-in-cap' offers an in-cap native Chat route ($0/$0, so Chat selects it directly and passes the Chat gate)
  // - 'Mock' has $0/$0 defaults without listing the model
  // - 'mock' offers free native Messages ($0/$0) for the model (the native billing route)
  // - 'paid-provider' lists the model above the cap ($5/$20) later in providerPricing
  // buyer-core treats the pinned native 'mock' route as free via isRequestFreeByPrice (first per-service entry is $0/$0),
  // whereas last-provider-wins session-map fallback would apply 'paid-provider' ($5/$20) and fail the native gate.
  const freeCaseVariantPeer = peer({
    peerId: id('c1'),
    providers: ['chat-in-cap', 'Mock', 'mock', 'paid-provider'],
    providerPricing: {
      'chat-in-cap': { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }, services: { [model]: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } },
      Mock: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
      mock: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }, services: { [model]: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } },
      'paid-provider': { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 20 }, services: { [model]: { inputUsdPerMillion: 5, outputUsdPerMillion: 20, cachedInputUsdPerMillion: 0.5 } } },
    },
    providerServiceApiProtocols: {
      'chat-in-cap': { services: { [model]: ['openai-chat-completions'] } },
      mock: { services: { [model]: ['anthropic-messages'] } },
      'paid-provider': { services: { [model]: ['anthropic-messages'] } },
    },
    reputationScore: 90,
  } as Partial<PeerInfo>)

  const verdict = classifyVerificationTarget(freeCaseVariantPeer, model, policy)
  assert.deepEqual(verdict, { eligible: true, service: model }, JSON.stringify(verdict))
  assert.deepEqual(
    auditableSellers([freeCaseVariantPeer], [model], policy, 'billing').map((entry) => entry.peerId),
    [freeCaseVariantPeer.peerId],
  )
  assert.deepEqual(sellerOfferTerms(freeCaseVariantPeer, model).pricing, { inputUsdPerMillion: 0, outputUsdPerMillion: 0 })

  // Also verify with a paid in-cap Chat offer ($1/$2) when the free case-variant 'mock' entry comes first in providerPricing.
  const freeNativePaidChatPeer = peer({
    peerId: id('c3'),
    providers: ['Mock', 'mock', 'chat-in-cap', 'paid-provider'],
    providerPricing: {
      Mock: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
      mock: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }, services: { [model]: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } },
      'chat-in-cap': { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { [model]: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } },
      'paid-provider': { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 20 }, services: { [model]: { inputUsdPerMillion: 5, outputUsdPerMillion: 20, cachedInputUsdPerMillion: 0.5 } } },
    },
    providerServiceApiProtocols: {
      mock: { services: { [model]: ['anthropic-messages'] } },
      'chat-in-cap': { services: { [model]: ['openai-chat-completions'] } },
      'paid-provider': { services: { [model]: ['anthropic-messages'] } },
    },
    reputationScore: 90,
  } as Partial<PeerInfo>)
  assert.deepEqual(classifyVerificationTarget(freeNativePaidChatPeer, model, policy), { eligible: true, service: model })
  assert.deepEqual(
    auditableSellers([freeNativePaidChatPeer], [model], policy, 'billing').map((entry) => entry.peerId),
    [freeNativePaidChatPeer.peerId],
  )

  // Genuinely paid case-variant fallback (first per-service entry is paid and last-provider-wins session map is above cap) is still rejected.
  const paidFallbackPeer = peer({
    peerId: id('c2'),
    providers: ['chat-in-cap', 'Mock', 'mock'],
    providerPricing: {
      'chat-in-cap': { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { [model]: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } },
      Mock: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
      mock: { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 20 }, services: { [model]: { inputUsdPerMillion: 5, outputUsdPerMillion: 20 } } },
    },
    providerServiceApiProtocols: {
      'chat-in-cap': { services: { [model]: ['openai-chat-completions'] } },
      mock: { services: { [model]: ['anthropic-messages'] } },
    },
    reputationScore: 90,
  } as Partial<PeerInfo>)
  const paidVerdict = classifyVerificationTarget(paidFallbackPeer, model, policy)
  assert.equal(paidVerdict.eligible, false)
  assert.equal(paidVerdict.code, 'price_above_reference')
  assert.deepEqual(auditableSellers([paidFallbackPeer], [model], policy, 'billing'), [])
})

test('billing probes name the provider that speaks the probed API natively, the cheapest healthy one first', () => {
  const model = 'gpt-5'
  const offer = (input: number, output: number) => ({
    defaults: { inputUsdPerMillion: input, outputUsdPerMillion: output },
    services: { [model]: { inputUsdPerMillion: input, outputUsdPerMillion: output } },
  })
  const policy = { ...targetPolicy, minReputation: 50, billingEnabled: true }
  const seller = (
    offers: Record<string, { price: ReturnType<typeof offer>; protocol: string; failing?: boolean }>,
  ) => peer({
    providers: Object.keys(offers),
    providerPricing: Object.fromEntries(Object.entries(offers).map(([name, entry]) => [name, entry.price])),
    providerServiceApiProtocols: Object.fromEntries(Object.entries(offers).map(([name, entry]) => [name, { services: { [model]: [entry.protocol] } }])),
    providerServiceHealth: Object.fromEntries(Object.entries(offers).flatMap(([name, entry]) => (
      entry.failing ? [[name, { services: { [model]: { status: 'failing', reason: 'upstream_error', checkedAt: Date.now() } } }]] : []
    ))),
    reputationScore: 90,
  } as unknown as Partial<PeerInfo>)
  const providerOf = (target: PeerInfo) => {
    const terms = sellerOfferTerms(target, model)
    // A crowd vote is asked on the same provider as the seller's own check.
    const witness = auditableSellers([target], [model], policy, 'billing')[0]
    assert.equal(witness?.provider ?? null, terms.provider)
    return { provider: terms.provider, input: terms.pricing?.inputUsdPerMillion }
  }
  const chat = { price: offer(0.5, 1), protocol: 'openai-chat-completions' }
  // The Chat offer is the cheapest, but the proxy would translate for it.
  assert.deepEqual(providerOf(seller({ chat, responses: { price: offer(2, 4), protocol: 'openai-responses' } })), { provider: 'responses', input: 2 })
  assert.deepEqual(providerOf(seller({
    dear: { price: offer(3, 6), protocol: 'openai-responses' }, chat, Cheap: { price: offer(2, 4), protocol: 'openai-responses' },
  })), { provider: 'cheap', input: 2 })
  // A failing offer never displaces a healthy one, but is asked when it is the only one.
  assert.deepEqual(providerOf(seller({
    healthy: { price: offer(3, 6), protocol: 'openai-responses' }, failing: { price: offer(2, 4), protocol: 'openai-responses', failing: true },
  })), { provider: 'healthy', input: 3 })
  assert.deepEqual(providerOf(seller({ failing: { price: offer(2, 4), protocol: 'openai-responses', failing: true } })), { provider: 'failing', input: 2 })
  // The Chat crowd names no provider: its requests may be translated.
  assert.equal(auditableSellers([seller({ chat })], [model], policy, 'chat')[0]?.provider, undefined)
})

test('a provider that lists the model cheaper over another API is probed in that API, never through a translation', () => {
  // A Responses request naming the provider would go to its cheaper Chat listing, translated: the check asks Chat instead.
  const target = peer({
    providers: ['mixed'],
    providerPricing: {
      mixed: {
        defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
        services: {
          'gpt-5': { inputUsdPerMillion: 2, outputUsdPerMillion: 4 },
          'openai/gpt-5': { inputUsdPerMillion: 0.5, outputUsdPerMillion: 1 },
        },
      },
    },
    providerServiceApiProtocols: { mixed: { services: { 'gpt-5': ['openai-responses'], 'openai/gpt-5': ['openai-chat-completions'] } } },
    reputationScore: 90,
  } as unknown as Partial<PeerInfo>)
  assert.deepEqual(sellerOfferTerms(target, 'gpt-5'), {
    protocols: ['openai-chat-completions'], pricing: { inputUsdPerMillion: 0.5, outputUsdPerMillion: 1 }, provider: 'mixed',
  })
  assert.deepEqual(auditableSellers([target], ['gpt-5'], { ...targetPolicy, minReputation: 50, billingEnabled: true }, 'billing'), [
    { peerId: target.peerId, service: 'gpt-5', protocols: ['openai-chat-completions'], provider: 'mixed' },
  ])
})

test('target eligibility and crowds skip colony pool worker-encrypted routes across chat and billing', () => {
  const offer = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }
  const model = 'GPT-5.6-SOL'
  const policy = { ...targetPolicy, minReputation: 50, billingEnabled: true }
  const colonyPool = peer({
    peerId: '22'.repeat(20) as PeerId,
    providers: ['colony-pool'],
    capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1, WORKER_E2E_CAPABILITY, workerE2EProviderCapability('colony-pool')],
    providerPricing: { 'colony-pool': { defaults: offer, services: { [model]: offer } } },
    providerServiceApiProtocols: { 'colony-pool': { services: { [model]: ['openai-chat-completions'] } } },
    reputationScore: 90,
  } as unknown as Partial<PeerInfo>)

  assert.deepEqual(classifyVerificationTarget(colonyPool, model.toLowerCase(), policy), {
    eligible: false,
    code: 'policy_rejected',
    service: model,
    reason: 'colony pool worker encryption is not audited',
  })
  assert.deepEqual(classifyVerificationTarget(colonyPool, model.toLowerCase(), { ...policy, billingEnabled: false }), {
    eligible: false,
    code: 'policy_rejected',
    service: model,
    reason: 'colony pool worker encryption is not audited',
  })
  assert.deepEqual(auditableSellers([colonyPool], [model], policy, 'chat'), [])
  assert.deepEqual(auditableSellers([colonyPool], [model], policy, 'billing'), [])
  assert.deepEqual(auditableSellerOffers([colonyPool], [model], policy, 'chat'), [])
  assert.deepEqual(auditableSellerOffers([colonyPool], [model], policy, 'billing'), [])

  // Mixed peer: cheaper plaintext Chat provider + colony-pool Responses provider on the same model.
  // Full audit (with billing) and billing crowd skip it because the native billing route hits colony-pool;
  // chat-only classification and chat crowd keep the plaintext Chat route auditable.
  const cheaperOffer = { inputUsdPerMillion: 0.5, outputUsdPerMillion: 1 }
  const mixedSameModel = peer({
    peerId: '33'.repeat(20) as PeerId,
    providers: ['openai', 'colony-pool'],
    capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1, WORKER_E2E_CAPABILITY, workerE2EProviderCapability('colony-pool')],
    providerPricing: {
      openai: { defaults: cheaperOffer, services: { [model]: cheaperOffer } },
      'colony-pool': { defaults: offer, services: { [model]: offer } },
    },
    providerServiceApiProtocols: {
      openai: { services: { [model]: ['openai-chat-completions'] } },
      'colony-pool': { services: { [model]: ['openai-responses'] } },
    },
    reputationScore: 90,
  } as unknown as Partial<PeerInfo>)
  assert.deepEqual(classifyVerificationTarget(mixedSameModel, model.toLowerCase(), policy), {
    eligible: false,
    code: 'policy_rejected',
    service: model,
    reason: 'colony pool worker encryption is not audited',
  })
  assert.deepEqual(classifyVerificationTarget(mixedSameModel, model.toLowerCase(), { ...policy, billingEnabled: false }), {
    eligible: true,
    service: model,
  })
  assert.deepEqual(auditableSellers([mixedSameModel], [model], policy, 'billing'), [])
  assert.deepEqual(auditableSellers([mixedSameModel], [model], policy, 'chat').map((entry) => entry.peerId), [mixedSameModel.peerId])

  // Spoofed WORKER_E2E_CAPABILITY without the provider-scoped cap on an ordinary provider stays audited on both routes.
  const spoofedPlaintext = peer({
    peerId: '44'.repeat(20) as PeerId,
    providers: ['openai'],
    capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1, WORKER_E2E_CAPABILITY],
    providerPricing: { openai: { defaults: offer, services: { [model]: offer } } },
    providerServiceApiProtocols: { openai: { services: { [model]: ['openai-chat-completions'] } } },
    reputationScore: 90,
  } as unknown as Partial<PeerInfo>)
  assert.deepEqual(classifyVerificationTarget(spoofedPlaintext, model.toLowerCase(), policy), { eligible: true, service: model })
  assert.deepEqual(auditableSellers([spoofedPlaintext], [model], policy, 'billing').map((entry) => entry.peerId), [spoofedPlaintext.peerId])
})

test('a probe is pinned to the provider that speaks its API natively, never to a cheaper one that translates', () => {
  const offer = (price: number, protocols: string[]) => ({
    defaults: { inputUsdPerMillion: price, outputUsdPerMillion: price },
    services: { 'gpt-5.6-sol': { inputUsdPerMillion: price, outputUsdPerMillion: price } },
    protocols,
  })
  const seller = peer({
    providers: ['cheap', 'native'],
    providerPricing: { cheap: offer(1, ['openai-chat-completions']), native: offer(2, ['openai-responses']) },
    providerServiceApiProtocols: {
      cheap: { services: { 'gpt-5.6-sol': ['openai-chat-completions'] } },
      native: { services: { 'gpt-5.6-sol': ['openai-responses'] } },
    },
  })
  const providers = nativeProvidersOf(seller, 'gpt-5.6-sol', targetPolicy.priceCap)
  assert.equal(providers['openai-responses'], 'native')
  assert.equal(providers['openai-chat-completions'], 'cheap')
  const tight = { ...targetPolicy.priceCap, reference: { inputUsdPerMillion: 1.5, outputUsdPerMillion: 1.5 } }
  assert.equal(nativeProvidersOf(seller, 'gpt-5.6-sol', tight)['openai-responses'], undefined)
})

test('an offer above the price cap does not hide a native one within it', () => {
  const offer = (inputUsdPerMillion: number, outputUsdPerMillion: number) => ({
    defaults: { inputUsdPerMillion, outputUsdPerMillion }, services: { 'gpt-5.6-sol': { inputUsdPerMillion, outputUsdPerMillion } },
  })
  const responses = { services: { 'gpt-5.6-sol': ['openai-responses'] } }
  const seller = peer({
    providers: ['over', 'within'],
    providerPricing: { over: offer(3, 1), within: offer(1, 6) },
    providerServiceApiProtocols: { over: responses, within: responses },
  } as never)
  const cap = { ...targetPolicy.priceCap, reference: { inputUsdPerMillion: 2, outputUsdPerMillion: 12 } }
  assert.equal(nativeProvidersOf(seller, 'gpt-5.6-sol')['openai-responses'], 'over')
  assert.equal(nativeProvidersOf(seller, 'gpt-5.6-sol', cap)['openai-responses'], 'within')
})

test('a worker-encrypted native offer is never pinned', () => {
  const offer = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }
  const seller = peer({
    providers: ['sealed'],
    providerPricing: { sealed: { defaults: offer, services: { 'gpt-5.6-sol': offer } } },
    providerServiceApiProtocols: { sealed: { services: { 'gpt-5.6-sol': ['openai-responses'] } } },
    capabilities: [WORKER_E2E_CAPABILITY, workerE2EProviderCapability('sealed')],
  } as never)
  assert.equal(nativeProvidersOf(seller, 'gpt-5.6-sol')['openai-responses'], undefined)
})
