import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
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
import { writeJsonAtomic } from './atomic-files.js'
import type { OutputCapScreen, OutputCapV1 } from './methods/output-cap/output-cap.js'
import { askSellerSigned } from './methods/shared/signed-seller-request.js'
import { addModelAuditProblems, type RunAuditProblems } from './health.js'
import { kbfAuditBatches } from './kbf-batching.js'
import {
  classifyVerificationTarget,
  classifyVerificationTargetServices,
  loadBuyerProxySnapshot,
  readModelAuditCheckpoints,
  auditableSellers,
  verifyModelTarget,
  type ModelVerificationResumeInput,
  type ModelVerificationSkip,
  type ModelVerificationTargetResult,
} from './model-run.js'
import type { ProxyAuditEvidenceV1, ProxyAuditSkipEvidenceV1 } from './proxy-evidence.js'
import { createResponseAuthReader, type ResponseAuthReader } from './response-auth-reader.js'
import { referenceFixture } from './model-audit-fixtures.test-support.js'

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
  assert.deepEqual(auditableSellers([mixed], ['plain-model'], targetPolicy), [{ peerId: mixed.peerId, service: 'plain-model' }])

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
