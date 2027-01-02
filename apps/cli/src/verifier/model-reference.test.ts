import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFile, mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import {
  computeBinomialPower,
  computeReferenceId,
  createReferenceQueryProfile,
  renderKbfProbeLine,
  referenceEndpointRequest,
  type KbfReferenceV1,
} from '@antseed/fingerprints'
import type { VerifyResult } from '@antseed/node'
import { teeControlFileName } from '@antseed/node/tee-status'
import type { VerifierCLIConfig } from '../config/types.js'
import {
  askReferenceInputTokens,
  buildModelReference as buildModelReferenceWithoutDiscoveryStub,
  collectReferenceProbes,
  createReferenceRequestLimiter,
  REFERENCE_BUILDER_VERSION,
  ReferenceBuildCheckpoint,
  ReferenceEndpointError,
  replayedThinkingDiscovery,
  resolveReferenceRequestOverrides,
  retryDelayMs,
  referenceConcurrencyWarning,
} from './model-reference.js'
import type { VerifierModelCatalog } from './openrouter-catalog.js'
import { setAuditedModelsForTesting } from './audited-models.js'
import { CANONICAL_KBF_DOMAINS } from './canonical-kbf-domains.js'
import { appendModelReferenceToBank, loadBankEnrollmentReference, loadBankReferenceExchanges } from './probe-bank.js'
import { TEE_SERVICE, attestedVerdict, chatEndpoint, countingCharges, startTeeBuyer, losingAnswer, onOtherPort, questionOf, type SellerReply } from './tee-reference.test-support.js'

const MODEL = 'gpt-test'

const DISCOVERY_MARKER = 'The atomic number of gold is ___'

/**
 * Answers the fixed thinking-discovery batch (ten readable answers, no reasoning tokens)
 * so tests about other build stages see the first strategy accepted.
 */
function answerThinkingDiscovery(fetchFn: typeof fetch | undefined): typeof fetch | undefined {
  if (!fetchFn) return fetchFn
  return (async (url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ content?: unknown }> }
    const prompt = body.messages?.map((message) => String(message.content ?? '')).join('\n') ?? ''
    if (!prompt.includes(DISCOVERY_MARKER)) return fetchFn(url, init)
    if (String(url).endsWith('/messages')) {
      return new Response(JSON.stringify({
        content: [{ type: 'text', text: DISCOVERY_ANSWERS }],
        usage: { input_tokens: 100, output_tokens: 40 },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: DISCOVERY_ANSWERS } }],
      usage: { prompt_tokens: 100, completion_tokens: 40, completion_tokens_details: { reasoning_tokens: 0 } },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
}

const DISCOVERY_ANSWERS = ['78.37', '79', '299792458', '1538', '206', '12', '100', '9.81', '8', '0']
  .map((value, index) => `(${index + 1}) ${value}`).join('\n')

const buildModelReference: typeof buildModelReferenceWithoutDiscoveryStub = (input) =>
  buildModelReferenceWithoutDiscoveryStub({ ...input, fetchFn: answerThinkingDiscovery(input.fetchFn) })
setAuditedModelsForTesting({ [MODEL]: { upstreamModel: 'upstream-test', contrastModels: [] } })

/** A query of `collectReferenceProbes` whose answers come from `ask`. */
const referenceQuery = (ask: (model: string, body: Record<string, unknown>) => Promise<string>) => Object.assign(ask, {
  paidRequests: () => [],
  probeThinking: async () => ({ ok: false as const, status: null, failure: 'not asked' }),
  servedProviders: () => [],
  attestedProbeIds: new Set<string>(),
})

test('collector promotes reserve probes that distinguish the failing contrast first', async () => {
  const probes = reference(100).probes.slice(0, 2)
  const initial = {
    probes: [], candidateCount: 2,
    distinguishingProbeIdsByModel: new Map([['easy', [] as string[]], ['hard', [] as string[]]]),
    generatedProbeIds: new Set(probes.map((probe) => probe.id)),
    reserveProbes: probes.map((probe, index) => ({ ...probe, contrast: { distinguishingModels: [index ? 'hard' : 'easy'] } })),
    generationRound: 1,
  }
  const collected = await collectReferenceProbes({
    model: MODEL, contrastModels: ['easy', 'hard'], preferredContrastModels: ['hard'], targetCount: 1, initial,
    query: referenceQuery(async () => { throw new Error('reserve probes must not be queried again') }),
  })
  assert.equal(collected.probes[0]!.id, probes[1]!.id)
  assert.deepEqual(collected.distinguishingProbeIdsByModel.get('hard'), [probes[1]!.id])
})

test('fresh probes for an existing bank reuse its recorded request settings instead of re-discovering them', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-fresh-settings-'))
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    return response(successfulContent(body.model, body.messages.at(-1)?.content ?? ''))
  }
  try {
    const built = await buildModelReference({ model: MODEL, referencesDir: directory, config: config(), fetchFn })
    await built.finalize()
    // A bank enrolled before discovery switched to OpenRouter's unified reasoning object.
    const legacy = structuredClone(built.reference)
    const recorded = legacy.generator.params.referenceEndpointRequest as Record<string, unknown>
    legacy.generator.params.referenceEndpointRequest = { ...recorded, requestOverrides: { reasoning_effort: 'none' } }
    // ...and with a longer request timeout than the current config.
    legacy.queryProfile.requestTimeoutMs = 360_000
    legacy.referenceId = computeReferenceId(legacy)
    const banksDir = join(directory, 'banks')
    await appendModelReferenceToBank({ banksDir, model: MODEL, epoch: '7', reference: legacy, cost: built.cost })
    const settingsReference = await loadBankEnrollmentReference(banksDir, MODEL, '7')
    assert.ok(settingsReference)
    const excludedProbeIds = new Set(settingsReference.probes.map((probe) => probe.id))
    // New candidates, as a real generator would produce on a second build.
    const bodies: Array<Record<string, unknown>> = []
    const freshFetch: typeof fetch = async (url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown> & { model: string; messages: Array<{ content: string }> }
      const prompt = body.messages.map((message) => String(message.content)).join('\n')
      if (prompt.includes(DISCOVERY_MARKER)) throw new Error('must not re-discover thinking suppression for an existing bank')
      bodies.push(body)
      const last = body.messages.at(-1)?.content ?? ''
      if (last.startsWith('Generate ')) {
        return response(generatedCandidates(last).replace(/(stable fact |test value )(\d+)/g, (_m, label, value) => `${label}${Number(value) + 50_000}`)
          .replace(/"consensus":(\d+)/g, (_m, value) => `"consensus":${Number(value) + 50_000}`))
      }
      return fetchFn(url, init)
    }

    // Without the bank's settings the build re-discovers them and the bank refuses the result.
    const rediscovered = await buildModelReference({
      model: MODEL, referencesDir: join(directory, 'rediscovered'), config: config(), excludedProbeIds,
      fetchFn: async (url, init) => {
        const prompt = String(init?.body ?? '')
        if (prompt.includes('Generate ')) return freshFetch(url, init)
        return fetchFn(url, init)
      },
    })
    await assert.rejects(
      appendModelReferenceToBank({ banksDir, model: MODEL, epoch: '7', reference: rediscovered.reference, cost: rediscovered.cost }),
      /incompatible/,
    )

    const fresh = await buildModelReferenceWithoutDiscoveryStub({
      model: MODEL, referencesDir: join(directory, 'fresh'), config: config(), excludedProbeIds,
      settingsReference, fetchFn: freshFetch,
    })
    const targetBodies = bodies.filter((body) => body.model === 'upstream-test'
      && !String((body.messages as Array<{ content: string }>).at(-1)?.content).startsWith('Generate '))
    assert.ok(targetBodies.length > 0)
    for (const body of targetBodies) {
      assert.equal(body.reasoning_effort, 'none')
      assert.equal(body.reasoning, undefined)
    }
    assert.equal(fresh.reference.probes.some((probe) => excludedProbeIds.has(probe.id)), false)
    assert.equal(fresh.reference.queryProfile.requestTimeoutMs, 360_000)
    await appendModelReferenceToBank({ banksDir, model: MODEL, epoch: '7', reference: fresh.reference, cost: fresh.cost })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

function config(overrides: Partial<VerifierCLIConfig> = {}): VerifierCLIConfig {
  return {
    probeRequestTimeoutMs: 120_000,
    referenceRetryBaseDelayMs: 1,
    models: {
      [MODEL]: {
        contrastModels: ['contrast-test'],
        pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
      },
    },
    referenceEndpoint: {
      baseUrl: 'https://reference.test/v1',
      sourceId: 'test-source',
      trust: 'trusted' as const,
      contrastModelBank: {
        'contrast-test': {
          upstreamModel: 'contrast-test',
          pricing: { inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.2 },
          capabilityRank: 1,
        },
      },
    },
    ...overrides,
  }
}

function reference(count: number, hamming = 0, alpha = 0.05, confidence = 0.99): KbfReferenceV1 {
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
    selfHamming: hamming,
    selfTotal: count,
    probeCount: count,
    minimumMismatchDelta: 0.1,
    alpha,
    cpConfidence: confidence,
  })
  const value: KbfReferenceV1 = {
    version: 2,
    kind: 'kbf',
    referenceId: '',
    referenceModel: MODEL,
    serviceAliases: [MODEL],
    createdAt: '2026-08-05T00:00:00.000Z',
    source: 'generated',
    generator: {
      name: 'test',
      version: '1',
      verifierKind: 'kbf',
      params: {},
    },
    queryProfile: createReferenceQueryProfile({ upstreamModel: 'upstream-test' }),
    selfTest: {
      hamming,
      total: count,
      coverage: 1,
      errorRate: hamming / count,
      outcomes: probes.map((probe, index) => ({
        probeId: probe.id,
        answers: [probe.consensus + (index < hamming ? 0.5 : 0)],
        matches: [index < hamming ? 0 as const : 1 as const],
      })),
    },
    probes,
    selectedProbeCount: count,
    minimumMismatchDelta: 0.1,
    statisticalPower: power.power,
    statisticalPowerEvidence: {
      test: 'one-sided-binomial',
      alpha,
      clopperPearsonConfidence: confidence,
      selfHamming: hamming,
      selfTotal: count,
      probeCount: count,
      p0UpperBound: power.p0,
      alternativeMismatchRate: power.p1,
      criticalMismatchCount: power.criticalMismatchCount,
      power: power.power,
    },
    contrasts: [],
  }
  value.referenceId = computeReferenceId(value)
  return value
}

function generatedCandidates(prompt: string): string {
  const count = Number(prompt.match(/^Generate (?:exactly )?(\d+)/)?.[1])
  const round = Number(prompt.match(/generation round (\d+)/)?.[1])
  const batch = Number(prompt.match(/batch (\d+)/)?.[1])
  const offset = (round - 1) * 10_000 + (batch - 1) * count
  return JSON.stringify(Array.from({ length: count }, (_, index) => {
    const value = offset + index + 1
    return {
      name: `stable fact ${value}`,
      domain: 'test',
      template: `The stable specialist test value ${value} is ___.`,
      consensus: value,
      range: [0, 100_000],
      tolerance: { mode: 'absolute', value: 0 },
    }
  }))
}

const PROBE_LINE_LABEL = /^(?:\(\d+\)|\d+[.)]|Q\d+:) /

function successfulContent(model: string, prompt: string): string {
  if (prompt.startsWith('Generate ')) return generatedCandidates(prompt)
  const values = testPromptValues(prompt)
  return values.map((value, index) => `(${index + 1}) ${model.startsWith('contrast-') ? value + 100_000 : value}`).join('\n')
}

function testPromptValues(prompt: string): number[] {
  return [...prompt.matchAll(/(?:stable fact|collector fact|range fact) (\d+)/g)]
    .map((match) => Number(match[1]))
}

function response(content: string, status = 200): Response {
  return new Response(JSON.stringify(status === 200 ? {
    choices: [{ message: { content } }],
    usage: { prompt_tokens: 100, completion_tokens: 20 },
  } : { error: content }), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

test('reference build discovers thinking suppression like the KBF reference code and records it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-build-'))
  const value = config()
  setAuditedModelsForTesting({ [MODEL]: { upstreamModel: 'upstream-test', contrastModels: [], serviceAliases: ['model.test-alias'] } })
  const requestBodies: Array<Record<string, unknown>> = []
  const discoveryBodies: Array<Record<string, unknown>> = []
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown> & {
      model: string
      messages: Array<{ content: string }>
    }
    const prompt = body.messages.map((message) => message.content).join('\n')
    if (prompt.includes(DISCOVERY_MARKER)) {
      discoveryBodies.push(body)
      if (body.model === 'upstream-test') {
        // effort none is accepted but ignored, minimal is refused, thinking.disabled works.
        if ((body.reasoning as { effort?: string } | undefined)?.effort === 'minimal') {
          return new Response(JSON.stringify({ error: { message: 'Reasoning is mandatory' } }), { status: 400 })
        }
        const ignored = body.thinking === undefined
        return new Response(JSON.stringify({
          choices: [{ message: { content: DISCOVERY_ANSWERS } }],
          usage: { prompt_tokens: 100, completion_tokens: 40, completion_tokens_details: { reasoning_tokens: ignored ? 300 : 0 } },
        }), { status: 200 })
      }
    }
    if (!prompt.includes(DISCOVERY_MARKER)) requestBodies.push(body)
    const userPrompt = body.messages.at(-1)?.content ?? ''
    return answerThinkingDiscovery(async () => response(successfulContent(body.model, userPrompt)))!(_url, init)
  }
  const catalog: VerifierModelCatalog = new Map([
    ['upstream-test', {
      upstreamModel: 'upstream-test',
      pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
      capabilityRank: 10,
      reasoning: { mandatory: true, supportedEfforts: ['high', 'medium', 'low'] },
    }],
    ['contrast-test', {
      upstreamModel: 'contrast-test',
      pricing: { inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.2 },
      capabilityRank: 1,
      reasoning: { mandatory: false, supportedEfforts: ['high', 'low'] },
    }],
  ])
  try {
    const built = await buildModelReferenceWithoutDiscoveryStub({ model: MODEL, referencesDir: directory, config: value, catalog, fetchFn })
    assert.equal(built.reference.probes.length, 100)
    assert.deepEqual(built.reference.serviceAliases, [MODEL, 'model.test-alias'])
    assert.equal(built.reference.queryProfile.reasoningStrategy, undefined)
    assert.equal(built.reference.queryProfile.requestOverrides, undefined)
    assert.equal(built.reference.queryProfile.maxTokensPerRequest, 1600)
    assert.deepEqual(referenceEndpointRequest(built.reference), {
      reasoningStrategy: 'disable-thinking',
      requestOverrides: { thinking: { type: 'disabled' } },
      requestOmissions: [],
    })
    const discovery = built.reference.generator.params.thinkingDiscovery as {
      target: { strategy: string; attempts: Array<{ strategy: string; status: number | null; reasoningTokens: number | null }> }
      contrasts: Record<string, { strategy: string }>
    }
    assert.equal(discovery.target.strategy, 'disable-thinking')
    assert.deepEqual(discovery.target.attempts.map((attempt) => [attempt.strategy, attempt.status, attempt.reasoningTokens]), [
      ['reasoning-effort-none', null, 300],
      ['reasoning-effort-minimal', 400, null],
      ['disable-thinking', null, 0],
    ])
    assert.equal(discovery.contrasts['contrast-test']!.strategy, 'reasoning-effort-none')
    assert.equal(discoveryBodies.every((body) => body.max_tokens === 800 && body.temperature === 0), true)
    const targetBodies = requestBodies.filter((body) => body.model === 'upstream-test')
    const contrastBodies = requestBodies.filter((body) => body.model === 'contrast-test')
    assert.equal(targetBodies.length > 0, true)
    assert.equal(contrastBodies.length > 0, true)
    assert.equal(targetBodies.every((body) => body.reasoning === undefined && body.reasoning_effort === undefined
      && JSON.stringify(body.thinking) === JSON.stringify({ type: 'disabled' })), true)
    assert.equal(contrastBodies.every((body) => JSON.stringify(body.reasoning) === JSON.stringify({ effort: 'none' })
      && body.reasoning_effort === undefined), true)
    assert.equal(built.cost.purposes.some((purpose) => purpose.purpose === 'thinking-discovery'), true)
    assert.equal(BigInt(built.cost.totalUsdMicros) > 0n, true)
    assert.deepEqual(
      new Set(built.cost.purposes.map((entry) => entry.purpose)),
      new Set(['candidate-generation', 'target-model', 'contrast-model', 'self-test', 'thinking-discovery']),
    )
    const written = JSON.parse(await readFile(built.path, 'utf8')) as { referenceId: string }
    assert.equal(written.referenceId, built.reference.referenceId)
    await readFile(join(directory, '.checkpoints', `${MODEL}.json`), 'utf8')
    await built.finalize()
    await assert.rejects(readFile(join(directory, '.checkpoints', `${MODEL}.json`), 'utf8'), { code: 'ENOENT' })
  } finally {
    setAuditedModelsForTesting({ [MODEL]: { upstreamModel: 'upstream-test', contrastModels: [] } })
    await rm(directory, { recursive: true, force: true })
  }
})

test('an audited model the thinking table names is asked with its level on OpenRouter, checked and never chosen; a refusal uses the fallback', async () => {
  // Gemini 4 Neon: `low`, or `minimal` where refused. The target refuses `low` here, and `minimal` still thinks.
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-thinking-table-'))
  const NEON = 'gemini-4-neon'
  setAuditedModelsForTesting({ [MODEL]: { upstreamModel: 'upstream-test', contrastModels: [] }, [NEON]: { upstreamModel: 'upstream-test', contrastModels: [] } })
  const value = config({
    models: { [NEON]: { contrastModels: ['contrast-test'], pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, referenceProvider: { order: ['Provider-A'] } } },
  })
  value.referenceEndpoint!.baseUrl = 'https://openrouter.ai/api/v1'
  const discovery: Array<Record<string, unknown>> = []
  const asked: Array<Record<string, unknown>> = []
  const fetchFn: typeof fetch = async (_url, init) => {
    if (init?.body === undefined) return new Response('{}', { status: 404 })
    const body = JSON.parse(String(init.body)) as Record<string, unknown> & { model: string; messages: Array<{ content: string }> }
    const prompt = body.messages.map((message) => message.content).join('\n')
    if (prompt.includes(DISCOVERY_MARKER)) {
      if (body.model !== 'upstream-test') {
        return new Response(JSON.stringify({ choices: [{ message: { content: DISCOVERY_ANSWERS } }], usage: { prompt_tokens: 100, completion_tokens: 40, completion_tokens_details: { reasoning_tokens: 0 } } }), { status: 200 })
      }
      discovery.push(body)
      if ((body.reasoning as { effort?: string } | undefined)?.effort === 'low') return new Response(JSON.stringify({ error: { message: 'unsupported effort' } }), { status: 400 })
      return new Response(JSON.stringify({ choices: [{ message: { content: DISCOVERY_ANSWERS } }], usage: { prompt_tokens: 100, completion_tokens: 340, completion_tokens_details: { reasoning_tokens: 300 } } }), { status: 200 })
    }
    if (body.model === 'upstream-test') asked.push(body)
    return providerResponse(successfulContent(body.model, body.messages.at(-1)?.content ?? ''), body.model === 'upstream-test' ? 'Provider-A' : 'Other')
  }
  try {
    const logs: string[] = []
    const built = await buildModelReferenceWithoutDiscoveryStub({ model: NEON, referencesDir: directory, config: value, fetchFn, log: (line) => logs.push(line) })
    // Only the table's level and its fallback were sent: no other setting was tried, though `minimal` still thinks.
    assert.deepEqual(discovery.map((body) => body.reasoning), [{ effort: 'low' }, { effort: 'minimal' }], logs.join('\n'))
    assert.deepEqual(referenceEndpointRequest(built.reference), {
      reasoningStrategy: 'reasoning-effort-minimal', requestOverrides: { reasoning: { effort: 'minimal' } }, requestOmissions: [],
    })
    const recorded = built.reference.generator.params.thinkingDiscovery as { rule?: string; target: { attempts: Array<{ strategy: string; reasoningTokens: number | null }> } }
    assert.equal(recorded.rule, 'audit-thinking-table-v1')
    assert.deepEqual(recorded.target.attempts.map((attempt) => [attempt.strategy, attempt.reasoningTokens]), [['reasoning-effort-low', null], ['reasoning-effort-minimal', 300]])
    assert.ok(asked.length > 0)
    for (const body of asked) assert.deepEqual(body.reasoning, { effort: 'minimal' })
  } finally {
    setAuditedModelsForTesting({ [MODEL]: { upstreamModel: 'upstream-test', contrastModels: [] } })
    await rm(directory, { recursive: true, force: true })
  }
})

test('reference build sends target requests to a native Anthropic upstream and records raw exchanges', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-anthropic-'))
  const banksDir = join(directory, 'banks')
  const value = config({
    upstreams: {
      'anthropic-native': { type: 'anthropic', baseUrl: 'https://api.anthropic.test/v1/', apiKey: 'anthropic-secret' },
    },
  })
  value.referenceEndpoint!.apiKey = 'openrouter-secret'
  value.models![MODEL]!.upstream = { name: 'anthropic-native', model: 'claude-test-native' }
  const requests: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = []
  const fetchFn: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown> & {
      model: string
      messages: Array<{ role: string; content: string }>
    }
    requests.push({ url: String(url), headers: init?.headers as Record<string, string>, body })
    const prompt = body.messages.at(-1)?.content ?? ''
    if (String(url).endsWith('/messages')) {
      return new Response(JSON.stringify({
        content: [{ type: 'text', text: successfulContent('upstream-test', prompt) }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 100, output_tokens: 20 },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return response(successfulContent(body.model, prompt))
  }
  try {
    const built = await buildModelReference({ model: MODEL, referencesDir: directory, config: value, fetchFn })
    const target = requests.filter((request) => request.url.endsWith('/messages'))
    const contrast = requests.filter((request) => request.url.endsWith('/chat/completions'))
    assert.equal(target.length > 0, true)
    assert.equal(target.every((request) => request.url === 'https://api.anthropic.test/v1/messages'), true)
    assert.equal(target.every((request) => request.headers['x-api-key'] === 'anthropic-secret'
      && request.headers['anthropic-version'] === '2023-06-01'
      && request.headers.authorization === undefined), true)
    assert.equal(target.every((request) => request.body.model === 'claude-test-native'
      && typeof request.body.system === 'string'
      && request.body.messages instanceof Array
      && (request.body.messages as Array<{ role: string }>).every((message) => message.role !== 'system')
      && request.body.top_p === undefined
      && request.body.reasoning_effort === undefined), true)
    assert.equal(contrast.every((request) => request.headers.authorization === 'Bearer openrouter-secret'), true)

    const upstream = built.reference.provenance?.upstream as Record<string, unknown>
    assert.deepEqual(upstream, {
      name: 'anthropic-native',
      type: 'anthropic',
      baseUrl: 'https://api.anthropic.test/v1',
      model: 'claude-test-native',
      protocol: 'anthropic-messages',
      // Anthropic's API reports no reasoning count, so no setting is confirmed to turn thinking off (an unknown count is
      // never 0) and discovery keeps `bare`. Before, the first setting tried read as 0 reasoning tokens and was kept.
      request: { overrides: {}, omissions: ['top_p'] },
      providerPin: null,
    })
    assert.equal(built.reference.provenance?.sourceId, 'upstream:anthropic-native:anthropic:claude-test-native')
    assert.equal(built.reference.queryProfile.upstreamModel, 'claude-test-native')
    assert.equal(JSON.stringify(built.reference).includes('secret'), false)

    const exchanges = built.exchanges!
    const raw = await readFile(exchanges.path)
    assert.equal(exchanges.sha256, `sha256:${createHash('sha256').update(raw).digest('hex')}`)
    const document = JSON.parse(raw.toString('utf8')) as {
      kind: string
      exchanges: Array<{ url: string; protocol: string; purpose: string; requestBody: string; responseBody: string; status: number }>
    }
    assert.equal(document.kind, 'antseed-reference-exchanges')
    assert.equal(exchanges.exchangeCount, document.exchanges.length)
    // Thinking discovery is recorded too: for the target every setting in the order up to `bare` (no prefill on
    // Anthropic Messages), as none reports a reasoning count; for the contrast the one it accepts.
    const discovery = document.exchanges.filter((exchange) => exchange.purpose === 'thinking-discovery')
    assert.deepEqual(discovery.map((exchange) => exchange.protocol).sort(), [
      'anthropic-messages', 'anthropic-messages', 'anthropic-messages', 'anthropic-messages', 'anthropic-messages', 'openai-chat-completions',
    ])
    assert.equal(exchanges.exchangeCount, requests.length + discovery.length)
    assert.equal(raw.toString('utf8').includes('secret'), false)
    const anthropicExchange = document.exchanges.find((exchange) => exchange.protocol === 'anthropic-messages'
      && exchange.purpose !== 'thinking-discovery')!
    assert.equal(JSON.parse(anthropicExchange.requestBody).model, 'claude-test-native')
    assert.equal(JSON.parse(anthropicExchange.responseBody).stop_reason, 'end_turn')

    const appended = await appendModelReferenceToBank({
      banksDir, model: MODEL, epoch: '7', reference: built.reference, cost: built.cost, exchanges,
    })
    await built.finalize()
    await assert.rejects(readFile(join(directory, '.checkpoints', `${MODEL}.exchanges.jsonl`)), { code: 'ENOENT' })
    const bank = JSON.parse(await readFile(appended.path, 'utf8')) as {
      referenceExchanges: Array<{ path: string; sha256: string; upstream: unknown }>
    }
    assert.equal(bank.referenceExchanges.length, 1)
    assert.equal(bank.referenceExchanges[0]!.sha256, exchanges.sha256)
    assert.deepEqual(bank.referenceExchanges[0]!.upstream, upstream)
    const stored = await readFile(join(dirname(appended.path), bank.referenceExchanges[0]!.path))
    assert.equal(stored.equals(raw), true)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('the default reference endpoint records OpenRouter-style upstream provenance', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-default-upstream-'))
  const value = config()
  value.referenceEndpoint!.baseUrl = 'https://openrouter.ai/api/v1'
  value.models![MODEL]!.referenceProvider = { order: ['Provider A'] }
  const fetchFn: typeof fetch = async (url, init) => {
    // OpenRouter still lists the pinned provider, by its name.
    if (String(url).endsWith('/endpoints')) return Response.json({ data: { endpoints: [{ tag: 'provider-a', provider_name: 'Provider A' }] } })
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    const content = successfulContent(body.model, body.messages.at(-1)?.content ?? '')
    return new Response(JSON.stringify({
      provider: 'Provider A',
      choices: [{ message: { content } }],
      usage: { prompt_tokens: 100, completion_tokens: 20 },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    const built = await buildModelReference({ model: MODEL, referencesDir: directory, config: value, fetchFn })
    assert.equal(built.reference.provenance?.sourceId, 'test-source')
    assert.deepEqual(built.reference.provenance?.upstream, {
      name: 'referenceEndpoint',
      type: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'upstream-test',
      protocol: 'openai-chat-completions',
      request: { overrides: { reasoning: { effort: 'none' } }, omissions: [] },
      providerPin: ['Provider A'],
    })
    await built.finalize()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('question writing that runs out of tokens retries with a little thinking; asking keeps the recorded setting', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-candidate-writing-'))
  const value = config()
  value.referenceEndpoint!.baseUrl = 'https://openrouter.ai/api/v1'
  const writingRequests: Array<Record<string, unknown>> = []
  const otherRequests: Array<Record<string, unknown>> = []
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown> & { model: string; messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    if (!prompt.startsWith('Generate ')) {
      otherRequests.push(body)
      return response(successfulContent(body.model, prompt))
    }
    writingRequests.push(body)
    // Like Kimi K3.1 Pro: with thinking off it thinks out loud until max_tokens and gives no list.
    if ((body.reasoning as { effort?: string } | undefined)?.effort !== 'minimal') {
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'I need generate exactly 20 facts. Should output only list. No bullets? Each line' }, finish_reason: 'length' }],
        usage: { prompt_tokens: 100, completion_tokens: 6000, completion_tokens_details: { reasoning_tokens: 0 } },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: generatedCandidates(prompt) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 1500, completion_tokens_details: { reasoning_tokens: 1000 } },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    const built = await buildModelReference({ model: MODEL, referencesDir: directory, config: value, fetchFn })
    // Only question writing used the fallback; every other request kept thinking off.
    assert.ok(writingRequests.some((body) => (body.reasoning as { effort?: string } | undefined)?.effort === 'minimal'))
    for (const body of otherRequests) assert.deepEqual(body.reasoning, { effort: 'none' })
    // The fallback replaces the thinking setting instead of adding a second one.
    for (const body of writingRequests) assert.equal('reasoning_effort' in body, false)
    // Only the three trial batches used the recorded setting; once they rambled, new batches
    // went straight to the fallback.
    const rambling = writingRequests.filter((body) => (body.reasoning as { effort?: string }).effort === 'none').length
    assert.equal(rambling, 3)
    const params = built.reference.generator.params as Record<string, unknown>
    assert.deepEqual(params.referenceEndpointRequest, {
      reasoningStrategy: 'reasoning-effort-none',
      requestOverrides: { reasoning: { effort: 'none' } },
      requestOmissions: [],
    })
    const writing = params.candidateWriting as Record<string, unknown>
    assert.equal(writing.fallbackStrategy, 'reasoning-effort-minimal')
    assert.equal(writing.ramblingAnswers, 3)
    assert.equal(writing.retriedBatches, 3)
    assert.ok((writing.directBatches as number) > 0)
    await built.finalize()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

/**
 * A model like GLM 5.3 on its maker's endpoint (November 2026): no setting turns its thinking off (each still reports
 * reasoning tokens, so the route is recorded 'bare'), and asked for a long list with thinking on it thinks until
 * max_tokens and returns no text at all. With `reasoning.effort: "minimal"` it thinks a little and writes the list.
 */
function thinkingModelFetch(input: { writingWithMinimal: 'list' | 'empty'; writing: Array<Record<string, unknown>>; other: Array<Record<string, unknown>> }): typeof fetch {
  return async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown> & { model: string; messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    const effort = (body.reasoning as { effort?: string } | undefined)?.effort
    const reply = (content: string | null, finishReason: string, completion: number, reasoning: number) => new Response(JSON.stringify({
      choices: [{ message: { content }, finish_reason: finishReason }],
      usage: { prompt_tokens: 100, completion_tokens: completion, completion_tokens_details: { reasoning_tokens: reasoning } },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
    // Every way of turning thinking off is accepted and ignored: it always reports some reasoning, so the route is 'bare'.
    if (body.messages.some((message) => String(message.content).includes(DISCOVERY_MARKER))) return reply(DISCOVERY_ANSWERS, 'stop', 300, 200)
    if (!prompt.startsWith('Generate ')) {
      input.other.push(body)
      return reply(successfulContent(body.model, prompt), 'stop', 300, 200)
    }
    input.writing.push(body)
    if (effort === 'minimal' && input.writingWithMinimal === 'list') return reply(generatedCandidates(prompt), 'stop', 1500, 800)
    // Thinking fills whatever limit the batch asked for.
    const limit = typeof body.max_tokens === 'number' ? body.max_tokens : 6000
    return reply(null, 'length', limit, limit)
  }
}

test('a model that thinks until no text is left writes its questions with a little thinking; asking keeps its recorded setting', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-candidate-bare-'))
  const value = config()
  value.referenceEndpoint!.baseUrl = 'https://openrouter.ai/api/v1'
  const writing: Array<Record<string, unknown>> = []
  const other: Array<Record<string, unknown>> = []
  try {
    const logs: string[] = []
    // The real thinking discovery, against the model's own answers (not the stub the other tests use).
    const built = await buildModelReferenceWithoutDiscoveryStub({ model: MODEL, referencesDir: directory, config: value, fetchFn: thinkingModelFetch({ writingWithMinimal: 'list', writing, other }), log: (line) => logs.push(line) })
    const params = built.reference.generator.params as Record<string, unknown>
    assert.equal((params.referenceEndpointRequest as { reasoningStrategy: string }).reasoningStrategy, 'bare', logs.filter((line) => line.includes('thinking')).join('\n'))
    // Asking (stability, contrasts, self-test) keeps the recorded setting: no thinking setting at all.
    assert.ok(other.length > 0)
    for (const body of other.filter((entry) => entry.model === 'upstream-test')) assert.equal('reasoning' in body || 'reasoning_effort' in body, false)
    // Writing: the three trial batches with the recorded setting ran out; every later batch went straight to the fallback.
    assert.equal(writing.filter((body) => !('reasoning' in body)).length, 3)
    const fallback = params.candidateWriting as Record<string, unknown>
    assert.equal(fallback.fallbackStrategy, 'reasoning-effort-minimal')
    assert.equal(fallback.ramblingAnswers, 3)
    assert.ok((fallback.recoveredBatches as number) > 0)
    assert.ok(built.reference.probes.length > 0)
    await built.finalize()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a generation round in which no question-writing batch gives a list stops the build, without asking another round', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-candidate-empty-'))
  const value = config()
  value.referenceEndpoint!.baseUrl = 'https://openrouter.ai/api/v1'
  const writing: Array<Record<string, unknown>> = []
  const other: Array<Record<string, unknown>> = []
  try {
    await assert.rejects(
      buildModelReferenceWithoutDiscoveryStub({ model: MODEL, referencesDir: directory, config: value, fetchFn: thinkingModelFetch({ writingWithMinimal: 'empty', writing, other }) }),
      /question writing gave no list in any of the \d+ batches of generation round 1; stopping the build after this round \(collected 0\/\d+ probes\)/,
    )
    assert.ok(writing.length > 0)
    assert.equal(writing.some((body) => /generation round 2/.test((body.messages as Array<{ content: string }>).at(-1)!.content)), false, 'round 2 was never asked')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a model no setting turns thinking off for is asked with the setting that thinks least, and the build asks and writes with it', async () => {
  // GLM 5.3 on its maker's endpoint (November 2026): every setting still thinks, 'minimal' least (70 tokens on the test
  // questions, 'bare' 295). With nothing it thinks through the whole limit of a real batch and answers none.
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-least-reasoning-'))
  const value = config()
  value.referenceEndpoint!.baseUrl = 'https://openrouter.ai/api/v1'
  const thinking: Record<string, number> = { minimal: 70 }
  const asked: Array<Record<string, unknown>> = []
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown> & { model: string; max_tokens?: number; messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    const effort = (body.reasoning as { effort?: string } | undefined)?.effort
    const reply = (content: string | null, finishReason: string, completion: number, reasoning: number) => new Response(JSON.stringify({
      choices: [{ message: { content }, finish_reason: finishReason }],
      usage: { prompt_tokens: 100, completion_tokens: completion, completion_tokens_details: { reasoning_tokens: reasoning } },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
    if (body.messages.some((message) => String(message.content).includes(DISCOVERY_MARKER))) {
      if (effort === 'none') return response('reasoning effort none is not supported', 400)
      return reply(DISCOVERY_ANSWERS, 'stop', 400, thinking[effort ?? ''] ?? (body.thinking || body.enable_thinking === false ? 200 : 295))
    }
    asked.push(body)
    if (effort !== 'minimal') return reply(null, 'length', body.max_tokens ?? 1600, (body.max_tokens ?? 1600) - 1)
    return reply(successfulContent(body.model, prompt), 'stop', 300, 70)
  }
  try {
    const logs: string[] = []
    const built = await buildModelReferenceWithoutDiscoveryStub({ model: MODEL, referencesDir: directory, config: value, fetchFn, log: (line) => logs.push(line) })
    const params = built.reference.generator.params as Record<string, unknown>
    assert.deepEqual(params.referenceEndpointRequest, {
      reasoningStrategy: 'reasoning-effort-minimal', requestOverrides: { reasoning: { effort: 'minimal' } }, requestOmissions: [],
    }, logs.filter((line) => line.includes('thinking')).join('\n'))
    assert.ok(logs.some((line) => line.includes("'reasoning-effort-minimal' thought least (reasoning_tokens=70, against 295 with 'bare')")))
    // Every ask of the target (questions written, stability, self-test) went with 'minimal', so every one was answered.
    const target = asked.filter((body) => body.model === 'upstream-test')
    assert.ok(target.length > 0)
    for (const body of target) assert.deepEqual(body.reasoning, { effort: 'minimal' })
    assert.ok(built.reference.probes.length > 0)
    await built.finalize()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a model no setting turns thinking off for writes its questions with room to think, and asks with the usual limits', async () => {
  // Gemini 4 Neon on OpenRouter (dry run 5): every setting accepted but ignored, and a writing batch thinks through all
  // 6000 tokens and returns no text, every batch of a round; the build stopped. Room to think brings the list back.
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-thinking-writing-'))
  const value = config()
  value.referenceEndpoint!.baseUrl = 'https://openrouter.ai/api/v1'
  const writing: Array<{ max_tokens?: number }> = []
  const asked: Array<{ model: string; max_tokens?: number }> = []
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown> & { model: string; max_tokens?: number; messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    const effort = (body.reasoning as { effort?: string } | undefined)?.effort
    const reply = (content: string | null, finishReason: string, completion: number, reasoning: number) => new Response(JSON.stringify({
      choices: [{ message: { content }, finish_reason: finishReason }],
      usage: { prompt_tokens: 100, completion_tokens: completion, completion_tokens_details: { reasoning_tokens: reasoning } },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
    if (body.messages.some((message) => String(message.content).includes(DISCOVERY_MARKER))) {
      if (effort === 'none') return response('reasoning effort none is not supported', 400)
      return reply(DISCOVERY_ANSWERS, 'stop', 900, effort === 'minimal' ? 536 : body.thinking ? 496 : 605)
    }
    if (prompt.startsWith('Generate ')) {
      writing.push(body)
      const limit = body.max_tokens ?? 0
      if (limit < 9000) return reply(null, 'length', limit, limit)
      return reply(successfulContent(body.model, prompt), 'stop', 11_000, 9000)
    }
    asked.push(body)
    return reply(successfulContent(body.model, prompt), 'stop', 600, 500)
  }
  try {
    const logs: string[] = []
    const built = await buildModelReferenceWithoutDiscoveryStub({ model: MODEL, referencesDir: directory, config: value, fetchFn, log: (line) => logs.push(line) })
    const params = built.reference.generator.params as Record<string, unknown>
    assert.equal((params.referenceEndpointRequest as { reasoningStrategy: string }).reasoningStrategy, 'disable-thinking', logs.join('\n'))
    assert.ok(writing.length > 0)
    for (const body of writing) assert.equal(body.max_tokens, 16000)
    // Asking keeps its own limit: the bank's query profile and every measured request are unchanged.
    assert.equal(built.reference.queryProfile.maxTokensPerRequest, 1600)
    for (const body of asked.filter((entry) => entry.model === 'upstream-test')) assert.ok((body.max_tokens ?? 0) <= 1600)
    assert.equal((params.candidateWriting as { maxTokens?: number }).maxTokens, 16000)
    assert.ok(logs.some((line) => line.includes('question writing asks for up to 16000 tokens')))
    assert.ok(built.reference.probes.length > 0)
    await built.finalize()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('question writing is unchanged for models that write clean lists', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-candidate-clean-'))
  const value = config()
  value.referenceEndpoint!.baseUrl = 'https://openrouter.ai/api/v1'
  const writingBodies: string[] = []
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    if (prompt.startsWith('Generate ')) writingBodies.push(String(init?.body))
    return response(successfulContent(body.model, prompt))
  }
  try {
    const built = await buildModelReference({ model: MODEL, referencesDir: directory, config: value, fetchFn })
    assert.ok(writingBodies.length > 0)
    for (const raw of writingBodies) {
      const body = JSON.parse(raw) as Record<string, unknown>
      assert.deepEqual(body.reasoning, { effort: 'none' })
      assert.equal(body.temperature, 0.7)
      assert.equal(body.max_tokens, 6000)
    }
    assert.equal('candidateWriting' in built.reference.generator.params, false)
    await built.finalize()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a refused question-writing fallback keeps the recorded setting and the build goes on', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-candidate-refused-'))
  const value = config()
  value.referenceEndpoint!.baseUrl = 'https://openrouter.ai/api/v1'
  let refused = 0
  let calls = 0
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown> & { model: string; messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    if (prompt.startsWith('Generate ')) {
      if ((body.reasoning as { effort?: string }).effort === 'minimal') {
        refused += 1
        return response('reasoning effort minimal is not supported', 400)
      }
      calls += 1
      // The first answer rambles; later ones are clean lists.
      if (calls === 1) {
        return new Response(JSON.stringify({
          choices: [{ message: { content: 'Thinking out loud' }, finish_reason: 'length' }],
          usage: { prompt_tokens: 100, completion_tokens: 6000 },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
    }
    return response(successfulContent(body.model, prompt))
  }
  try {
    const built = await buildModelReference({ model: MODEL, referencesDir: directory, config: value, fetchFn })
    assert.equal(refused, 1)
    const writing = built.reference.generator.params.candidateWriting as Record<string, unknown>
    assert.equal(writing.fallbackRefused, 'HTTP 400')
    await built.finalize()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('reference build routes only target requests through a pinned Antseed peer', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-route-'))
  const requests: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = []
  const value = config()
  value.referenceEndpoint!.apiKey = 'openrouter-secret'
  value.models![MODEL]!.referenceRoute = {
    type: 'antseed',
    service: 'fable-5-coding-only',
    peerId: '12'.repeat(20),
    pricing: { inputUsdPerMillion: 0.45, outputUsdPerMillion: 1.15 },
  }
  const fetchFn: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown> & {
      model: string
      messages: Array<{ content: string }>
    }
    requests.push({
      url: String(url),
      headers: init?.headers as Record<string, string>,
      body,
    })
    const prompt = body.messages.at(-1)?.content ?? ''
    const logicalModel = body.model === 'fable-5-coding-only' ? 'upstream-test' : body.model
    return response(successfulContent(logicalModel, prompt))
  }
  try {
    const built = await buildModelReference({
      model: MODEL,
      referencesDir: directory,
      config: value,
      buyerProxyPort: 8377,
      fetchFn,
    })
    const targetRequests = requests.filter((request) => request.body.model === 'fable-5-coding-only')
    const contrastRequests = requests.filter((request) => request.body.model === 'contrast-test')
    assert.equal(targetRequests.length > 0, true)
    assert.equal(contrastRequests.length > 0, true)
    assert.equal(targetRequests.every((request) => request.url === 'http://127.0.0.1:8377/v1/chat/completions'), true)
    assert.equal(targetRequests.every((request) => request.headers['x-antseed-pin-peer'] === '12'.repeat(20)), true)
    assert.equal(targetRequests.every((request) => request.headers.authorization === undefined), true)
    assert.equal(targetRequests.every((request) => request.body.reasoning === undefined && request.body.reasoning_effort === undefined), true)
    assert.equal(targetRequests.every((request) => request.body.temperature === undefined && request.body.top_p === undefined), true)
    assert.equal(contrastRequests.every((request) => (
      request.url === `${value.referenceEndpoint!.baseUrl}/chat/completions`
    )), true)
    assert.equal(contrastRequests.every((request) => request.headers.authorization === 'Bearer openrouter-secret'), true)
    assert.equal(contrastRequests.every((request) => request.headers['x-antseed-pin-peer'] === undefined), true)
    // Contrast requests keep temperature; nothing sends top_p any more.
    assert.equal(contrastRequests.every((request) => request.body.temperature !== undefined && request.body.top_p === undefined), true)
    assert.equal(built.reference.queryProfile.upstreamModel, 'fable-5-coding-only')
    assert.equal(built.reference.queryProfile.requestOmissions, undefined)
    assert.deepEqual(built.reference.generator.params.referenceEndpointRequest, {
      reasoningStrategy: 'bare',
      requestOverrides: {},
      requestOmissions: ['temperature', 'top_p'],
    })
    assert.equal(built.reference.provenance?.sourceId, `test-source:antseed:${'12'.repeat(20)}:fable-5-coding-only`)
    assert.equal(built.cost.models.find((entry) => entry.model === 'upstream-test')?.inputUsdPerMillion, 0.45)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('an antseed entry in verifier.upstreams routes target requests to that pinned seller', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-upstream-peer-'))
  const peerId = '34'.repeat(20)
  const value = config({ upstreams: { 'trusted-seller': { type: 'antseed', peerId } } })
  value.models![MODEL]!.upstream = {
    name: 'trusted-seller',
    model: 'seller-service',
    pricing: { inputUsdPerMillion: 0.5, outputUsdPerMillion: 1.5 },
  }
  const requests: Array<{ url: string; headers: Record<string, string>; model: string }> = []
  const fetchFn: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    requests.push({ url: String(url), headers: init?.headers as Record<string, string>, model: body.model })
    const logicalModel = body.model === 'seller-service' ? 'upstream-test' : body.model
    return response(successfulContent(logicalModel, body.messages.at(-1)?.content ?? ''))
  }
  try {
    const built = await buildModelReference({
      model: MODEL, referencesDir: directory, config: value, buyerProxyPort: 8377, fetchFn,
    })
    const target = requests.filter((request) => request.model === 'seller-service')
    assert.equal(target.length > 0, true)
    assert.equal(target.every((request) => request.url === 'http://127.0.0.1:8377/v1/chat/completions'
      && request.headers['x-antseed-pin-peer'] === peerId), true)
    assert.equal(built.reference.provenance?.sourceId, `test-source:antseed:${peerId}:seller-service`)
    assert.deepEqual(built.reference.provenance?.upstream, {
      name: 'trusted-seller',
      type: 'antseed',
      baseUrl: 'http://127.0.0.1:8377/v1',
      model: 'seller-service',
      protocol: 'openai-chat-completions',
      request: { overrides: {}, omissions: ['temperature', 'top_p'] },
      providerPin: null,
      peerId,
    })
    assert.equal(built.cost.models.find((entry) => entry.model === 'upstream-test')?.inputUsdPerMillion, 0.5)
    await built.finalize()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

const sellerContent = (prompt: string): string => successfulContent('upstream-test', prompt)
/** Requests to the local buyer proxy reach it; `referenceEndpoint` is a stand-in. */
const buyerOrEndpoint: typeof fetch = async (url, init) => String(url).startsWith('http://127.0.0.1:') ? fetch(url, init) : answerThinkingDiscovery(async (_url, sent) => {
  const body = JSON.parse(String(sent?.body)) as { model: string; messages: Array<{ content: string }> }
  return response(successfulContent(body.model, body.messages.at(-1)?.content ?? ''))
})!(url, init)

test('a question set is built on an attested seller, and every one of its answers names its attestation', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-attested-'))
  const value = config({ upstreams: { attested: { type: 'antseed', requireTee: true } } })
  value.models![MODEL]!.upstream = { name: 'attested', model: TEE_SERVICE, pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } }
  const nonce = '9'.repeat(64)
  const buyer = await startTeeBuyer(context, attestedVerdict('upstream-test', nonce), sellerContent)
  try {
    const built = await buildModelReferenceWithoutDiscoveryStub({
      model: MODEL, referencesDir: directory, config: value, buyerProxyPort: buyer.port, buyerDataDir: buyer.dataDir, fetchFn: buyerOrEndpoint,
    })
    assert.equal(built.reference.provenance?.sourceId, `test-source:antseed-tee:https://api.venice.ai/v1/chat/completions:upstream-test`)
    assert.ok(buyer.asked.length > 0)
    const { exchanges } = JSON.parse(await readFile(built.exchanges!.path, 'utf8')) as { exchanges: Array<{ url: string; attestation?: string }> }
    const attested = exchanges.filter((exchange) => exchange.url.startsWith('http://127.0.0.1:'))
    assert.ok(attested.length > 0 && attested.every((exchange) => exchange.attestation === nonce))
    assert.ok(exchanges.filter((exchange) => !attested.includes(exchange)).every((exchange) => exchange.attestation === undefined))
    await assert.rejects(buildModelReferenceWithoutDiscoveryStub({
      model: MODEL, referencesDir: directory, config: value, buyerProxyPort: buyer.port, fetchFn: buyerOrEndpoint,
    }), /needs the data directory of the buyer proxy/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

const CONTRAST = 'contrast-test'
/** A buyer whose attested seller also serves the contrast model, and a build on it that counts what `referenceEndpoint` is asked. */
async function contrastBuild(context: TestContext, options: {
  answer?: (prompt: string, model: string, body: Record<string, unknown>) => SellerReply | Promise<SellerReply> | undefined
  verdict?: VerifyResult
  others?: NonNullable<Parameters<typeof startTeeBuyer>[3]>['others']
  config?: Partial<VerifierCLIConfig>
  /** A reply of `referenceEndpoint` other than its usual one. */
  endpointAnswer?: (body: string) => Response | undefined
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-attested-contrast-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const services = { [TEE_SERVICE]: { upstreamModel: 'upstream-test' }, [CONTRAST]: { upstreamModel: CONTRAST } }
  const buyer = await startTeeBuyer(context, options.verdict ?? attestedVerdict('upstream-test', '7'.repeat(64), { provider: { services } }), (prompt, _maxTokens, model, body) =>
    options.answer?.(prompt, model, body) ?? (prompt.includes(DISCOVERY_MARKER) ? DISCOVERY_ANSWERS : successfulContent(model === CONTRAST ? CONTRAST : 'upstream-test', prompt)),
  { services: [CONTRAST], ...(options.others ? { others: options.others } : {}) })
  const value = config({ upstreams: { attested: { type: 'antseed', requireTee: true } }, ...options.config })
  value.models![MODEL]!.upstream = { name: 'attested', model: TEE_SERVICE, pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } }
  const endpointAsked: Array<{ model: string; max_tokens?: number }> = []
  const logs: string[] = []
  const endpoint = answerThinkingDiscovery(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    return response(successfulContent(body.model, body.messages.at(-1)?.content ?? ''))
  })!
  /** How the build reaches the buyer. */
  const local = { fetchFn: fetch }
  return {
    directory, buyer, endpointAsked, logs, services, local, config: value,
    /** Every question sent, to either source. */
    questions: () => [...buyer.asked.map(({ body }) => body), ...endpointAsked].map((body) => questionOf(JSON.stringify(body))),
    askedOnSeller: (model: string) => buyer.asked.filter(({ body }) => body.model === model).length,
    build: (more: Partial<Parameters<typeof buildModelReference>[0]> = {}) => buildModelReferenceWithoutDiscoveryStub({
      model: MODEL, referencesDir: directory, config: value, buyerProxyPort: buyer.port, buyerDataDir: buyer.dataDir, log: (line) => logs.push(line),
      fetchFn: async (url, init) => {
        if (String(url).startsWith('http://127.0.0.1:')) return local.fetchFn(url, init)
        endpointAsked.push(JSON.parse(String(init?.body)) as { model: string; max_tokens?: number })
        return options.endpointAnswer?.(String(init?.body)) ?? endpoint(url, init)
      },
      ...more,
    }),
  }
}
const VENICE_CONTRAST = { [CONTRAST]: { protocol: 'openai-chat-completions', endpoint: 'https://api.venice.ai/v1/chat/completions', model: CONTRAST } }

test('contrast models are asked on an attested seller too, with their own thinking setting, and more questions of the bank as well', async (context) => {
  const h = await contrastBuild(context)
  const built = await h.build()
  assert.deepEqual(h.endpointAsked, [], 'referenceEndpoint is asked nothing')
  assert.ok(h.askedOnSeller(CONTRAST) > 0 && h.askedOnSeller(TEE_SERVICE) > 0)
  assert.ok(h.buyer.asked.every(({ body }) => body.model !== CONTRAST || body.temperature === 0), 'a contrast answers once, so at temperature 0')
  assert.deepEqual(built.reference.generator.params.attestedContrasts, VENICE_CONTRAST)
  assert.ok((built.reference.generator.params.thinkingDiscovery as { contrasts: Record<string, unknown> }).contrasts[CONTRAST])
  assert.equal(built.reference.contrasts[0]!.model, CONTRAST)
  const { exchanges } = JSON.parse(await readFile(built.exchanges!.path, 'utf8')) as { exchanges: Array<{ model: string; attestation?: string }> }
  assert.ok(exchanges.some(({ model }) => model === CONTRAST) && exchanges.every(({ attestation }) => attestation === '7'.repeat(64)))

  const banksDir = join(h.directory, 'banks')
  await appendModelReferenceToBank({ banksDir, model: MODEL, epoch: '7', reference: built.reference, cost: built.cost })
  const settingsReference = await loadBankEnrollmentReference(banksDir, MODEL, '7')
  const before = h.askedOnSeller(CONTRAST)
  await h.build({ referencesDir: join(h.directory, 'more'), settingsReference })
  assert.ok(h.askedOnSeller(CONTRAST) > before)
  assert.deepEqual(h.endpointAsked, [])

  // The seller stops offering the contrast: the bank still grows, and the model gets room to think at the other source.
  h.buyer.restart(attestedVerdict('upstream-test', '8'.repeat(64)))
  await h.build({ referencesDir: join(h.directory, 'elsewhere'), settingsReference })
  assert.ok(h.endpointAsked.length > 0 && h.endpointAsked.every(({ model, max_tokens: limit }) => model === CONTRAST && limit! > 1600))
})

test('an attested seller gets each enrollment question at the temperatures the question records', async (context) => {
  const h = await contrastBuild(context)
  const { reference } = await h.build()
  assert.ok(reference.probes.length > 0)
  for (const { template, enrollmentEvidence } of reference.probes) {
    const received = h.buyer.asked
      .filter(({ body }) => body.model === TEE_SERVICE && !body.messages.at(-1)!.content.startsWith('Generate ') && body.messages.at(-1)!.content.includes(template))
      .map(({ body }) => body.temperature)
    // The three stability passes run side by side, and before the layout filter and the self-test, which ask at 0.
    assert.deepEqual(received.slice(0, 3).sort(), [0, 0.7, 0.7], template)
    assert.deepEqual((enrollmentEvidence as { temperatures?: number[] } | undefined)?.temperatures, [0, 0.7, 0.7])
    assert.ok(received.slice(3).every((temperature) => temperature === 0))
  }
})

test('an attested upstream that refuses the enrollment temperatures enrolls no question', async (context) => {
  const h = await contrastBuild(context, { answer: (_prompt, model, body) => model === TEE_SERVICE && 'temperature' in body ? { statusCode: 400 } : undefined })
  const built = await h.build()
  const { exchanges } = JSON.parse(await readFile(built.exchanges!.path, 'utf8')) as { exchanges: Array<{ model: string; attestation?: string }> }
  const target = exchanges.filter(({ model }) => model !== CONTRAST)
  assert.ok(target.length > 0 && target.every(({ attestation }) => attestation === undefined))
  assert.ok(h.endpointAsked.some(({ model }) => model === 'upstream-test'))
})

test('an upstream that refuses a thinking setting with 422 is tried with the next one, and its seller is not dropped', async (context) => {
  const h = await contrastBuild(context, { answer: (_prompt, model, body) => model === CONTRAST && 'reasoning' in body ? { statusCode: 422 } : undefined })
  await assert.rejects(h.build({ maxNewRequests: HALFWAY }), /request budget exhausted for this run/)
  assert.match(h.logs.join('\n'), /thinking suppression for contrast-test: 'bare' works/)
  assert.deepEqual(h.endpointAsked, [])
})

test('a contrast model stays at referenceEndpoint when no attested seller qualifies for it, or only for too high a price', async (context) => {
  for (const [what, prepare, reason] of [
    ['it is served as another model', (h: Awaited<ReturnType<typeof contrastBuild>>) => h.buyer.restart(attestedVerdict('upstream-test', '6'.repeat(64), { provider: { services: { ...h.services, [CONTRAST]: { upstreamModel: 'another' } } } })), /as another, not contrast-test/],
    ['its upstream is not trusted', (h: Awaited<ReturnType<typeof contrastBuild>>) => {
      const verdict = attestedVerdict('upstream-test', '5'.repeat(64))
      const sellerConfig = verdict.metadata!['sellerConfig'] as { configJson: string }
      const { providers } = (JSON.parse(sellerConfig.configJson) as { seller: { providers: Record<string, unknown> } }).seller
      const baseUrl = 'https://upstream.example'
      const second = { plugin: 'openai', baseUrl, endpoint: chatEndpoint(baseUrl), services: { [CONTRAST]: {} } }
      h.buyer.restart({ ...verdict, metadata: { sellerConfig: { ...sellerConfig, configJson: JSON.stringify({ seller: { providers: { ...providers, second } } }) } } })
    }, /not a trusted reference upstream/],
    ['it costs too much', (h: Awaited<ReturnType<typeof contrastBuild>>) => h.buyer.reprice({ inputUsdPerMillion: 20, outputUsdPerMillion: 20 }, { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }), /none offers contrast-test for at most \$3\/\$15/],
  ] as const) {
    const h = await contrastBuild(context)
    prepare(h)
    const built = await h.build()
    assert.equal(h.askedOnSeller(CONTRAST), 0, what)
    assert.ok(h.endpointAsked.length > 0 && h.endpointAsked.every(({ model }) => model === CONTRAST), what)
    assert.equal('attestedContrasts' in built.reference.generator.params, false, what)
    assert.match(h.logs.join('\n'), reason)
  }
})

test('a contrast model goes on at referenceEndpoint when its attested seller fails, and the audited model stays on its own', async (context) => {
  for (const [fails, answersFirst] of [['at once', 0], ['after its first questions', 2]] as const) {
    let answered = 0
    const h = await contrastBuild(context, { answer: (prompt, model) => {
      if (model !== CONTRAST || (answersFirst > 0 && prompt.includes(DISCOVERY_MARKER))) return undefined
      return (answered += 1) > answersFirst ? { statusCode: 503 } : undefined
    } })
    const built = await h.build()
    assert.ok(h.endpointAsked.length > 0 && h.endpointAsked.every(({ model }) => model === CONTRAST))
    assert.equal('attestedContrasts' in built.reference.generator.params, false)
    assert.equal(built.reference.provenance?.sourceId, 'test-source:antseed-tee:https://api.venice.ai/v1/chat/completions:upstream-test')
    assert.ok(answered > answersFirst && answered < answersFirst + 10, `a seller that fails ${fails} is not asked on and on`)
    assert.deepEqual(built.answeredContrastModelsByProbeId?.get(built.reference.probes[0]!.id), [CONTRAST], 'no question is lost')
  }
})

test('a build goes on from its checkpoint when a contrast model\'s source changed since', async (context) => {
  const h = await contrastBuild(context)
  await assert.rejects(h.build({ maxNewRequests: 40 }), /request budget exhausted for this run/)
  const paid = h.askedOnSeller(TEE_SERVICE)
  assert.ok(paid > 0 && h.askedOnSeller(CONTRAST) > 0)
  h.buyer.reprice({ inputUsdPerMillion: 20, outputUsdPerMillion: 20 }, { inputUsdPerMillion: 1, outputUsdPerMillion: 2 })
  h.logs.length = 0
  const built = await h.build()
  assert.match(h.logs.join('\n'), /continu\w+ from (the|its) checkpoint/)
  await assertAllPaidFor(h, built.cost)
  assert.ok(h.endpointAsked.length > 0)
  const questions = h.buyer.asked.filter(({ body }) => body.model === TEE_SERVICE).map(({ body }) => JSON.stringify(body))
  assert.equal(questions.slice(paid).includes(questions[0]!), false, 'a paid answer of the audited model is not bought again')
})

/** New requests of a run that stops in the middle of the contrast model's answers. */
const HALFWAY = 84
/** A seller of the contrast model that fails while `failing`, also its thinking checks when `failsChecks`, and what it was asked then. */
function failingContrast({ failsChecks }: { failsChecks: boolean }) {
  const state = { failing: true, failed: 0 }
  return { state, answer: (_prompt: string, model: string, body: Record<string, unknown>): SellerReply | undefined => {
    if (!state.failing || model !== CONTRAST || (!failsChecks && JSON.stringify(body).includes(DISCOVERY_MARKER))) return undefined
    state.failed += 1
    return { statusCode: 503 }
  } }
}

for (const [what, failsChecks, isBack] of [
  ['failed during the build and is back', false, true],
  ['failed during the build and still fails', false, false],
  ['failed its thinking checks and is back', true, true],
  ['failed its thinking checks and still fails', true, false],
  ['did not qualify at first and does now', null, true],
] as const) {
  test(`a resumed build keeps a contrast model at referenceEndpoint whose seller ${what}, and buys no answer twice`, async (context) => {
    const { state, answer } = failingContrast({ failsChecks: failsChecks === true })
    if (failsChecks === null) state.failing = false
    // `referenceEndpoint` refuses the first thinking setting for a while: a setting found once is kept too.
    let refused = 0
    const h = await contrastBuild(context, { answer, endpointAnswer: (body) => {
      if (!body.includes(DISCOVERY_MARKER) || refused > 0) return undefined
      refused += 1
      return new Response('{"error":{"message":"not supported"}}', { status: 400 })
    } })
    if (failsChecks === null) h.buyer.reprice(TOO_DEAR, FAIR)
    await assert.rejects(h.build({ maxNewRequests: HALFWAY }), /request budget exhausted for this run/)
    const isCheck = (body: unknown) => JSON.stringify(body).includes(DISCOVERY_MARKER)
    assert.ok(h.endpointAsked.some((body) => !isCheck(body)), 'referenceEndpoint answered a contrast batch')
    const onSeller = h.askedOnSeller(CONTRAST)
    const before = h.endpointAsked.length
    state.failing = !isBack
    if (failsChecks === null) h.buyer.reprice(FAIR)

    const built = await h.build()
    assert.equal(h.askedOnSeller(CONTRAST), onSeller, 'the seller is asked nothing more')
    assert.ok(h.endpointAsked.length > before, 'the rest is asked at referenceEndpoint')
    assert.equal(h.endpointAsked.slice(before).some(isCheck), false, 'no thinking check is made again')
    const asked = h.endpointAsked.map((body) => JSON.stringify(body))
    assert.equal(new Set(asked).size, asked.length, 'no question is asked there twice')
    assert.equal(built.cost.requestCount, h.questions().length - state.failed - refused)
    const { contrasts } = built.reference.generator.params.thinkingDiscovery as { contrasts: Record<string, { strategy: string }> }
    assert.equal(contrasts[CONTRAST]!.strategy === 'bare-expanded', failsChecks === false)
    assert.equal('attestedContrasts' in built.reference.generator.params, false)
  })
}

test('the paid thinking checks of a contrast model still count when the audited model\'s seller has moved to another upstream', async (context) => {
  const h = await contrastBuild(context)
  await assert.rejects(h.build({ maxNewRequests: 1 }), /request budget exhausted for this run/)
  assert.deepEqual(h.buyer.asked.map(({ body }) => body.model), [CONTRAST])
  // Only the audited model is sent to another endpoint.
  const moved = attestedVerdict('upstream-test', '8'.repeat(64), { provider: { baseUrl: 'https://api.venice.ai/api' } })
  const sellerConfig = moved.metadata!['sellerConfig'] as { configJson: string }
  const { seller } = JSON.parse(sellerConfig.configJson) as { seller: { providers: Record<string, unknown> } }
  const usual = attestedVerdict('upstream-test', '8'.repeat(64), { provider: { services: { [CONTRAST]: h.services[CONTRAST] } } }).metadata!['sellerConfig'] as { configJson: string }
  seller.providers['contrast'] = (JSON.parse(usual.configJson) as { seller: { providers: { main: unknown } } }).seller.providers.main
  sellerConfig.configJson = JSON.stringify({ seller })
  h.buyer.restart(moved)
  const built = await h.build()
  assert.deepEqual(h.endpointAsked, [])
  assert.match(sourceOf(built)[0] as string, /api\.venice\.ai\/api\//)
  const checks = h.buyer.asked.map(({ body }) => JSON.stringify(body)).filter((body) => body.includes(DISCOVERY_MARKER))
  assert.equal(new Set(checks).size, checks.length, 'no check is paid for twice')
  assert.equal(built.cost.requestCount, h.buyer.asked.length)
})

test('a build that stops during the thinking checks of a contrast model does not go back to its failing seller', async (context) => {
  const { state, answer } = failingContrast({ failsChecks: true })
  const h = await contrastBuild(context, { answer })
  await assert.rejects(h.build({ maxNewRequests: 3 }), /request budget exhausted for this run/)
  assert.deepEqual([state.failed, h.endpointAsked.length], [3, 0])
  await h.build()
  assert.equal(state.failed, 3)
})

test('more questions of a bank keep a contrast model at referenceEndpoint in the next run too, and buy no answer twice', async (context) => {
  const { state, answer } = failingContrast({ failsChecks: true })
  state.failing = false
  const h = await contrastBuild(context, { answer })
  const first = await h.build()
  const banksDir = join(h.directory, 'banks')
  await appendModelReferenceToBank({ banksDir, model: MODEL, epoch: '7', reference: first.reference, cost: first.cost })
  const more = { referencesDir: join(h.directory, 'more'), settingsReference: await loadBankEnrollmentReference(banksDir, MODEL, '7') }
  state.failing = true
  await assert.rejects(h.build({ ...more, maxNewRequests: HALFWAY }), /request budget exhausted for this run/)
  const before = h.endpointAsked.length
  assert.ok(before > 0)
  const onSeller = h.askedOnSeller(CONTRAST)
  state.failing = false
  await h.build(more)
  assert.equal(h.askedOnSeller(CONTRAST), onSeller)
  const asked = h.endpointAsked.map((body) => JSON.stringify(body))
  assert.ok(asked.length > before && new Set(asked).size === asked.length)
})

test('a contrast model is looked for on an attested seller again once referenceEndpoint has another address, and what it cost stays counted', async (context) => {
  const h = await contrastBuild(context)
  h.buyer.reprice(TOO_DEAR, FAIR)
  await assert.rejects(h.build({ maxNewRequests: HALFWAY }), /request budget exhausted for this run/)
  const before = h.endpointAsked.length
  assert.ok(before > 0)
  h.buyer.reprice(FAIR)
  h.config.referenceEndpoint!.baseUrl = 'https://moved.reference.test/v1'
  const built = await h.build()
  assert.ok(h.askedOnSeller(CONTRAST) > 0)
  assert.equal(h.endpointAsked.length, before)
  await assertAllPaidFor(h, built.cost)
})

for (const [what, isLost] of [['then fails', false], ['no longer qualifies in the next run', true]] as const) {
  test(`what a contrast model's seller answered before it ${what} is not bought again when the build goes on at referenceEndpoint`, async (context) => {
    let answered = 0
    const h = await contrastBuild(context, { answer: (_prompt, model, body) => {
      if (isLost || model !== CONTRAST || JSON.stringify(body).includes(DISCOVERY_MARKER)) return undefined
      return (answered += 1) > 4 ? { statusCode: 503 } : undefined
    } })
    await assert.rejects(h.build({ maxNewRequests: HALFWAY }), /request budget exhausted for this run/)
    const contrastQuestions = (bodies: unknown[]) => bodies.map((body) => JSON.stringify(body))
      .filter((body) => body.includes(`"${CONTRAST}"`) && !body.includes(DISCOVERY_MARKER)).map(questionOf)
    const onSeller = contrastQuestions(h.buyer.asked.map(({ body }) => body)).slice(0, isLost ? undefined : 4)
    assert.ok(onSeller.length >= 4)
    if (isLost) h.buyer.reprice(TOO_DEAR, FAIR)
    const built = await h.build()
    const atEndpoint = contrastQuestions(h.endpointAsked)
    assert.ok(atEndpoint.length > 0)
    assert.deepEqual(atEndpoint.filter((question) => onSeller.includes(question)), [], 'a question the seller answered is asked nowhere again')
    assert.equal(new Set(atEndpoint).size, atEndpoint.length)
    const { exchanges } = JSON.parse(await readFile(built.exchanges!.path, 'utf8')) as { exchanges: Array<{ model: string; requestBody: string; url: string; attestation?: string }> }
    for (const [questions, isAttested] of [[onSeller, true], [atEndpoint, false]] as const) {
      for (const question of questions) {
        const kept = exchanges.filter(({ model, requestBody }) => model === CONTRAST && questionOf(requestBody) === question)
        assert.deepEqual(kept.map(({ url, attestation }) => [url.startsWith('http://127.0.0.1:'), attestation !== undefined]), [[isAttested, isAttested]], 'each answer names its own source')
      }
    }
    assert.equal(built.cost.requestCount, exchanges.length)
  })
}

/** Runs of a few new requests each, until the build is finished. */
async function buildInSteps(h: Awaited<ReturnType<typeof contrastBuild>>, maxNewRequests: number) {
  for (let run = 1; run <= 30; run += 1) {
    try {
      return { built: await h.build({ maxNewRequests }), runs: run }
    } catch (error) {
      assert.match(String(error), /request budget exhausted for this run/)
    }
  }
  throw new Error('the build did not finish')
}

for (const [what, needs, source] of [
  ['with a larger limit when its attested seller spent the usual one on thinking', 16_000, 'seller'],
  ['at referenceEndpoint when its attested seller spends every limit on thinking', Infinity, 'endpoint'],
] as const) {
  test(`questions are written ${what}, also in a build that is interrupted again and again`, async (context) => {
    const isWriting = (body: unknown) => JSON.stringify(body).includes('Generate exactly')
    const start = () => contrastBuild(context, { answer: (_prompt, model, body) => model === TEE_SERVICE && isWriting(body) && Number(body.max_tokens) < needs
      ? { raw: JSON.stringify({ choices: [{ message: { content: null }, finish_reason: 'length' }], usage: { prompt_tokens: 50, completion_tokens: body.max_tokens } }) }
      : undefined })
    const whole = await start()
    const atOnce = await whole.build()
    const h = await start()
    const { built, runs } = await buildInSteps(h, 35)
    assert.ok(runs > 3)
    for (const [done, { reference, cost }] of [[whole, atOnce], [h, built]] as const) {
      const written = done.buyer.asked.map(({ body }) => body).filter(isWriting)
      assert.ok(written.some((body) => body.max_tokens === 6_000) && written.some((body) => body.max_tokens === 16_000))
      const sent = [...written, ...done.endpointAsked.filter(isWriting)].map((body) => JSON.stringify(body))
      assert.equal(new Set(sent).size, sent.length, 'no list is paid for twice')
      assert.deepEqual(sourceOf({ reference }), source === 'seller' ? [ON_VENICE, false] : ['test-source', false])
      assert.equal(done.endpointAsked.some(({ model }) => model === 'upstream-test'), source === 'endpoint')
      await assertAllPaidFor(done, cost)
    }
    // `referenceEndpoint` may get the same question twice at one moment, which a resumed build finds answered instead.
    const requests = (of: typeof h) => new Set([...of.buyer.asked.map(({ body }) => body), ...of.endpointAsked].map((body) => JSON.stringify(body))).size
    assert.equal(requests(h), requests(whole))
    assert.ok(h.questions().length <= whole.questions().length, 'the interruptions cost nothing')
  })
}

test('a new bank does not start on the seller that just failed on another trusted upstream', async (context) => {
  const failing = '1'.repeat(40)
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-attested-failing-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const buyer = await startTeeBuyer(context, attestedVerdict('upstream-test', 'a'.repeat(64)), sellerContent, { others: [
    { peerId: failing, verdict: attestedVerdict('upstream-test', 'b'.repeat(64), { provider: { baseUrl: 'https://api.venice.ai/api' } }), pricing: { inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.1 }, statusCode: 402 },
  ] })
  const value = config({ upstreams: { attested: { type: 'antseed', requireTee: true } } })
  value.models![MODEL]!.upstream = { name: 'attested', model: TEE_SERVICE, pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } }
  const build = () => buildModelReferenceWithoutDiscoveryStub({
    model: MODEL, referencesDir: directory, config: value, buyerProxyPort: buyer.port, buyerDataDir: buyer.dataDir, fetchFn: buyerOrEndpoint,
  })
  await (await build()).finalize()
  const wasted = buyer.asked.filter(({ peerId }) => peerId === failing).length
  assert.ok(wasted > 0)
  assert.equal((await build()).reference.provenance?.sourceId, 'test-source:antseed-tee:https://api.venice.ai/v1/chat/completions:upstream-test')
  assert.equal(buyer.asked.filter(({ peerId }) => peerId === failing).length, wasted)
})

for (const [what, limits] of [
  ['its minimum reputation', { minPeerReputation: 50 }],
  ['its router\'s limits', { routerRefuses: '1'.repeat(40) }],
] as const) {
  test(`a new bank is built on the seller the buyer accepts, not on a cheaper one of another upstream outside ${what}`, async (context) => {
    const refused = '1'.repeat(40)
    const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-buyer-limits-'))
    context.after(() => rm(directory, { recursive: true, force: true }))
    const buyer = await startTeeBuyer(context, attestedVerdict('upstream-test', 'a'.repeat(64)), sellerContent, { ...limits, others: [{
      peerId: refused, verdict: attestedVerdict('upstream-test', 'b'.repeat(64), { provider: { baseUrl: 'https://api.venice.ai/api' } }),
      pricing: { inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.1 }, reputation: 10,
    }] })
    const value = config({ upstreams: { attested: { type: 'antseed', requireTee: true } } })
    value.models![MODEL]!.upstream = { name: 'attested', model: TEE_SERVICE, pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } }
    const { reference } = await buildModelReferenceWithoutDiscoveryStub({
      model: MODEL, referencesDir: directory, config: value, buyerProxyPort: buyer.port, buyerDataDir: buyer.dataDir, fetchFn: buyerOrEndpoint,
    })
    assert.deepEqual(sourceOf({ reference }), [ON_VENICE, false])
    assert.ok(buyer.asked.length > 0 && buyer.asked.every(({ peerId }) => peerId !== refused))
  })
}

const sourceOf = (built: { reference: KbfReferenceV1 }) => {
  const { sourceId, upstream } = built.reference.provenance as { sourceId: string; upstream: { unattested?: { answers: number } } }
  return [sourceId, upstream.unattested !== undefined]
}
const ON_VENICE = 'test-source:antseed-tee:https://api.venice.ai/v1/chat/completions:upstream-test'
/** How a build stops when no attested seller answers any more. */
const PENDING = /the gpt-test question set waits for an attested seller and goes on from its checkpoint in a later run/
/** What `referenceEndpoint` says when it knows the audited model's facts otherwise. */
const otherwise = (body: string): Response | undefined => {
  const { model, messages } = JSON.parse(body) as { model: string; messages: Array<{ content: string }> }
  const prompt = messages.at(-1)!.content
  if (model !== 'upstream-test' || prompt.startsWith('Generate ') || prompt.includes(DISCOVERY_MARKER)) return undefined
  return response(testPromptValues(prompt).map((value, index) => `(${index + 1}) ${value + 7}`).join('\n'))
}
const MOVED = 'https://moved.reference.test/v1'
const TOO_DEAR = { inputUsdPerMillion: 50, outputUsdPerMillion: 50 }
const FAIR = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }

test('without an attested seller a new question set is built at referenceEndpoint, and stays there', async (context) => {
  const h = await contrastBuild(context)
  h.buyer.reprice(TOO_DEAR)
  await assert.rejects(h.build({ maxNewRequests: 40 }), /request budget exhausted for this run/)
  assert.match(h.logs.join('\n'), /no TEE seller can be the reference.*building the gpt-test question set at referenceEndpoint instead/)
  h.buyer.reprice(FAIR)
  const built = await h.build()
  assert.equal(h.buyer.asked.length, 0)
  assert.deepEqual(sourceOf(built), ['test-source', false])
  await built.finalize()

  const banksDir = join(h.directory, 'banks')
  await appendModelReferenceToBank({ banksDir, model: MODEL, epoch: '7', reference: built.reference, cost: built.cost })
  const more = await h.build({ settingsReference: await loadBankEnrollmentReference(banksDir, MODEL, '7') })
  assert.deepEqual([h.buyer.asked.length, ...sourceOf(more)], [0, 'test-source', false], 'its next questions come from the same source')
  await built.finalize()
  assert.equal(sourceOf(await h.build({ epoch: '8' }))[0], ON_VENICE, 'the next set starts on the seller again')
})

test('a question set whose attested seller fails after it answered waits for one, and no answer of referenceEndpoint enters it', async (context) => {
  let failing = false
  let answered = 0
  const h = await contrastBuild(context, { endpointAnswer: otherwise, answer: (_prompt, model) => {
    if (model !== TEE_SERVICE) return undefined
    answered += 1
    if (answered === 30) failing = true
    return failing ? { statusCode: 503 } : undefined
  } })
  const askedElsewhere = () => h.endpointAsked.filter(({ model }) => model === 'upstream-test').length
  await assert.rejects(h.build(), PENDING)
  assert.equal(askedElsewhere(), 0)
  // In the next run the seller uses another trusted upstream, and in the one after it is too dear.
  const asked = h.askedOnSeller(TEE_SERVICE)
  h.buyer.restart(attestedVerdict('upstream-test', '3'.repeat(64), { provider: { baseUrl: 'https://api.venice.ai/api', services: h.services } }))
  await assert.rejects(h.build(), PENDING)
  h.buyer.restart(attestedVerdict('upstream-test', '4'.repeat(64), { provider: { services: h.services } }))
  h.buyer.reprice(TOO_DEAR)
  await assert.rejects(h.build(), PENDING)
  assert.deepEqual([h.askedOnSeller(TEE_SERVICE), askedElsewhere()], [asked, 0], 'the audited model was asked nothing')
  const sent = h.questions().length
  await assert.rejects(h.build(), PENDING)
  assert.equal(h.questions().length, sent, 'a run without a seller does not pay again for what the one before did')
  h.buyer.reprice(FAIR)
  failing = false
  answered = 100
  const built = await h.build()
  assert.deepEqual([sourceOf(built), askedElsewhere()], [[ON_VENICE, false], 0])
  assert.ok(built.reference.probes.length > 0)
  for (const { template, consensus } of built.reference.probes) assert.equal(consensus, testPromptValues(template)[0], template)
  const { exchanges } = JSON.parse(await readFile(built.exchanges!.path, 'utf8')) as { exchanges: Array<{ model: string; attestation?: string }> }
  assert.ok(exchanges.filter(({ model }) => model === 'upstream-test').every(({ attestation }) => attestation))
  assert.equal(built.cost.requestCount, exchanges.length, 'every paid answer is in the costs once')
})

for (const what of ['price limit', 'buyer port', 'referenceEndpoint address']) {
  test(`a build resumed with another ${what} finds the answers its attested seller gave`, async (context) => {
    const usual = await contrastBuild(context)
    await usual.build()
    const h = await contrastBuild(context)
    await assert.rejects(h.build({ maxNewRequests: 60 }), /request budget exhausted for this run/)
    assert.ok(h.askedOnSeller(TEE_SERVICE) > 30)
    let port = h.buyer.port
    if (what === 'price limit') h.config.models![MODEL]!.upstream!.pricing = { inputUsdPerMillion: 1, outputUsdPerMillion: 3 }
    else if (what === 'buyer port') ({ port, fetchFn: h.local.fetchFn } = await onOtherPort(h.buyer))
    else h.config.referenceEndpoint!.baseUrl = MOVED
    const built = await h.build({ buyerProxyPort: port })
    assert.deepEqual(sourceOf(built), [ON_VENICE, false])
    assert.deepEqual([h.buyer.asked.length, h.endpointAsked.length], [usual.buyer.asked.length, 0], 'as many questions as in one run')
    await assertAllPaidFor(h, built.cost)
  })
}

test('a question set that its attested seller began to answer waits for one also when referenceEndpoint has another address', async (context) => {
  const usual = await contrastBuild(context)
  await usual.build()
  const h = await contrastBuild(context, { endpointAnswer: otherwise })
  await assert.rejects(h.build({ maxNewRequests: 60 }), /request budget exhausted for this run/)
  const paid = h.askedOnSeller(TEE_SERVICE)
  assert.ok(paid > 30)
  h.config.referenceEndpoint!.baseUrl = MOVED
  h.buyer.reprice(TOO_DEAR)
  await assert.rejects(h.build(), PENDING)
  assert.deepEqual([h.askedOnSeller(TEE_SERVICE), h.endpointAsked.filter(({ model }) => model === 'upstream-test').length], [paid, 0])
  h.buyer.reprice(FAIR)
  const built = await h.build()
  assert.deepEqual(sourceOf(built), [ON_VENICE, false])
  assert.equal(h.askedOnSeller(TEE_SERVICE), usual.askedOnSeller(TEE_SERVICE), 'as many questions as in one run')
  const { exchanges } = JSON.parse(await readFile(built.exchanges!.path, 'utf8')) as { exchanges: Array<{ model: string; attestation?: string }> }
  assert.equal(exchanges.filter(({ model, attestation }) => model === 'upstream-test' && attestation).length, usual.askedOnSeller(TEE_SERVICE), 'the exchanges of the first run are kept')
})

test('what referenceEndpoint answered before it had another address does not count', async (context) => {
  const isTarget = ({ model }: { model: string }) => model === 'upstream-test'
  // The seller answers nothing: the new address answers every question.
  let moved = false
  const alone = await contrastBuild(context, { answer: (_prompt, model) => model === TEE_SERVICE ? { statusCode: 402 } : undefined, endpointAnswer: (body) => moved ? undefined : otherwise(body) })
  await assert.rejects(alone.build({ maxNewRequests: 100 }), /request budget exhausted for this run/)
  assert.ok(alone.endpointAsked.some((body) => isTarget(body) && otherwise(JSON.stringify(body))), 'it answered questions')
  moved = true
  alone.config.referenceEndpoint!.baseUrl = MOVED
  const { reference, exchanges } = await alone.build()
  assert.deepEqual(sourceOf({ reference }), ['test-source', false])
  assert.equal((reference.provenance!.upstream as { baseUrl: string }).baseUrl, MOVED)
  for (const { template, consensus } of reference.probes) assert.equal(consensus, testPromptValues(template)[0], template)
  const kept = (JSON.parse(await readFile(exchanges!.path, 'utf8')) as { exchanges: Array<{ model: string; purpose: string; url: string }> }).exchanges
  assert.ok(kept.filter((exchange) => isTarget(exchange) && exchange.purpose === 'target-model').every(({ url }) => url.startsWith(MOVED)))
})

test('the questions that referenceEndpoint wrote for an attested seller stay when it has another address, and so do the answers', async (context) => {
  let writes = true
  const h = await contrastBuild(context, { endpointAnswer: otherwise, answer: (prompt, model) => model === TEE_SERVICE && !writes && prompt.startsWith('Generate ') ? 'I cannot do that.' : undefined })
  const banksDir = join(h.directory, 'banks')
  const enrolled = await h.build()
  await enrolled.finalize()
  await appendModelReferenceToBank({ banksDir, model: MODEL, epoch: '7', reference: enrolled.reference, cost: enrolled.cost })
  writes = false
  const settingsReference = await loadBankEnrollmentReference(banksDir, MODEL, '7')
  const start = h.buyer.asked.length
  const answered = () => h.buyer.asked.slice(start).map(({ body }) => JSON.stringify(body)).filter((body) => body.includes(TEE_SERVICE) && !body.includes('Generate '))
  await assert.rejects(h.build({ settingsReference, maxNewRequests: 60 }), /request budget exhausted for this run/)
  const before = answered()
  const written = h.endpointAsked.length
  assert.ok(before.length > 0 && written > 0)
  h.config.referenceEndpoint!.baseUrl = MOVED
  const built = await h.build({ settingsReference })
  assert.deepEqual(sourceOf(built), [ON_VENICE, true])
  assert.deepEqual(answered().slice(before.length).filter((question) => before.includes(question)), [], 'no question is bought again')
  const templates = built.reference.probes.map(({ template }) => JSON.stringify(template).slice(1, -1))
  assert.ok(before.some((question) => templates.some((template) => question.includes(template))), 'questions answered before are in the set')
})

test('a new question set whose attested seller never answers is asked at referenceEndpoint, within one request limit and paying nothing twice', async (context) => {
  let failing = true
  const h = await contrastBuild(context, { answer: (_prompt, model) => failing && model === TEE_SERVICE ? { statusCode: 402 } : undefined })
  h.config.models![MODEL]!.pricing = { inputUsdPerMillion: 5, outputUsdPerMillion: 7 }
  const maxNewRequests = 100
  await assert.rejects(h.build({ maxNewRequests }), /request budget exhausted for this run/)
  assert.match(h.logs.join('\n'), /gpt-test is asked at referenceEndpoint from now on/)
  assert.ok(h.buyer.asked.length + h.endpointAsked.length <= maxNewRequests, 'both sources share the limit of a run')
  failing = false
  const asked = h.askedOnSeller(TEE_SERVICE)
  const built = await h.build()
  assert.equal(h.askedOnSeller(TEE_SERVICE), asked)
  const { exchanges, upstream } = JSON.parse(await readFile(built.exchanges!.path, 'utf8')) as { exchanges: Array<{ model: string; attestation?: string }>; upstream: Record<string, unknown> }
  assert.ok(exchanges.filter(({ model }) => model === 'upstream-test').every(({ attestation }) => !attestation), 'no answer claims an attestation')
  const { inputUsdPerMillion, outputUsdPerMillion } = built.cost.models.find(({ model }) => model === 'upstream-test')!
  assert.deepEqual([inputUsdPerMillion, outputUsdPerMillion], [5, 7], 'its answers cost what referenceEndpoint charges, not the most a seller may')

  // The bank belongs to the source that answered it, and stays there although the seller is back.
  assert.deepEqual(sourceOf(built), ['test-source', false])
  assert.deepEqual([upstream['name'], upstream['baseUrl'], upstream['attested'], upstream['unattested']], ['referenceEndpoint', 'https://reference.test/v1', undefined, undefined])
  await built.finalize()
  const banksDir = join(h.directory, 'banks')
  await appendModelReferenceToBank({ banksDir, model: MODEL, epoch: '7', reference: built.reference, cost: built.cost })
  const settingsReference = (await loadBankEnrollmentReference(banksDir, MODEL, '7'))!
  let endpointAsked = 0
  const counted = await askReferenceInputTokens({
    model: MODEL, settings: settingsReference, contents: ['count me'], maxTokens: 16, config: h.config, requestLimiter: createReferenceRequestLimiter(h.config),
    buyerProxyPort: h.buyer.port, buyerDataDir: h.buyer.dataDir,
    fetchFn: async (url, init) => {
      if (String(url).startsWith('http://127.0.0.1:')) return fetch(url, init)
      endpointAsked += 1
      return response('1')
    },
  })
  assert.deepEqual([endpointAsked, counted.upstream.baseUrl, counted.upstream.attested], [1, 'https://reference.test/v1', undefined])
  const more = await h.build({ settingsReference })
  assert.deepEqual(sourceOf(more), ['test-source', false])
  await appendModelReferenceToBank({ banksDir, model: MODEL, epoch: '7', reference: more.reference, cost: more.cost })
  assert.equal(h.askedOnSeller(TEE_SERVICE), asked)
})

/** The bank belongs to `referenceEndpoint`, which also answers what an audit asks the reference. */
async function assertOfEndpoint(h: Awaited<ReturnType<typeof contrastBuild>>, built: Awaited<ReturnType<typeof h.build>>) {
  assert.deepEqual(sourceOf(built), ['test-source', false])
  const upstream = built.reference.provenance!.upstream as Record<string, unknown>
  assert.deepEqual([upstream['baseUrl'], upstream['attested']], ['https://reference.test/v1', undefined])
  const onSeller = h.buyer.asked.length
  let endpointAsked = 0
  const counted = await askReferenceInputTokens({
    model: MODEL, settings: built.reference, contents: ['count me'], maxTokens: 16, config: h.config, requestLimiter: createReferenceRequestLimiter(h.config),
    buyerProxyPort: h.buyer.port, buyerDataDir: h.buyer.dataDir,
    fetchFn: async (url, init) => {
      if (String(url).startsWith('http://127.0.0.1:')) return fetch(url, init)
      endpointAsked += 1
      return response('1')
    },
  })
  assert.deepEqual([endpointAsked, counted.upstream.attested, h.buyer.asked.length], [1, undefined, onSeller])
}

test('a bank whose attested seller only wrote its questions belongs to referenceEndpoint, which answered them', async (context) => {
  const h = await contrastBuild(context, { answer: (prompt, model) => model === TEE_SERVICE && !prompt.startsWith('Generate ') ? { statusCode: 503 } : undefined })
  const built = await h.build()
  const { exchanges } = JSON.parse(await readFile(built.exchanges!.path, 'utf8')) as { exchanges: Array<{ model: string; attestation?: string }> }
  assert.ok(exchanges.some(({ model, attestation }) => model === 'upstream-test' && attestation), 'the seller wrote questions')
  await assertOfEndpoint(h, built)
})

for (const resumed of [false, true]) {
  test(`a bank whose attested seller gave no number for its questions belongs to referenceEndpoint${resumed ? ', also when its build was resumed' : ''}`, async (context) => {
    const refusal = 'No numeric answer available.'
    let refused = false
    const h = await contrastBuild(context, {
      answer: (prompt, model) => {
        if (model !== TEE_SERVICE || prompt.startsWith('Generate ')) return undefined
        if (refused) return { statusCode: 503 }
        refused = true
        return refusal
      },
      config: { referenceMaxConcurrentRequestsPerModel: 1, referenceBatchRetryCount: 0 },
    })
    if (resumed) {
      await assert.rejects(h.build({ maxNewRequests: 99 }), /request budget exhausted for this run/)
      assert.ok(refused && h.endpointAsked.some(({ model }) => model === 'upstream-test'), 'it stopped after the seller failed')
    }
    const built = await h.build()
    const { exchanges } = JSON.parse(await readFile(built.exchanges!.path, 'utf8')) as { exchanges: Array<{ model: string; purpose: string; attestation?: string; responseBody: string }> }
    const bySeller = exchanges.filter(({ model, purpose, attestation }) => model === 'upstream-test' && purpose !== 'candidate-generation' && attestation)
    assert.equal(bySeller.length, 1)
    assert.ok(bySeller[0]!.responseBody.includes(refusal))
    assert.equal(built.cost.requestCount, exchanges.length, 'what the seller charged for it stays in the costs')
    await assertOfEndpoint(h, built)
  })
}

test('more questions of a bank of referenceEndpoint ask a contrast model on the attested upstream that answered its first ones, while a seller reaches it', async (context) => {
  const h = await contrastBuild(context, { answer: (_prompt, model) => model === TEE_SERVICE ? { statusCode: 503 } : undefined })
  const first = await h.build()
  assert.deepEqual(sourceOf(first), ['test-source', false])
  assert.deepEqual(first.reference.generator.params.attestedContrasts, VENICE_CONTRAST)
  const banksDir = join(h.directory, 'banks')
  await appendModelReferenceToBank({ banksDir, model: MODEL, epoch: '7', reference: first.reference, cost: first.cost })
  const settingsReference = await loadBankEnrollmentReference(banksDir, MODEL, '7')
  /** More questions in a folder of their own, and who was asked what for them. */
  const more = async (name: string, options: Parameters<typeof h.build>[0] = {}) => {
    const [seller, endpoint] = [h.buyer.asked.length, h.endpointAsked.length]
    const built = await h.build({ referencesDir: join(h.directory, name), settingsReference, ...options }).catch((error: unknown) => {
      assert.match(String(error), /request budget exhausted for this run/)
      return null
    })
    return { built, seller: h.buyer.asked.slice(seller).map(({ body }) => body), endpoint: h.endpointAsked.slice(endpoint) }
  }

  // How many requests were sent, to either source, when each contrast question was.
  const sentBefore: number[] = []
  const endpointBefore = h.endpointAsked.length
  h.local.fetchFn = (url, init) => {
    if (String(url).endsWith('/chat/completions')) sentBefore.push(sentBefore.length + h.endpointAsked.length - endpointBefore)
    return fetch(url, init)
  }
  const onSeller = await more('more')
  h.local.fetchFn = fetch
  assert.deepEqual(onSeller.built!.reference.generator.params.attestedContrasts, VENICE_CONTRAST)
  assert.ok(onSeller.seller.length > 0 && onSeller.seller.every(({ model }) => model === CONTRAST))
  assert.ok(onSeller.endpoint.length > 0 && onSeller.endpoint.every(({ model }) => model === 'upstream-test'))

  // Without the buyer's address nobody can be asked there.
  const alone = await more('alone', { buyerProxyPort: undefined })
  assert.deepEqual([alone.seller.length, alone.endpoint.some(({ model }) => model === CONTRAST)], [0, true])

  const asked = (body: { model: string }) => `${body.model} ${questionOf(JSON.stringify(body))}`
  const halfway = sentBefore[sentBefore.length >> 1]!
  // The buyer runs on another port and data directory when the run is resumed: what was paid for is not asked again.
  const before = await more('address', { maxNewRequests: halfway })
  assert.ok(before.built === null && before.seller.length > 0)
  const other = await onOtherPort(h.buyer)
  const buyerDataDir = join(h.directory, 'buyer')
  await mkdir(buyerDataDir)
  await copyFile(join(h.buyer.dataDir, teeControlFileName(other.port)), join(buyerDataDir, teeControlFileName(other.port)))
  h.local.fetchFn = other.fetchFn
  const after = await more('address', { buyerProxyPort: other.port, buyerDataDir })
  h.local.fetchFn = fetch
  assert.ok(after.built && after.seller.length > 0)
  const paid = new Set([...before.seller, ...before.endpoint].map(asked))
  assert.deepEqual([...after.seller, ...after.endpoint].map(asked).filter((question) => paid.has(question)), [])
  assert.deepEqual(after.built.reference.generator.params.attestedContrasts, VENICE_CONTRAST)

  // The seller leaves the upstream in the middle: what was paid for is asked nowhere again, and the rest at referenceEndpoint.
  const started = await more('moved', { maxNewRequests: halfway })
  assert.ok(started.built === null && started.seller.length > 0)
  h.buyer.restart(attestedVerdict('upstream-test', '8'.repeat(64), { provider: { baseUrl: 'https://api.venice.ai/api', services: h.services } }))
  const rest = await more('moved')
  assert.ok(rest.built)
  assert.equal(rest.seller.length, 0)
  const contrast = rest.endpoint.filter(({ model }) => model === CONTRAST)
  assert.ok(contrast.length > 0 && contrast.every(({ max_tokens: limit }) => limit! > 1600), 'it gets room to think on another source')
  const bought = new Set([...started.seller, ...started.endpoint].map(asked))
  assert.deepEqual(rest.endpoint.map(asked).filter((question) => bought.has(question)), [])
})

test('a build counts paid answers without token usage, with what they cost, and asks their questions nowhere again', async (context) => {
  const h = await contrastBuild(context, { answer: (prompt, model) => ({
    content: prompt.includes(DISCOVERY_MARKER) ? DISCOVERY_ANSWERS : successfulContent(model === CONTRAST ? CONTRAST : 'upstream-test', prompt), omitsUsage: true,
  }) })
  const { fetchFn, charges } = countingCharges()
  h.local.fetchFn = fetchFn
  const built = await h.build()
  assert.deepEqual(h.endpointAsked, [], 'referenceEndpoint is asked nothing')
  assert.deepEqual(sourceOf(built), [ON_VENICE, false])
  assert.ok(['thinking-discovery', 'candidate-generation', 'target-model', 'contrast-model', 'self-test'].every((purpose) => built.cost.purposes.some((entry) => entry.purpose === purpose)))
  assert.ok(charges.every((charge) => charge > 0))
  assert.deepEqual([built.cost.requestCount, Number(built.cost.totalUsdMicros)], [h.buyer.asked.length, charges.reduce((total, charge) => total + charge, 0)])
  await assertAllPaidFor(h, built.cost)
  // As many as with token usage.
  const usual = await contrastBuild(context)
  await usual.build()
  assert.equal(h.buyer.asked.length, usual.buyer.asked.length)
})

test('a build asks no question again whose seller charged for an error, and counts what it cost', async (context) => {
  let answered = 0
  const lost: string[] = []
  const h = await contrastBuild(context, { answer: (_prompt, _model, body) => {
    answered += 1
    // The first thinking check, and a question of the audited model later.
    if (answered !== 1 && !(body.model === TEE_SERVICE && answered > 30 && lost.length === 1)) return undefined
    lost.push(questionOf(JSON.stringify(body)) + String(body.model) + JSON.stringify(body.reasoning ?? null))
    return { raw: JSON.stringify({ error: { code: 502, message: 'upstream failed' }, usage: { prompt_tokens: 70, completion_tokens: 20 } }) }
  } })
  // The only seller charged for an error after it had answered: the rest waits for the next run.
  await assert.rejects(h.build(), PENDING)
  const built = await h.build()
  assert.equal(lost.length, 2)
  const asked = h.buyer.asked.map(({ body }) => questionOf(JSON.stringify(body)) + body.model + JSON.stringify((body as { reasoning?: unknown }).reasoning ?? null))
  for (const question of lost) assert.equal(asked.filter((other) => other === question).length, 1)
  const [, question] = lost
  assert.ok(h.endpointAsked.every((body) => !question!.startsWith(questionOf(JSON.stringify(body)))))
  assert.equal((await paidIn(h.directory)).lost, 2)
  await assertAllPaidFor(h, built.cost)
})

test('a new question set is built at referenceEndpoint after one time limit when no seller\'s attestation can be read', async (context) => {
  const others = ['1', '2', '3', '4'].map((digit) => ({
    peerId: digit.repeat(40), verdict: attestedVerdict('upstream-test', digit.repeat(64)), pricing: { inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.1 },
  }))
  const h = await contrastBuild(context, { others, config: { referenceBatchRetryCount: 0 } })
  // 90 and 40 seconds become 450 and 200 ms.
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  context.mock.method(AbortSignal, 'timeout', (ms: number) => timeout(ms / 200))
  let checked = 0
  h.local.fetchFn = async (url, init) => {
    if (!String(url).includes('/_antseed/verification')) return fetch(url, init)
    checked += 1
    init?.signal?.throwIfAborted()
    return new Promise((_resolve, reject) => { init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }) })
  }
  assert.deepEqual(sourceOf(await h.build()), ['test-source', false])
  assert.ok(checked <= 3, `${checked} of 5 sellers were checked`)
  assert.equal(h.buyer.asked.length, 0)
})

test('a build that may move to referenceEndpoint asks nothing before that has a price of its own', async (context) => {
  const h = await contrastBuild(context)
  delete h.config.models![MODEL]!.pricing
  for (const price of [FAIR, TOO_DEAR]) {
    h.buyer.reprice(price)
    await assert.rejects(h.build(), /no reference pricing is available for upstream-test/)
  }
  assert.deepEqual(h.questions(), [])
})

test('repeated short runs of a build whose attested seller never answers stop at the build\'s request limit', async (context) => {
  const h = await contrastBuild(context, {
    answer: (_prompt, model) => model === TEE_SERVICE ? { statusCode: 402 } : undefined,
    config: { referenceMaxRequestsPerBuild: 60, referenceBatchRetryCount: 0 },
  })
  for (let run = 0; run < 5; run += 1) await assert.rejects(h.build({ maxNewRequests: 22 }), /request budget exhausted/)
  assert.ok(h.buyer.asked.length + h.endpointAsked.length <= 60)
})

test('a seller that comes back while a new question set is started costs no paid answer', async (context) => {
  let isBack = false
  let answeredBySeller = 0
  let release = (): void => {}
  const released = new Promise<void>((resolve) => { release = resolve })
  const h = await contrastBuild(context, { answer: (_prompt, model) => {
    if (model !== TEE_SERVICE) return undefined
    if (!isBack && answeredBySeller === 2) return { statusCode: 503 }
    answeredBySeller += 1
    return undefined
  } })
  // The seller's first two answers arrive only once another question has failed there for good: the set has none until then.
  h.local.fetchFn = async (url, init) => {
    const reply = await fetch(url, init)
    if (reply.ok && String(url).endsWith('/chat/completions') && (JSON.parse(String(init?.body)) as { model: string }).model === TEE_SERVICE) await released
    return reply
  }
  const built = await h.build({ log: (line) => {
    if (!line.startsWith('reference request failed for upstream-test')) return
    isBack = true
    release()
  } })
  // The seller only wrote questions, so the set belongs to the source that answered them.
  assert.deepEqual(sourceOf(built), ['test-source', false])
  const paid = (JSON.parse(await readFile(built.exchanges!.path, 'utf8')) as { exchanges: Array<{ model: string }> }).exchanges
  const answeredByEndpoint = h.endpointAsked.filter(({ model }) => model === 'upstream-test').length
  assert.ok(answeredBySeller >= 2)
  // The check of referenceEndpoint's thinking setting is kept with the answers too.
  assert.equal(paid.filter(({ model }) => model === 'upstream-test').length, answeredBySeller + answeredByEndpoint)
})

test('a build that went on at referenceEndpoint stays there when it is resumed, also when its seller is back', async (context) => {
  let failing = false
  let answered = 0
  const h = await contrastBuild(context, { answer: (prompt, model) => {
    if (model !== TEE_SERVICE) return undefined
    // It writes the questions, and answers none of them.
    if (!prompt.startsWith('Generate ')) answered += 1
    if (answered === 1) failing = true
    return failing ? { statusCode: 503 } : undefined
  } })
  await assert.rejects(h.build({ maxNewRequests: 200 }), /request budget exhausted for this run/)
  assert.ok(h.endpointAsked.some(({ model }) => model === 'upstream-test'))
  failing = false
  answered = 100
  const asked = h.askedOnSeller(TEE_SERVICE)
  assert.deepEqual(sourceOf(await h.build()), ['test-source', false])
  assert.equal(h.askedOnSeller(TEE_SERVICE), asked)
})

for (const what of ['after the seller wrote the questions', 'after the seller still answered one it had', 'when the seller never answered and has moved']) {
  test(`a build that went on at referenceEndpoint goes on there when it is resumed before that answered, ${what}`, async (context) => {
    const late = what.includes('still answered')
    const silent = what.includes('never answered')
    let isDown = true
    let onSeller = 0
    let refused = 0
    let movedOn = (): void => {}
    const moved = new Promise<void>((resolve) => { movedOn = resolve })
    const h = await contrastBuild(context, {
      answer: (prompt, model) => {
        if (model !== TEE_SERVICE || (prompt.startsWith('Generate ') && !silent) || !isDown) return undefined
        onSeller += 1
        if (late && onSeller === 2) return moved.then(() => successfulContent('upstream-test', prompt))
        refused += 1
        return { statusCode: 503 }
      },
      endpointAnswer: (body) => {
        if (!isDown || !body.includes('"upstream-test"')) return undefined
        movedOn()
        refused += 1
        return new Response('{"error":{"message":"no such key"}}', { status: 401 })
      },
      config: { referenceBatchRetryCount: 0 },
    })
    await assert.rejects(h.build(), /no such key/)
    const responses = async () => Object.values((JSON.parse(await readFile(checkpointPathsIn(h.directory)[0]!, 'utf8')) as SavedCheckpoint).responses) as Array<{ hasNumbers?: boolean; unattested?: boolean }>
    for (const end = Date.now() + 5_000; late && Date.now() < end && !(await responses()).some(({ hasNumbers }) => hasNumbers);) await new Promise((resolve) => { setTimeout(resolve, 10) })
    const kept = await responses()
    assert.deepEqual([kept.some(({ hasNumbers }) => hasNumbers), kept.some(({ unattested }) => unattested)], [late, false], 'referenceEndpoint has answered nothing yet')

    isDown = false
    if (silent) h.buyer.restart(attestedVerdict('upstream-test', '4'.repeat(64), { provider: { baseUrl: 'https://api.venice.ai/api', services: h.services } }))
    const asked = h.askedOnSeller(TEE_SERVICE)
    const built = await h.build()
    assert.deepEqual(sourceOf(built), ['test-source', false])
    assert.equal(h.askedOnSeller(TEE_SERVICE), asked, 'the seller is asked nothing more')
    assert.equal(built.cost.requestCount, h.questions().length - refused, 'every paid reply is in the costs')
  })
}

test('a resumed build does not count the answers of a provider that referenceEndpoint no longer lists, and keeps the seller\'s questions', async (context) => {
  const h = await contrastBuild(context, { answer: (prompt, model) => model === TEE_SERVICE && !prompt.startsWith('Generate ') ? { statusCode: 503 } : undefined })
  h.config.referenceEndpoint!.baseUrl = 'https://openrouter.ai/api/v1'
  h.config.models![MODEL]!.referenceProvider = { order: ['first/fp8', 'second/fp8'] }
  let listed = ['first/fp8', 'second/fp8']
  const endpoint = answerThinkingDiscovery(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    return response(successfulContent(body.model, body.messages.at(-1)?.content ?? ''))
  })!
  const asked: string[] = []
  const fetchFn: typeof fetch = async (url, init) => {
    if (String(url).startsWith('http://127.0.0.1:')) return fetch(url, init)
    if (!String(url).endsWith('/chat/completions')) return Response.json({ data: { endpoints: listed.map((tag) => ({ tag, provider_name: tag })) } })
    const { model, provider } = JSON.parse(String(init?.body)) as { model: string; provider?: { order: string[] } }
    if (model === 'upstream-test') asked.push(provider!.order.join())
    return endpoint(url, init)
  }
  await assert.rejects(h.build({ maxNewRequests: 200, fetchFn }), /request budget exhausted for this run/)
  const before = asked.length
  assert.ok(before > 0)
  listed = ['second/fp8']
  const built = await h.build({ fetchFn })
  assert.deepEqual([...new Set(asked.slice(before))], ['second/fp8'])
  assert.deepEqual(sourceOf(built), ['test-source', false])
  const { exchanges } = JSON.parse(await readFile(built.exchanges!.path, 'utf8')) as { exchanges: Array<{ model: string; purpose: string; requestBody: string; attestation?: string }> }
  const answers = exchanges.filter(({ model, purpose }) => model === 'upstream-test' && purpose !== 'thinking-discovery')
  assert.ok(answers.some(({ attestation }) => attestation), 'the lists the seller wrote still count')
  assert.ok(answers.every(({ requestBody }) => !requestBody.includes('first/fp8')))
  assert.equal(built.cost.models.find(({ model }) => model === 'upstream-test')!.requestCount, exchanges.filter(({ model }) => model === 'upstream-test').length + before)
})

test('while referenceEndpoint is being prepared to answer a build, the questions in the queue are not sent to the seller that failed', async (context) => {
  let refused = 0
  const h = await contrastBuild(context, {
    answer: (prompt, model) => {
      if (model !== TEE_SERVICE || prompt.startsWith('Generate ') || prompt.includes(DISCOVERY_MARKER)) return undefined
      refused += 1
      return { statusCode: 402 }
    },
    config: { referenceMaxConcurrentRequestsPerModel: 1, referenceBatchRetryCount: 0 },
  })
  h.config.referenceEndpoint!.baseUrl = 'https://openrouter.ai/api/v1'
  h.config.models![MODEL]!.referenceProvider = { order: ['first/fp8'] }
  const built = await h.build({ fetchFn: async (url, init) => {
    if (String(url).startsWith('http://127.0.0.1:')) return fetch(url, init)
    if (String(url).endsWith('/chat/completions')) return buyerOrEndpoint(url, init)
    await new Promise((resolve) => { setTimeout(resolve, 300) })
    return Response.json({ data: { endpoints: [{ tag: 'first/fp8', provider_name: 'First' }] } })
  } })
  assert.equal(sourceOf(built)[0], 'test-source')
  // The next question in the queue may get the slot of the one that failed before the takeover starts.
  assert.ok(refused >= 1 && refused <= 2, `${refused} questions were sent to the seller`)
})

test('a build asks referenceEndpoint with the audit rules\' thinking setting for it, and with its fallback when it refuses that', async (context) => {
  setAuditedModelsForTesting({ 'glm-5.3': { upstreamModel: 'upstream-test', contrastModels: [] } })
  context.after(() => setAuditedModelsForTesting({ [MODEL]: { upstreamModel: 'upstream-test', contrastModels: [] } }))
  const h = await contrastBuild(context, { answer: (_prompt, model) => model === TEE_SERVICE ? { statusCode: 503 } : undefined })
  h.config.referenceEndpoint!.baseUrl = 'https://openrouter.ai/api/v1'
  h.config.models = { 'glm-5.3': { ...h.config.models![MODEL]!, referenceProvider: { order: ['z-ai/fp8'] } } }
  const asked: Array<{ model: string; reasoning?: { effort?: string }; provider?: unknown }> = []
  const built = await h.build({ model: 'glm-5.3', fetchFn: async (url, init) => {
    if (String(url).startsWith('http://127.0.0.1:')) return fetch(url, init)
    if (!String(url).endsWith('/chat/completions')) return Response.json({ data: { endpoints: [{ tag: 'z-ai/fp8', provider_name: 'Z.AI' }] } })
    const body = JSON.parse(String(init?.body)) as (typeof asked)[number]
    if (body.model === 'upstream-test') asked.push(body)
    return body.model === 'upstream-test' && body.reasoning?.effort === 'low'
      ? new Response('{"error":{"message":"unsupported effort"}}', { status: 400 }) : buyerOrEndpoint(url, init)
  } })
  assert.equal(sourceOf(built)[0], 'test-source')
  assert.deepEqual([...new Set(asked.map(({ reasoning }) => reasoning?.effort))], ['low', 'minimal'])
  assert.equal(asked.filter(({ reasoning }) => reasoning?.effort === 'low').length, 1)
  assert.ok(asked.length > 2 && asked.every(({ provider }) => provider !== undefined))
})

test('a build that stopped before its first answer starts on the seller there is now', async (context) => {
  const h = await contrastBuild(context)
  await assert.rejects(h.build({ maxNewRequests: 2 }), /request budget exhausted for this run/)
  h.buyer.restart(attestedVerdict('upstream-test', '4'.repeat(64), { provider: { baseUrl: 'https://api.venice.ai/api', services: h.services } }))
  const [source, unattested] = sourceOf(await h.build())
  assert.match(String(source), /https:\/\/api\.venice\.ai\/api\//)
  assert.equal(unattested, false)
})

test('a build that stopped during thinking discovery or before its first answer keeps its request limit when its seller moves', async (context) => {
  for (const [what, answer, maxNewRequests] of [
    ['during thinking discovery', (_prompt: string, model: string) => model === CONTRAST ? { statusCode: 422 } : undefined, 3],
    ['before its first answer', (_prompt: string, model: string) => model === TEE_SERVICE ? { statusCode: 402 } : undefined, 3],
  ] as const) {
    const limit = 6
    const h = await contrastBuild(context, { answer, config: { referenceMaxRequestsPerBuild: limit, referenceBatchRetryCount: 0 } })
    const asked = () => h.buyer.asked.length + h.endpointAsked.length
    for (let run = 0; run < 4; run += 1) {
      const baseUrl = run % 2 ? 'https://api.venice.ai' : 'https://api.venice.ai/api'
      h.buyer.restart(attestedVerdict('upstream-test', String(run).repeat(64), { provider: { baseUrl, services: h.services } }))
      const before = asked()
      await assert.rejects(h.build({ maxNewRequests }), /request budget exhausted/)
      if (run === 0) assert.ok(asked() > before, what)
    }
    assert.ok(asked() <= limit, `${what}: ${asked()} requests, over the limit of ${limit}`)
  }
})

test('a question set is finished when the attestation of one paid answer cannot be read, without buying that question again', async (context) => {
  const h = await contrastBuild(context)
  const losing = losingAnswer((body) => body.includes(TEE_SERVICE) && body.includes('domain chemistry_mp'))
  h.local.fetchFn = losing.fetchFn
  const built = await h.build()
  assert.ok(losing.lost() !== undefined && built.reference.probes.length > 0)
  assert.equal(h.questions().filter((question) => question === losing.lost()).length, 1)
})

type SavedAnswer = { outcome: string; costUsdMicros: string; content?: string; finishReason?: string | null }
type SavedCheckpoint = { requestsUsed: number; responses: Record<string, SavedAnswer>; uncounted?: SavedAnswer[] }
const checkpointPathsIn = (directory: string) => ['', '.thinking'].map((part) => join(directory, '.checkpoints', `${MODEL}${part}.json`))
/** What the two checkpoints of the build in `directory` say it sent and paid. */
async function paidIn(directory: string) {
  const saved = await Promise.all(checkpointPathsIn(directory).map(async (path) => JSON.parse(await readFile(path, 'utf8')) as SavedCheckpoint))
  const charges = saved.flatMap(({ responses, uncounted }) => [...Object.values(responses), ...(uncounted ?? [])])
  return {
    requests: saved.reduce((sum, { requestsUsed }) => sum + requestsUsed, 0),
    charges: charges.length,
    usdMicros: String(charges.reduce((sum, { costUsdMicros }) => sum + BigInt(costUsdMicros), 0n)),
    lost: charges.filter(({ outcome }) => outcome === 'unproven').length,
  }
}
/** Every question the build sent is in its costs, and in its checkpoints. */
async function assertAllPaidFor(h: Awaited<ReturnType<typeof contrastBuild>>, cost?: { requestCount: number; totalUsdMicros: string }) {
  const paid = await paidIn(h.directory)
  assert.deepEqual([paid.requests, paid.charges], [h.questions().length, h.questions().length])
  if (cost) assert.deepEqual([cost.requestCount, cost.totalUsdMicros], [paid.charges, paid.usdMicros])
}

for (const what of ['price limit', 'buyer port', 'request timeout', 'referenceEndpoint address', 'referenceEndpoint address after it answered']) {
  test(`a build resumed with another ${what} keeps its lost question, its request limit and its costs`, async (context) => {
    const limit = 20
    const h = await contrastBuild(context, { config: { referenceMaxRequestsPerBuild: limit } })
    const endpointAnswers = what.endsWith('after it answered')
    if (endpointAnswers) h.buyer.reprice({ inputUsdPerMillion: 20, outputUsdPerMillion: 20 }, { inputUsdPerMillion: 1, outputUsdPerMillion: 2 })
    const losing = losingAnswer((body) => body.includes(TEE_SERVICE) && body.includes('Generate '))
    h.local.fetchFn = losing.fetchFn
    await assert.rejects(h.build({ maxNewRequests: 14 }), /request budget exhausted for this run/)
    assert.ok(losing.lost() !== undefined)
    const paid = h.questions().length
    const answeredByEndpoint = h.endpointAsked.map((body) => JSON.stringify(body))
    // The lost answer moves the build there too, so in the other cases it may have answered already.
    if (endpointAnswers) assert.ok(answeredByEndpoint.length > 0)
    let port = h.buyer.port
    if (what === 'price limit') h.config.models![MODEL]!.upstream!.pricing = { inputUsdPerMillion: 1, outputUsdPerMillion: 3 }
    else if (what === 'buyer port') ({ port, fetchFn: h.local.fetchFn } = await onOtherPort(h.buyer))
    else if (what === 'request timeout') h.config.probeRequestTimeoutMs = 110_000
    else h.config.referenceEndpoint!.baseUrl = 'https://moved.reference.test/v1'
    await assert.rejects(h.build({ buyerProxyPort: port }), /request budget exhausted/)
    assert.ok(h.questions().length > paid && h.questions().length <= limit, `${h.questions().length} requests, with a limit of ${limit}`)
    await assertAllPaidFor(h)
    assert.equal((await paidIn(h.directory)).lost, 1)
    h.config.referenceMaxRequestsPerBuild = 10_000
    const built = await h.build({ buyerProxyPort: port })
    assert.equal(h.questions().filter((question) => question === losing.lost()).length, 1, 'the lost question is not bought again')
    await assertAllPaidFor(h, built.cost)
    if (endpointAnswers) {
      const askedSince = h.endpointAsked.slice(answeredByEndpoint.length).map((body) => JSON.stringify(body))
      assert.ok(askedSince.includes(answeredByEndpoint[0]!), 'an answer from the old address does not count as one from the new')
    }
  })
}

test('a lost thinking check that a checkpoint keeps under the key of its answer is not made again on its seller, and stays in the costs', async (context) => {
  const h = await contrastBuild(context)
  await assert.rejects(h.build({ maxNewRequests: 1 }), /request budget exhausted for this run/)
  assert.deepEqual([h.askedOnSeller(CONTRAST), h.questions().length], [1, 1])
  const path = checkpointPathsIn(h.directory)[1]!
  const saved = JSON.parse(await readFile(path, 'utf8')) as SavedCheckpoint
  const [[key, { content: _content, finishReason: _finishReason, ...paid }]] = Object.entries(saved.responses) as [[string, SavedAnswer]]
  const lost = { ...paid, outcome: 'unproven', detail: 'its attestation could not be read' }
  await writeFile(path, JSON.stringify({ ...saved, responses: { [key]: lost } }))
  const built = await h.build()
  assert.equal(h.askedOnSeller(CONTRAST), 1)
  assert.deepEqual((JSON.parse(await readFile(path, 'utf8')) as SavedCheckpoint).responses[key], lost)
  await assertAllPaidFor(h, built.cost)
})

test('an unfinished build says where it started only with paid answers, in its epoch, and until it is removed or replaced', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-start-'))
  try {
    const path = join(directory, 'checkpoint.json')
    const start = { epoch: '7', upstream: null }
    const startOf = (epoch = '7') => ReferenceBuildCheckpoint.startOf(path, epoch)
    const answered = async (checkpoint: ReferenceBuildCheckpoint) => checkpoint.set('key', {
      outcome: 'success', content: 'x', finishReason: null, model: 'm', purpose: 'target-model', inputTokens: 1, outputTokens: 1,
    } as unknown as Parameters<ReferenceBuildCheckpoint['set']>[1])
    assert.equal(await startOf(), undefined)
    const checkpoint = await ReferenceBuildCheckpoint.open(path, 'attested', start)
    await checkpoint.reserveRequest(10)
    assert.equal(await startOf(), undefined, 'nothing was answered')
    await checkpoint.set('lost', { outcome: 'unproven' } as unknown as Parameters<ReferenceBuildCheckpoint['set']>[1])
    assert.equal(await startOf(), undefined, 'a lost answer ties the build to no source')
    await answered(checkpoint)
    assert.deepEqual(await startOf(), start)
    assert.equal(await startOf('8'), undefined)
    await answered(await ReferenceBuildCheckpoint.open(path, 'not attested'))
    assert.equal(await startOf(), undefined, 'a build without an attested reference took its place')
    const again = await ReferenceBuildCheckpoint.open(path, 'attested', start)
    await answered(again)
    await again.remove()
    assert.equal(await startOf(), undefined)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

for (const [what, change] of [
  ['uses another trusted upstream', { baseUrl: 'https://api.venice.ai/api' }],
  ['sends them to another API endpoint of the same upstream', { baseUrl: 'https://api.venice.ai', endpoint: { protocol: 'openai-chat-completions', url: 'https://api.venice.ai/other/v1/chat/completions' } }],
] as const) {
  test(`a bank's next questions wait, and are asked of no source, once its seller ${what}`, async (context) => {
    const h = await contrastBuild(context)
    const enrolled = await h.build()
    await enrolled.finalize()
    const banksDir = join(h.directory, 'banks')
    await appendModelReferenceToBank({ banksDir, model: MODEL, epoch: '7', reference: enrolled.reference, cost: enrolled.cost })
    const settingsReference = await loadBankEnrollmentReference(banksDir, MODEL, '7')
    h.buyer.restart(attestedVerdict('upstream-test', '2'.repeat(64), { provider: { ...change, services: h.services } }))
    const asked = h.questions().length
    await assert.rejects(h.build({ settingsReference }), PENDING)
    assert.equal(h.questions().length, asked)
    // A new set may start on the upstream the seller uses now, and is a bank of its own.
    const moved = await h.build({ epoch: '8' })
    assert.equal(sourceOf(moved)[1], false)
    assert.notEqual(sourceOf(moved)[0], ON_VENICE)
    await assert.rejects(appendModelReferenceToBank({ banksDir, model: MODEL, epoch: '7', reference: moved.reference, cost: moved.cost }), /incompatible/)
  })
}

test('a bank tells whose endpoint wrote questions for its seller, and names none when two did', async (context) => {
  let writes = true
  const h = await contrastBuild(context, { endpointAnswer: otherwise, answer: (prompt, model) => model === TEE_SERVICE && !writes && prompt.startsWith('Generate ') ? 'I cannot do that.' : undefined })
  const banksDir = join(h.directory, 'banks')
  const enrolled = await h.build()
  await enrolled.finalize()
  await appendModelReferenceToBank({ banksDir, model: MODEL, epoch: '7', reference: enrolled.reference, cost: enrolled.cost })
  type Unattested = { sourceId?: string; baseUrl?: string; answers: number }
  const unattestedIn = (reference: KbfReferenceV1) => (reference.provenance!.upstream as { unattested: Unattested }).unattested
  writes = false
  const { sourceId } = h.config.referenceEndpoint!
  let answers = 0
  for (const [baseUrl, told] of [['https://reference.test/v1', { sourceId, baseUrl: 'https://reference.test/v1' }], ['https://moved.test/v1', {}]] as const) {
    h.config.referenceEndpoint!.baseUrl = baseUrl
    const more = await h.build({ settingsReference: await loadBankEnrollmentReference(banksDir, MODEL, '7') })
    await more.finalize()
    assert.deepEqual(sourceOf(more), [ON_VENICE, true])
    // The seller answered them: the endpoint knows the facts otherwise.
    for (const { template, consensus } of more.reference.probes) assert.equal(consensus, testPromptValues(template)[0], template)
    const added = unattestedIn(more.reference)
    assert.deepEqual([added.baseUrl, added.answers > 0], [baseUrl, true])
    // Once, also when the same build is added again after a crash.
    for (let time = 0; time < 2; time += 1) await appendModelReferenceToBank({ banksDir, model: MODEL, epoch: '7', reference: more.reference, cost: more.cost, exchanges: more.exchanges })
    answers += added.answers
    assert.deepEqual(unattestedIn((await loadBankEnrollmentReference(banksDir, MODEL, '7'))!), { ...told, answers })
  }
  const written = h.endpointAsked.filter(({ model }) => model === 'upstream-test') as unknown as Array<{ messages: Array<{ content: string }> }>
  assert.ok(written.length > 0 && written.every(({ messages }) => messages.some(({ content }) => content.startsWith('Generate ') || content.includes(DISCOVERY_MARKER))), 'it answered no question')
  // Which endpoint wrote how many stays with each build's exchanges.
  assert.deepEqual((await loadBankReferenceExchanges(banksDir, MODEL, '7')).map(({ upstream }) => upstream.unattested?.baseUrl), ['https://reference.test/v1', 'https://moved.test/v1'])
})

test('Antseed reference route failures preserve cached work and never fall back', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-route-resume-'))
  const value = config()
  value.referenceEndpoint!.apiKey = 'openrouter-secret'
  value.models![MODEL]!.referenceRoute = {
    type: 'antseed',
    service: 'fable-5-coding-only',
    peerId: '34'.repeat(20),
    pricing: { inputUsdPerMillion: 0.45, outputUsdPerMillion: 1.15 },
  }
  const promptCalls = new Map<string, number>()
  let failOneTargetRequest = true
  const fetchFn: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    promptCalls.set(prompt, (promptCalls.get(prompt) ?? 0) + 1)
    if (body.model === 'fable-5-coding-only' && failOneTargetRequest && prompt.includes('domain chemistry_mp')) {
      failOneTargetRequest = false
      throw new TypeError('fetch failed')
    }
    assert.equal(body.model === 'fable-5-coding-only' ? String(url).startsWith('http://127.0.0.1:8377/') : true, true)
    const logicalModel = body.model === 'fable-5-coding-only' ? 'upstream-test' : body.model
    return response(successfulContent(logicalModel, prompt))
  }
  try {
    await assert.rejects(buildModelReference({
      model: MODEL,
      referencesDir: directory,
      config: value,
      buyerProxyPort: 8377,
      fetchFn,
    }), /Antseed reference route unavailable.*fable-5-coding-only/)
    const reusablePrompt = [...promptCalls.keys()].find((prompt) => prompt.includes('domain chemistry_bp'))!
    await buildModelReference({
      model: MODEL,
      referencesDir: directory,
      config: value,
      buyerProxyPort: 8377,
      fetchFn,
    })
    assert.equal(promptCalls.get(reusablePrompt), 1)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('mandatory reasoning uses the lowest declared effort and rejects unusable metadata', () => {
  const catalog: VerifierModelCatalog = new Map([
    ['provider/minimal', {
      upstreamModel: 'provider/minimal',
      pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
      capabilityRank: 1,
      reasoning: { mandatory: true, supportedEfforts: ['high', 'minimal', 'low'] },
    }],
    ['provider/unspecified', {
      upstreamModel: 'provider/unspecified',
      pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
      capabilityRank: 1,
      reasoning: { mandatory: true, supportedEfforts: null },
    }],
    ['provider/broken', {
      upstreamModel: 'provider/broken',
      pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
      capabilityRank: 1,
      reasoning: { mandatory: true, supportedEfforts: ['none'] },
    }],
  ])
  assert.deepEqual(resolveReferenceRequestOverrides('provider/minimal', catalog), {
    reasoning: { effort: 'minimal', exclude: true },
  })
  assert.deepEqual(resolveReferenceRequestOverrides('provider/unspecified', catalog), {
    reasoning: { effort: 'minimal', exclude: true },
  })
  assert.throws(
    () => resolveReferenceRequestOverrides('provider/broken', catalog),
    /exposes no supported reasoning effort/,
  )
  assert.deepEqual(resolveReferenceRequestOverrides('provider/optional', catalog), { reasoning_effort: 'none' })
})

test('reference build skips one empty candidate domain and retains powered quality gates', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-empty-domain-'))
  let medicalAttempts = 0
  const logs: string[] = []
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    if (prompt.includes('domain medical')) {
      medicalAttempts += 1
      return Response.json({
        choices: [{ message: { content: null }, finish_reason: 'content_filter' }],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 40,
          completion_tokens_details: { reasoning_tokens: 40 },
        },
      })
    }
    return response(successfulContent(body.model, prompt))
  }
  try {
    const built = await buildModelReference({
      model: MODEL,
      referencesDir: directory,
      config: config(),
      fetchFn,
      log: (message) => logs.push(message),
    })
    assert.equal(built.reference.probes.length, 100)
    assert.equal(medicalAttempts, 1)
    assert.equal(logs.some((message) => message.includes('skipping empty candidate batch for medical')), true)
    assert.equal(logs.some((message) => message.includes('finishReason')), true)
    assert.equal(logs.some((message) => message.includes('reference request retry')), false)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('reference build skips a candidate batch that keeps failing upstream and still completes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-failing-candidates-'))
  let medicalAttempts = 0
  const logs: string[] = []
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    if (prompt.includes('domain medical')) {
      medicalAttempts += 1
      return Response.json({ error: { message: 'upstream timed out' } }, { status: 504 })
    }
    return response(successfulContent(body.model, prompt))
  }
  try {
    const built = await buildModelReference({
      model: MODEL,
      referencesDir: directory,
      config: { ...config(), referenceRetryBaseDelayMs: 1 },
      fetchFn,
      log: (message) => logs.push(message),
    })
    assert.equal(built.reference.probes.length, 100)
    assert.ok(medicalAttempts > 1)
    assert.equal(logs.some((message) => message.includes('skipping failed candidate batch for medical after retries')), true)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('reference build rejects a refused stability batch without aborting the target', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-refused-stability-'))
  let refusedStabilityAttempts = 0
  let refusedPrompt: string | null = null
  const logs: string[] = []
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as {
      model: string
      temperature: number
      messages: Array<{ content: string }>
    }
    const prompt = body.messages.at(-1)?.content ?? ''
    if (refusedPrompt === null
      && body.model === 'upstream-test'
      && !prompt.startsWith('Generate ')
      && body.temperature === 0) {
      refusedPrompt = prompt
    }
    if (prompt === refusedPrompt && body.temperature === 0) {
      refusedStabilityAttempts += 1
      return Response.json({
        choices: [{ message: { content: null }, finish_reason: 'content_filter', native_finish_reason: 'refusal' }],
        usage: { prompt_tokens: 100, completion_tokens: 1 },
      })
    }
    return response(successfulContent(body.model, prompt))
  }
  try {
    const built = await buildModelReference({
      model: MODEL,
      referencesDir: directory,
      config: config(),
      fetchFn,
      log: (message) => logs.push(message),
    })
    assert.equal(built.reference.probes.length, 100)
    await buildModelReference({
      model: MODEL,
      referencesDir: directory,
      config: config(),
      fetchFn,
      log: (message) => logs.push(message),
    })
    assert.equal(refusedStabilityAttempts, 1)
    assert.equal(logs.some((message) => message.includes('skipping 10-probe stability batch')), true)
    assert.equal(logs.some((message) => /in domain [a-z_]+/.test(message)), true)
    const checkpoint = JSON.parse(await readFile(join(directory, '.checkpoints', `${MODEL}.json`), 'utf8')) as {
      responses: Record<string, { outcome?: string }>
    }
    assert.equal(Object.values(checkpoint.responses).some((entry) => entry.outcome === 'terminal-empty'), true)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('reference build skips a stability batch that keeps timing out', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-timeout-stability-'))
  let slowPrompt: string | null = null
  let slowAttempts = 0
  const logs: string[] = []
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as {
      model: string
      temperature: number
      messages: Array<{ content: string }>
    }
    const prompt = body.messages.at(-1)?.content ?? ''
    if (slowPrompt === null && body.model === 'upstream-test' && !prompt.startsWith('Generate ') && body.temperature === 0) {
      slowPrompt = prompt
    }
    if (prompt === slowPrompt && body.temperature === 0) {
      slowAttempts += 1
      // Like a model thinking past the limit: nothing arrives until our timer aborts the request.
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')))
      })
    }
    return response(successfulContent(body.model, prompt))
  }
  try {
    const built = await buildModelReference({
      model: MODEL,
      referencesDir: directory,
      config: { ...config(), probeRequestTimeoutMs: 200, referenceRetryBaseDelayMs: 1 },
      fetchFn,
      log: (message) => logs.push(message),
    })
    assert.equal(built.reference.probes.length, 100)
    assert.equal(slowAttempts, 4)
    assert.equal(logs.some((message) => message.includes('skipping 10-probe stability batch') && message.includes('timed out after 200ms')), true)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

for (const [name, failure] of [
  ['a server error', () => response('overloaded', 503)],
  ['a capacity error inside a 200 body', () => Response.json({ error: { message: 'at capacity', code: 502 } })],
] as const) {
  test(`reference build skips a stability batch that keeps failing with ${name}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-failing-stability-'))
    let failingPrompt: string | null = null
    let attempts = 0
    const logs: string[] = []
    const fetchFn: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { model: string; temperature: number; messages: Array<{ content: string }> }
      const prompt = body.messages.at(-1)?.content ?? ''
      if (failingPrompt === null && body.model === 'upstream-test' && !prompt.startsWith('Generate ') && body.temperature === 0) {
        failingPrompt = prompt
      }
      if (prompt === failingPrompt && body.temperature === 0) {
        attempts += 1
        return failure()
      }
      return response(successfulContent(body.model, prompt))
    }
    try {
      const built = await buildModelReference({
        model: MODEL,
        referencesDir: directory,
        config: { ...config(), referenceRetryBaseDelayMs: 1 },
        fetchFn,
        log: (message) => logs.push(message),
      })
      assert.equal(built.reference.probes.length, 100)
      assert.equal(attempts, 4)
      assert.equal(logs.some((message) => message.includes('skipping 10-probe stability batch')), true)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
}

test('reference build leaves a self-test batch unanswered when its retries run out', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-failing-self-test-'))
  let contrastChecked = false
  let failingProbe: string | null = null
  const logs: string[] = []
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    if (body.model === 'contrast-test') contrastChecked = true
    if (contrastChecked && body.model === 'upstream-test' && failingProbe === null) {
      failingProbe = prompt.split('\n').find((line) => PROBE_LINE_LABEL.test(line))?.replace(PROBE_LINE_LABEL, '') ?? null
    }
    if (body.model === 'upstream-test' && failingProbe !== null && prompt.includes(failingProbe)) {
      return response('overloaded', 503)
    }
    return response(successfulContent(body.model, prompt))
  }
  try {
    const built = await buildModelReference({
      model: MODEL,
      referencesDir: directory,
      config: { ...config({ referenceLayoutFilterPasses: 0 }), referenceRetryBaseDelayMs: 1 },
      fetchFn,
      log: (message) => logs.push(message),
    })
    assert.equal(built.reference.probes.length > 0, true)
    assert.equal(logs.some((message) => message.includes('-probe self-test batch')), true)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a rate limit that outlasts its retries still stops a reference build', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-throttled-'))
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    if (prompt.startsWith('Generate ')) return response(successfulContent('upstream-test', prompt))
    return new Response(JSON.stringify({ error: 'slow down' }), { status: 429, headers: { 'retry-after': '0' } })
  }
  try {
    await assert.rejects(buildModelReference({
      model: MODEL,
      referencesDir: directory,
      config: { ...config(), referenceRetryBaseDelayMs: 1, referenceBatchRetryCount: 0 },
      fetchFn,
      log: () => undefined,
    }))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a contrast batch that keeps failing loses only its own questions', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-failing-contrast-'))
  let failingPrompt: string | null = null
  const otherContrastPrompts = new Set<string>()
  const logs: string[] = []
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    if (body.model === 'contrast-test') {
      failingPrompt ??= prompt
      if (prompt === failingPrompt) return response('overloaded', 503)
      otherContrastPrompts.add(prompt)
    }
    return response(successfulContent(body.model, prompt))
  }
  try {
    const built = await buildModelReference({
      model: MODEL,
      referencesDir: directory,
      config: { ...config(), referenceRetryBaseDelayMs: 1 },
      fetchFn,
      log: (message) => logs.push(message),
    })
    assert.equal(built.reference.probes.length, 100)
    assert.equal(otherContrastPrompts.size > 0, true)
    assert.equal(logs.some((message) => message.includes('continuing with the next batch')), true)
    assert.equal(logs.some((message) => message.includes('unavailable')), false)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a contrast model whose batches all fail is given up after a few', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-dead-contrast-'))
  const failedPrompts = new Set<string>()
  const logs: string[] = []
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    if (body.model === 'contrast-test') {
      failedPrompts.add(prompt)
      return response('overloaded', 503)
    }
    return response(successfulContent(body.model, prompt))
  }
  try {
    await buildModelReference({
      model: MODEL,
      referencesDir: directory,
      config: { ...config(), referenceRetryBaseDelayMs: 1 },
      fetchFn,
      log: (message) => logs.push(message),
    }).catch(() => undefined)
    assert.equal(logs.some((message) => message.includes('contrast model contrast-test unavailable')), true)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('reference build skips a stability batch the model filters as sensitive', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-sensitive-stability-'))
  let refusedPrompt: string | null = null
  const logs: string[] = []
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as {
      model: string
      temperature: number
      messages: Array<{ content: string }>
    }
    const prompt = body.messages.at(-1)?.content ?? ''
    if (refusedPrompt === null && body.model === 'upstream-test' && !prompt.startsWith('Generate ') && body.temperature === 0) {
      refusedPrompt = prompt
    }
    if (prompt === refusedPrompt && body.temperature === 0) {
      // As OpenRouter relays Z.ai's content filter.
      return Response.json({
        choices: [{ message: { content: null }, finish_reason: 'stop', native_finish_reason: 'sensitive' }],
        usage: { prompt_tokens: 100, completion_tokens: 0 },
      })
    }
    return response(successfulContent(body.model, prompt))
  }
  try {
    const built = await buildModelReference({
      model: MODEL,
      referencesDir: directory,
      config: config(),
      fetchFn,
      log: (message) => logs.push(message),
    })
    assert.equal(built.reference.probes.length, 100)
    assert.equal(logs.some((message) => message.includes('skipping 10-probe stability batch')), true)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('reference build skips a stability batch the provider content filter refuses', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-filtered-stability-'))
  let refusedPrompt: string | null = null
  const logs: string[] = []
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as {
      model: string
      temperature: number
      messages: Array<{ content: string }>
    }
    const prompt = body.messages.at(-1)?.content ?? ''
    if (refusedPrompt === null && body.model === 'upstream-test' && !prompt.startsWith('Generate ') && body.temperature === 0) {
      refusedPrompt = prompt
    }
    if (prompt === refusedPrompt) {
      // As OpenRouter relays Alibaba's content filter.
      return Response.json(
        { error: { message: 'Provider returned error', code: 400, metadata: { raw: '{"error":{"code":"data_inspection_failed"}}' } } },
        { status: 400 },
      )
    }
    return response(successfulContent(body.model, prompt))
  }
  try {
    const built = await buildModelReference({
      model: MODEL,
      referencesDir: directory,
      config: config(),
      fetchFn,
      log: (message) => logs.push(message),
    })
    assert.equal(built.reference.probes.length, 100)
    assert.equal(logs.some((message) => message.includes('skipping 10-probe stability batch')), true)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a per-model reference limit of 1 is called out, other limits are not', () => {
  assert.match(referenceConcurrencyWarning({ referenceMaxConcurrentRequestsPerModel: 1 }) ?? '', /one batch at a time/)
  assert.equal(referenceConcurrencyWarning({ referenceMaxConcurrentRequestsPerModel: 2 }), null)
  assert.equal(referenceConcurrencyWarning({}), null)
  assert.equal(referenceConcurrencyWarning(undefined), null)
})

test('reference build adaptively isolates and caches a refused self-test probe', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-refused-self-test-'))
  let refusedSelfTestAttempts = 0
  let refusedProbeText: string | null = null
  const refusedBatchSizes: number[] = []
  const logs: string[] = []
  let contrastChecked = false
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as {
      model: string
      messages: Array<{ content: string }>
    }
    const prompt = body.messages.at(-1)?.content ?? ''
    const probeLines = prompt.split('\n').filter((line) => PROBE_LINE_LABEL.test(line))
    if (body.model === 'contrast-test') contrastChecked = true
    if (contrastChecked && body.model === 'upstream-test' && refusedProbeText === null) {
      refusedProbeText = probeLines[0]?.replace(PROBE_LINE_LABEL, '') ?? null
    }
    if (body.model === 'upstream-test'
      && refusedProbeText !== null
      && prompt.includes(refusedProbeText)) {
      refusedSelfTestAttempts += 1
      refusedBatchSizes.push(testPromptValues(prompt).length)
      return Response.json({
        choices: [{ message: { content: null }, finish_reason: 'content_filter', native_finish_reason: 'refusal' }],
        usage: { prompt_tokens: 100, completion_tokens: 1 },
      })
    }
    return response(successfulContent(body.model, prompt))
  }
  try {
    const built = await buildModelReference({
      model: MODEL,
      referencesDir: directory,
      config: config({ referenceLayoutFilterPasses: 0 }), // counts self-test calls; the layout filter has its own test
      fetchFn,
      log: (message) => logs.push(message),
    })
    assert.equal(built.reference.probes.length, 100)
    const refusedProbe = built.reference.probes.find((probe) => renderKbfProbeLine(probe) === refusedProbeText)!
    const refusedOutcome = built.reference.selfTest.outcomes.find((outcome) => outcome.probeId === refusedProbe.id)!
    const refusedRuns = refusedOutcome.answers.filter((answer) => answer === null).length
    assert.ok(refusedRuns >= 1)
    // Refused runs are unscored, exactly like a missing target answer.
    assert.deepEqual(
      refusedOutcome.matches.filter((_match, run) => refusedOutcome.answers[run] === null),
      new Array(refusedRuns).fill(null),
    )
    assert.equal(built.reference.selfTest.hamming, 0)
    assert.equal(built.reference.selfTest.total, 300 - refusedRuns)
    assert.equal(built.reference.selfTest.coverage, (300 - refusedRuns) / 300)
    assert.equal(refusedBatchSizes.some((size) => size > 1), true)
    assert.equal(refusedBatchSizes.includes(1), true)
    assert.equal(logs.some((message) => /splitting refused \d+-probe self-test batch/.test(message)), true)
    assert.equal(logs.some((message) => message.includes('skipping refused self-test probe')), true)
    const attemptsAfterFirstBuild = refusedSelfTestAttempts
    await buildModelReference({
      model: MODEL,
      referencesDir: directory,
      config: config({ referenceLayoutFilterPasses: 0 }), // counts self-test calls; the layout filter has its own test
      fetchFn,
      log: (message) => logs.push(message),
    })
    assert.equal(refusedSelfTestAttempts, attemptsAfterFirstBuild)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

// As OpenRouter relays Alibaba's content filter (`data_inspection_failed`).
const contentFilterRefusal = (): Response => Response.json(
  { error: { message: 'Provider returned error', code: 400, metadata: { raw: '{"error":{"code":"data_inspection_failed"}}' } } },
  { status: 400 },
)

test('reference build isolates a self-test probe the provider content filter refuses instead of failing', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-filtered-self-test-'))
  let refusedProbeText: string | null = null
  const refusedBatchSizes: number[] = []
  const logs: string[] = []
  let contrastChecked = false
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    const probeLines = prompt.split('\n').filter((line) => PROBE_LINE_LABEL.test(line))
    if (body.model === 'contrast-test') contrastChecked = true
    if (contrastChecked && body.model === 'upstream-test' && refusedProbeText === null) {
      refusedProbeText = probeLines[0]?.replace(PROBE_LINE_LABEL, '') ?? null
    }
    if (body.model === 'upstream-test' && refusedProbeText !== null && prompt.includes(refusedProbeText)) {
      refusedBatchSizes.push(testPromptValues(prompt).length)
      return contentFilterRefusal()
    }
    return response(successfulContent(body.model, prompt))
  }
  try {
    const built = await buildModelReference({
      model: MODEL,
      referencesDir: directory,
      config: config({ referenceLayoutFilterPasses: 0 }), // the layout filter has its own test
      fetchFn,
      log: (message) => logs.push(message),
    })
    assert.equal(built.reference.probes.length, 100)
    const refusedProbe = built.reference.probes.find((probe) => renderKbfProbeLine(probe) === refusedProbeText)!
    const refusedOutcome = built.reference.selfTest.outcomes.find((outcome) => outcome.probeId === refusedProbe.id)!
    const refusedRuns = refusedOutcome.answers.filter((answer) => answer === null).length
    assert.ok(refusedRuns >= 1)
    // Only the filtered question goes unscored; the rest of its batch still counts.
    assert.equal(built.reference.selfTest.hamming, 0)
    assert.equal(built.reference.selfTest.total, 300 - refusedRuns)
    assert.equal(refusedBatchSizes.some((size) => size > 1), true)
    assert.equal(refusedBatchSizes.includes(1), true)
    assert.equal(logs.some((message) => message.includes('skipping refused self-test probe')), true)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('the layout filter drops a probe the provider content filter refuses instead of failing the build', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-filtered-layout-'))
  let layoutPass = false
  let refusedProbeText: string | null = null
  const logs: string[] = []
  const log = (message: string): void => {
    logs.push(message)
    if (/^generation round \d+: .* selected$/.test(message)) layoutPass = true
    if (message.startsWith('layout filter:')) layoutPass = false
  }
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    if (layoutPass && body.model === 'upstream-test' && !prompt.startsWith('Generate ')) {
      refusedProbeText ??= prompt.split('\n').find((line) => PROBE_LINE_LABEL.test(line))?.replace(PROBE_LINE_LABEL, '') ?? null
      if (refusedProbeText !== null && prompt.includes(refusedProbeText)) return contentFilterRefusal()
    }
    return response(successfulContent(body.model, prompt))
  }
  try {
    const built = await buildModelReference({ model: MODEL, referencesDir: directory, config: config(), fetchFn, log })
    assert.notEqual(refusedProbeText, null)
    assert.equal(built.reference.probes.some((probe) => renderKbfProbeLine(probe) === refusedProbeText), false)
    assert.equal(logs.some((message) => message.includes('skipping refused self-test probe')), true)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('no-text length responses retry the batch with fresh requests before isolating a contrast', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-length-contrast-'))
  let lengthAttempts = 0
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    if (body.model === 'contrast-test') {
      lengthAttempts += 1
      return Response.json({
        choices: [{ message: { content: null }, finish_reason: 'length', native_finish_reason: 'length' }],
        usage: { prompt_tokens: 100, completion_tokens: 1600 },
      })
    }
    return response(successfulContent(body.model, prompt))
  }
  try {
    await assert.rejects(
      buildModelReference({
        model: MODEL,
        referencesDir: directory,
        config: config({ referenceMaxNoProgressRounds: 1 }),
        fetchFn,
      }),
      /made no progress/,
    )
    assert.equal(lengthAttempts, 3)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a paid reply without text is in the costs, although its question is asked again', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-empty-reply-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  let empty = 0
  const built = await buildModelReference({
    model: MODEL, referencesDir: directory, config: config({ referenceRetryBaseDelayMs: 1 }),
    fetchFn: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
      if (body.model !== 'contrast-test' || empty > 0) return response(successfulContent(body.model, body.messages.at(-1)?.content ?? ''))
      empty += 1
      return Response.json({ choices: [{ message: { content: null }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 20 } })
    },
  })
  const paid = await paidIn(directory)
  assert.equal(empty, 1)
  assert.deepEqual([built.cost.requestCount, built.cost.totalUsdMicros, paid.charges], [paid.requests, paid.usdMicros, paid.requests])
})

test('an intermittent no-text contrast batch is retried and later batches are still asked', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-flaky-contrast-'))
  const logs: string[] = []
  const contrastPrompts = new Map<string, number>()
  let emptyReplies = 0
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    if (body.model === 'contrast-test') {
      const seen = contrastPrompts.get(prompt) ?? 0
      contrastPrompts.set(prompt, seen + 1)
      if (contrastPrompts.size % 2 === 0 && seen < 3) {
        emptyReplies += 1
        return Response.json({
          choices: [{ message: { content: null }, finish_reason: 'length', native_finish_reason: 'length' }],
          usage: { prompt_tokens: 100, completion_tokens: 1600 },
        })
      }
    }
    return response(successfulContent(body.model, prompt))
  }
  try {
    const built = await buildModelReference({
      model: MODEL,
      referencesDir: directory,
      config: config(),
      fetchFn,
      log: (message) => logs.push(message),
    })
    assert.ok(emptyReplies > 0)
    assert.equal(logs.some((message) => message.includes('contrast model contrast-test unavailable')), false)
    const answered = built.answeredContrastModelsByProbeId!
    assert.equal(built.reference.probes.every((probe) => answered.get(probe.id)?.includes('contrast-test')), true)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('reference build isolates an unavailable contrast after its first terminal failure', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-gated-contrast-'))
  let gatedAttempts = 0
  const logs: string[] = []
  const value = config()
  value.models![MODEL]!.contrastModels = ['gated-contrast', 'contrast-test']
  value.referenceEndpoint!.contrastModelBank!['gated-contrast'] = {
    upstreamModel: 'gated-contrast',
    pricing: { inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.2 },
    capabilityRank: 2,
  }
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    if (body.model === 'gated-contrast') {
      gatedAttempts += 1
      return response(JSON.stringify({ error: { message: 'age confirmation required' } }), 403)
    }
    return response(successfulContent(body.model, prompt))
  }
  try {
    const built = await buildModelReference({
      model: MODEL,
      referencesDir: directory,
      config: value,
      fetchFn,
      log: (message) => logs.push(message),
    })
    assert.equal(built.reference.probes.length, 100)
    assert.equal(gatedAttempts, 1)
    assert.equal(logs.some((message) => message.includes('contrast model gated-contrast unavailable')), true)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('reference self-test repeats shuffled batches with prompt variants for each configured run', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-self-test-runs-'))
  let contrastChecked = false
  const selfTestRequests: Array<{ system: string; lines: string[] }> = []
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as {
      model: string
      temperature: number
      messages: Array<{ content: string }>
    }
    const prompt = body.messages.at(-1)?.content ?? ''
    if (body.model === 'contrast-test') contrastChecked = true
    if (contrastChecked && body.model === 'upstream-test' && body.temperature === 0 && prompt.includes('___')) {
      selfTestRequests.push({
        system: body.messages[0]!.content,
        lines: prompt.split('\n').filter((line) => PROBE_LINE_LABEL.test(line))
          .map((line) => line.replace(PROBE_LINE_LABEL, '')),
      })
    }
    return response(successfulContent(body.model, prompt))
  }
  try {
    const built = await buildModelReference({
      model: MODEL,
      referencesDir: directory,
      config: config({ referenceSelfTestRuns: 2 }),
      fetchFn,
    })
    const { reference } = built
    assert.equal(reference.probes.length, 100)
    assert.equal(reference.generator.params.selfTestRuns, 2)
    assert.equal(reference.selfTest.total, 200)
    assert.equal(reference.statisticalPowerEvidence.selfTotal, 200)
    assert.equal(reference.statisticalPowerEvidence.probeCount, 100)
    assert.equal(reference.selfTest.outcomes.every((outcome) => outcome.matches.length === 2
      && outcome.answers.length === 2), true)
    assert.ok(selfTestRequests.length > 0)
    assert.equal(selfTestRequests.every((request) => request.lines.length <= 10), true)
    assert.ok(new Set(selfTestRequests.map((request) => request.system)).size > 1)
    const buildOrder = new Map(reference.probes.map((probe, index) => [renderKbfProbeLine(probe), index]))
    assert.ok(selfTestRequests.some((request) => request.lines.some((line, index) => index > 0
      && buildOrder.get(line)! < buildOrder.get(request.lines[index - 1]!)!)), 'self-test must not keep build order')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('adaptive builder selects the first powered prefix', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-adaptive-'))
  // 14 pooled mismatches leave 100 probes (300 trials) just underpowered.
  let selfTestMismatchesRemaining = 14
  let contrastChecked = false
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as {
      model: string
      temperature: number
      __antseedReferenceCacheDomain?: string
      messages: Array<{ content: string }>
    }
    const prompt = body.messages.at(-1)?.content ?? ''
    if (prompt.includes('Reply with only the number 7')) return response('7')
    if (prompt.startsWith('Generate ')) return response(generatedCandidates(prompt))
    const values = testPromptValues(prompt)
    if (body.model === 'contrast-test') {
      contrastChecked = true
      return response(values.map((value, index) => `(${index + 1}) ${value + 100_000}`).join('\n'))
    }
    const selfTest = contrastChecked && body.model === 'upstream-test' && body.temperature === 0
    return response(values.map((value, index) => {
      const mismatch = selfTest && selfTestMismatchesRemaining > 0
      if (mismatch) selfTestMismatchesRemaining -= 1
      return `(${index + 1}) ${mismatch ? value + Math.max(10, Math.abs(value) * 0.2) : value}`
    }).join('\n'))
  }
  try {
    // Counts self-test mismatches; the layout filter (its own test) would use some of them up.
    const built = await buildModelReference({
      model: MODEL, referencesDir: directory, config: config({ referenceLayoutFilterPasses: 0 }), fetchFn,
    })
    assert.equal(built.reference.probes.length, 110)
    assert.equal(built.reference.selfTest.hamming, 14)
    assert.equal(built.reference.selfTest.total, 330)
    assert.equal(built.reference.statisticalPowerEvidence.probeCount, 110)
    assert.ok(built.reference.statisticalPower >= 0.9)
    assert.deepEqual(referenceEndpointRequest(built.reference), {
      reasoningStrategy: 'reasoning-effort-none',
      requestOverrides: { reasoning: { effort: 'none' } },
      requestOmissions: [],
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('adaptive builder generates more candidates when the next step is unavailable', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-grow-pool-'))
  const generationRounds = new Set<number>()
  const zeroTemperatureCalls = new Map<string, number>()
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as {
      model: string
      temperature: number
      messages: Array<{ content: string }>
    }
    const prompt = body.messages.at(-1)?.content ?? ''
    if (prompt.includes('Reply with only the number 7')) return response('7')
    if (prompt.startsWith('Generate ')) {
      const round = Number(prompt.match(/generation round (\d+)/)?.[1])
      const batch = Number(prompt.match(/batch (\d+)/)?.[1])
      generationRounds.add(round)
      const offset = (round - 1) * 10_000 + (batch - 1) * 100
      return response(JSON.stringify(Array.from({ length: 7 }, (_, index) => {
        const value = offset + index + 1
        return {
          name: `stable fact ${value}`,
          domain: 'test',
          template: `The stable specialist test value ${value} is ___.`,
          consensus: value,
          range: [0, 100_000],
          tolerance: { mode: 'absolute', value: 0 },
        }
      })))
    }
    const values = testPromptValues(prompt)
    if (body.model === 'contrast-test') {
      return response(values.map((value, index) => `(${index + 1}) ${value + 100_000}`).join('\n'))
    }
    const zeroCall = body.temperature === 0 ? (zeroTemperatureCalls.get(prompt) ?? 0) + 1 : 0
    if (body.temperature === 0) zeroTemperatureCalls.set(prompt, zeroCall)
    return response(values.map((value, index) => `(${index + 1}) ${value}`).join('\n'))
  }
  try {
    const built = await buildModelReference({
      model: MODEL,
      referencesDir: directory,
      config: config({ referenceMinimumProbeCount: 110, referenceMaximumProbeCount: 110 }),
      fetchFn,
    })
    assert.equal(built.reference.probes.length, 110)
    assert.deepEqual([...generationRounds], [1, 2])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('underpowered 500-probe maximum preserves the previous reference', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-underpowered-'))
  const path = join(directory, `${MODEL}.json`)
  await mkdir(directory, { recursive: true })
  await writeFile(path, 'existing-reference')
  let contrastChecked = false
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as {
      model: string
      temperature: number
      __antseedReferenceCacheDomain?: string
      messages: Array<{ content: string }>
    }
    const prompt = body.messages.at(-1)?.content ?? ''
    if (prompt.includes('Reply with only the number 7')) return response('7')
    if (prompt.startsWith('Generate ')) return response(generatedCandidates(prompt))
    const values = testPromptValues(prompt)
    if (body.model === 'contrast-test') {
      contrastChecked = true
      return response(values.map((value, index) => `(${index + 1}) ${value + 100_000}`).join('\n'))
    }
    const selfTest = contrastChecked && body.model === 'upstream-test' && body.temperature === 0
    return response(values.map((value, index) => (
      `(${index + 1}) ${selfTest && index === 0 ? value + 0.5 : value}`
    )).join('\n'))
  }
  try {
    await assert.rejects(buildModelReference({
      model: MODEL,
      referencesDir: directory,
      config: config({ referenceMinimumStatisticalPower: 1 }),
      fetchFn,
    }), /underpowered at 500 probes/)
    assert.equal(await readFile(path, 'utf8'), 'existing-reference')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('collector generates until target and accepts probes distinguishing any contrast', async () => {
  let generated = 0
  const query = async (model: string, body: Record<string, unknown>): Promise<string> => {
    const messages = body.messages as Array<{ content: string }>
    const prompt = messages.at(-1)?.content ?? ''
    if (prompt.startsWith('Generate ')) {
      const count = Number(prompt.match(/^Generate (?:exactly )?(\d+)/)?.[1])
      return JSON.stringify(Array.from({ length: count }, () => {
        generated += 1
        return {
          name: `collector fact ${generated}`,
          domain: 'test',
          template: `The stable collector test value ${generated} is ___.`,
          consensus: generated,
          range: [0, 1000],
          tolerance: { mode: 'absolute', value: 0 },
        }
      }))
    }
    const values = testPromptValues(prompt)
    return values.map((value, index) => {
      const differs = model === 'contrast-a' ? value % 2 === 1 : model === 'contrast-b' && value % 2 === 0
      return `(${index + 1}) ${differs ? value + 100 : value}`
    }).join('\n')
  }

  const collected = await collectReferenceProbes({
    model: 'reference-model',
    contrastModels: ['contrast-a', 'contrast-b'],
    targetCount: 4,
    candidateCountPerRound: 2,
    query: referenceQuery(query),
  })

  assert.equal(generated, 4)
  assert.equal(collected.probes.length, 4)
  assert.deepEqual(collected.distinguishingProbeIdsByModel.get('contrast-a'), [
    collected.probes[0]!.id,
    collected.probes[2]!.id,
  ])
  assert.deepEqual(collected.distinguishingProbeIdsByModel.get('contrast-b'), [
    collected.probes[1]!.id,
    collected.probes[3]!.id,
  ])
})

test('collector stops after repeated rounds without progress', async () => {
  let generationRequests = 0
  const query = async (_model: string, body: Record<string, unknown>): Promise<string> => {
    const messages = body.messages as Array<{ content: string }>
    const prompt = messages.at(-1)?.content ?? ''
    if (prompt.startsWith('Generate ')) {
      generationRequests += 1
      return JSON.stringify([{
        name: 'duplicate fact',
        domain: 'test',
        template: 'The stable duplicate collector value is ___.',
        consensus: 1,
        range: [0, 10],
        tolerance: { mode: 'absolute', value: 0 },
      }])
    }
    return '(1) 1'
  }

  await assert.rejects(collectReferenceProbes({
    model: 'reference-model',
    contrastModels: [],
    targetCount: 2,
    candidateCountPerRound: 1,
    maxNoProgressRounds: 2,
    query: referenceQuery(query),
  }), /made no progress for 2 rounds/)
  assert.equal(generationRequests, 3)
})

test('collector never returns probes that are already banked', async () => {
  const banked = { id: '', name: 'banked fact', domain: 'test', template: 'The banked collector value is ___.',
    consensus: 1, range: [0, 10] as [number, number], tolerance: { mode: 'absolute' as const, value: 0 } }
  let generationRequests = 0
  let bankedId = ''
  const query = async (_model: string, body: Record<string, unknown>): Promise<string> => {
    const messages = body.messages as Array<{ content: string }>
    const prompt = messages.at(-1)?.content ?? ''
    if (prompt.startsWith('Generate ')) {
      generationRequests += 1
      return JSON.stringify([{ ...banked, id: undefined }])
    }
    return '(1) 1'
  }
  const firstRun = await collectReferenceProbes({
    model: 'reference-model', contrastModels: [], targetCount: 1, candidateCountPerRound: 1, query: referenceQuery(query),
  })
  bankedId = firstRun.probes[0]!.id
  generationRequests = 0
  await assert.rejects(collectReferenceProbes({
    model: 'reference-model', contrastModels: [], targetCount: 1, candidateCountPerRound: 1,
    maxNoProgressRounds: 1, query: referenceQuery(query), excludedProbeIds: new Set([bankedId]),
  }), /made no progress/)
  assert.ok(generationRequests >= 1)
})

test('collector rejects certified consensus values outside the declared range', async () => {
  let generationRound = 0
  const query = async (_model: string, body: Record<string, unknown>): Promise<string> => {
    const messages = body.messages as Array<{ content: string }>
    const prompt = messages.at(-1)?.content ?? ''
    if (prompt.startsWith('Generate ')) {
      generationRound += 1
      return JSON.stringify([{
        name: `range fact ${generationRound}`,
        domain: 'test',
        template: `The range collector value ${generationRound} is ___.`,
        consensus: 5,
        range: [0, 10],
        tolerance: { mode: 'absolute', value: 20 },
      }])
    }
    const value = Number(prompt.match(/range fact (\d+)/)?.[1])
    return `(1) ${value === 1 ? 700 : 5}`
  }

  const collected = await collectReferenceProbes({
    model: 'reference-model',
    contrastModels: [],
    targetCount: 1,
    candidateCountPerRound: 1,
    query: referenceQuery(query),
  })
  assert.equal(generationRound, 2)
  assert.equal(collected.probes[0]?.consensus, 5)
})

test('collector applies rounded agreement for canonical absolute domains', async () => {
  const stabilityAnswers = new Map([
    ['stability-0', 100],
    ['stability-1', 100.4],
    ['stability-2', 99.6],
  ])
  const query = async (_model: string, body: Record<string, unknown>): Promise<string> => {
    const messages = body.messages as Array<{ content: string }>
    const prompt = messages.at(-1)?.content ?? ''
    if (prompt.startsWith('Generate ')) return 'test compound | 100'
    const cacheDomain = String(body.__antseedReferenceCacheDomain ?? '')
    return `(1) ${String(stabilityAnswers.get(cacheDomain) ?? 100)}`
  }

  const collected = await collectReferenceProbes({
    model: 'reference-model',
    contrastModels: [],
    targetCount: 1,
    candidateCountPerRound: 1,
    query: referenceQuery(query),
  })

  assert.equal(collected.probes.length, 1)
  assert.equal(collected.probes[0]?.domain, 'chemistry_bp')
  assert.equal(collected.probes[0]?.consensus, 100)
  assert.deepEqual(collected.probes[0]?.enrollmentEvidence, {
    temperatures: [0, 0.7, 0.7],
    answers: [100, 100.4, 99.6],
    rule: 'rounded-exact-agreement',
  })
})

test('collector never requests excluded canonical domains', async () => {
  const requestedDomains = new Set<string>()
  const query = async (model: string, body: Record<string, unknown>): Promise<string> => {
    const messages = body.messages as Array<{ content: string }>
    const prompt = messages.at(-1)?.content ?? ''
    const domain = prompt.match(/canonical KBF domain ([a-z_]+)/)?.[1]
    if (domain) requestedDomains.add(domain)
    return successfulContent(model, prompt)
  }

  const collected = await collectReferenceProbes({
    model: 'reference-model',
    contrastModels: [],
    excludedDomains: ['medical'],
    targetCount: 1,
    candidateCountPerRound: 15,
    query: referenceQuery(query),
  })

  assert.equal(requestedDomains.has('medical'), false)
  assert.equal(requestedDomains.size, 14)
  assert.equal(collected.probes.some((probe) => probe.domain === 'medical'), false)
})

test('collector stability requests never mix canonical domains', async () => {
  const stabilityDomains: Array<Set<string>> = []
  const valueForDomain = (domain: string): number => ['programming', 'chinese_internet'].includes(domain) ? 2000 : 100
  const query = async (_model: string, body: Record<string, unknown>): Promise<string> => {
    const messages = body.messages as Array<{ content: string }>
    const prompt = messages.at(-1)?.content ?? ''
    if (prompt.startsWith('Generate ')) {
      const domain = prompt.match(/canonical KBF domain ([a-z_]+)/)?.[1]
      return `${domain} fact | ${valueForDomain(domain ?? '')}`
    }
    const matchedDomains = [...prompt.matchAll(/\b([a-z_]+) fact\b/g)].map((match) => match[1]!)
    const domains = new Set(matchedDomains)
    stabilityDomains.push(domains)
    return matchedDomains.map((domain, index) => `(${index + 1}) ${valueForDomain(domain)}`).join('\n')
  }

  await collectReferenceProbes({
    model: 'reference-model',
    contrastModels: [],
    targetCount: 1,
    candidateCountPerRound: 15,
    query: referenceQuery(query),
  })

  assert.equal(stabilityDomains.length, 45)
  assert.equal(stabilityDomains.every((domains) => domains.size === 1), true)
})

test('collector rejects decimal disagreement in exact-match domains', async () => {
  const query = async (_model: string, body: Record<string, unknown>): Promise<string> => {
    const messages = body.messages as Array<{ content: string }>
    const prompt = messages.at(-1)?.content ?? ''
    if (prompt.startsWith('Generate ')) {
      return prompt.includes('domain biology') ? 'test organism | 100' : ''
    }
    const cacheDomain = String(body.__antseedReferenceCacheDomain ?? '')
    if (cacheDomain === 'stability-1') return '(1) 100.5'
    if (cacheDomain === 'stability-2') return '(1) 99.4'
    return '(1) 100'
  }

  await assert.rejects(collectReferenceProbes({
    model: 'reference-model',
    contrastModels: [],
    targetCount: 1,
    candidateCountPerRound: 5,
    maxNoProgressRounds: 1,
    query: referenceQuery(query),
  }), /made no progress for 1 rounds/)
})

test('collector rejects consistently non-integral answers in exact-match domains', async () => {
  const query = async (_model: string, body: Record<string, unknown>): Promise<string> => {
    const messages = body.messages as Array<{ content: string }>
    const prompt = messages.at(-1)?.content ?? ''
    if (prompt.startsWith('Generate ')) return prompt.includes('domain biology') ? 'test organism | 100' : ''
    return '(1) 100.4'
  }

  await assert.rejects(collectReferenceProbes({
    model: 'reference-model',
    contrastModels: [],
    targetCount: 1,
    candidateCountPerRound: 5,
    maxNoProgressRounds: 1,
    query: referenceQuery(query),
  }), /made no progress for 1 rounds/)
})

test('collector rejects relative-domain stability spread above two percent', async () => {
  let stabilityAsks = 0
  const query = async (_model: string, body: Record<string, unknown>): Promise<string> => {
    const messages = body.messages as Array<{ content: string }>
    const prompt = messages.at(-1)?.content ?? ''
    if (prompt.startsWith('Generate ')) return prompt.includes('domain medical') ? 'test medicine | 100' : ''
    const cacheDomain = String(body.__antseedReferenceCacheDomain ?? '')
    if (cacheDomain.startsWith('stability-')) stabilityAsks += 1
    if (cacheDomain === 'stability-1') return '(1) 103'
    if (cacheDomain === 'stability-2') return '(1) 97'
    return '(1) 100'
  }

  await assert.rejects(collectReferenceProbes({
    model: 'reference-model',
    contrastModels: [],
    targetCount: 1,
    // One candidate per domain, so the medical domain is asked for its fact (with five, only the first five domains are).
    candidateCountPerRound: CANONICAL_KBF_DOMAINS.length,
    maxNoProgressRounds: 1,
    query: referenceQuery(query),
  }), /made no progress for 1 rounds/)
  assert.ok(stabilityAsks > 0, 'the medical candidate was tested for stability and rejected for its spread')
})

test('collector independently shuffles every stability pass and preserves probe alignment', async () => {
  const passOrders: string[][] = []
  let shuffleCalls = 0
  const query = async (_model: string, body: Record<string, unknown>): Promise<string> => {
    const messages = body.messages as Array<{ content: string }>
    const prompt = messages.at(-1)?.content ?? ''
    if (prompt.startsWith('Generate ')) return 'first organism | 10\nsecond organism | 20'
    const names = [...prompt.matchAll(/of (first organism|second organism) is/g)].map((match) => match[1]!)
    passOrders.push(names)
    return names.map((name, index) => `(${index + 1}) ${name === 'first organism' ? 10 : 20}`).join('\n')
  }
  const shuffle = <T>(values: readonly T[]): T[] => {
    shuffleCalls += 1
    return shuffleCalls % 2 === 0 ? [...values].reverse() : [...values]
  }

  const collected = await collectReferenceProbes({
    model: 'reference-model',
    contrastModels: [],
    excludedDomains: [
      'chemistry_bp', 'chemistry_mp', 'physics', 'astronomy', 'math', 'programming', 'medical',
      'crypto_params', 'chinese_history', 'chinese_geography', 'chinese_literature',
      'chinese_internet', 'internet_culture', 'pop_culture',
    ],
    targetCount: 2,
    candidateCountPerRound: 2,
    query: referenceQuery(query),
    shuffle,
  })

  assert.equal(shuffleCalls, 3)
  assert.deepEqual(passOrders, [
    ['first organism', 'second organism'],
    ['second organism', 'first organism'],
    ['first organism', 'second organism'],
  ])
  assert.deepEqual(collected.probes.map((probe) => probe.consensus), [10, 20])
})

test('reference requests retry new-account throttles with queued same-model work', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-retry-'))
  const rateLimitedStabilityAttempts: number[] = []
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as {
      model: string
      temperature: number
      messages: Array<{ content: string }>
    }
    const prompt = body.messages.at(-1)?.content ?? ''
    if (body.model === 'upstream-test' && !prompt.startsWith('Generate ') && body.temperature === 0) {
      rateLimitedStabilityAttempts.push(Date.now())
      if (rateLimitedStabilityAttempts.length === 1) {
        return new Response(JSON.stringify({ error: 'Rate limit exceeded: new-account-rpm/upstream-test' }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '0.001' },
        })
      }
    }
    return response(successfulContent(body.model, prompt))
  }
  try {
    const value = config()
    const built = await buildModelReference({
      model: MODEL,
      referencesDir: directory,
      config: value,
      fetchFn,
      requestLimiter: createReferenceRequestLimiter(value, {
        newAccountMinimumRequestIntervalMs: 1,
        newAccountRateLimitCooldownMs: 20,
      }),
    })
    assert.equal(built.reference.probes.length, 100)
    assert.ok(rateLimitedStabilityAttempts.length >= 2)
    assert.ok(rateLimitedStabilityAttempts[1]! - rateLimitedStabilityAttempts[0]! >= 15)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('reference requests retry nested Undici socket failures', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-socket-retry-'))
  let socketFailures = 0
  const logs: string[] = []
  const fetchFn: typeof fetch = async (_url, init) => {
    if (socketFailures === 0) {
      socketFailures += 1
      const cause = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })
      throw new TypeError('terminated', { cause })
    }
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    return response(successfulContent(body.model, prompt))
  }
  try {
    const built = await buildModelReference({
      model: MODEL,
      referencesDir: directory,
      config: config(),
      fetchFn,
      log: (message) => logs.push(message),
    })
    assert.equal(built.reference.probes.length, 100)
    assert.equal(socketFailures, 1)
    assert.equal(logs.some((message) => message.includes('reference request retry') && message.includes('terminated')), true)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a 429 without Retry-After backs off for seconds, not milliseconds', () => {
  // A provider rate limit outlasts 0.5-2 s waits: quick retries all hit it.
  const providerThrottle = new ReferenceEndpointError(429, null, '{"error":{"message":"Provider returned error","code":429}}')
  assert.deepEqual([1, 2, 3, 4].map((attempt) => retryDelayMs(providerThrottle, 500, attempt)), [10_000, 20_000, 40_000, 60_000])
  // A Retry-After the endpoint sends is honoured as before.
  assert.equal(retryDelayMs(new ReferenceEndpointError(429, 1_500, 'slow down'), 500, 1), 1_500)
  // Other retryable errors keep the short backoff.
  assert.deepEqual([1, 2, 3].map((attempt) => retryDelayMs(new ReferenceEndpointError(503, null, 'busy'), 500, attempt)), [500, 1_000, 2_000])
})

test('a 200 whose body is only keep-alive whitespace is retried, not fatal', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-blank-body-'))
  let blankBodies = 0
  const logs: string[] = []
  const fetchFn: typeof fetch = async (_url, init) => {
    if (blankBodies === 0) {
      blankBodies += 1
      // OpenRouter pads a slow non-streaming answer with whitespace; a dropped upstream leaves only that.
      return new Response('\n\n   \n', { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    return response(successfulContent(body.model, prompt))
  }
  try {
    const built = await buildModelReference({
      model: MODEL,
      referencesDir: directory,
      config: config(),
      fetchFn,
      log: (message) => logs.push(message),
    })
    assert.equal(built.reference.probes.length, 100)
    assert.equal(blankBodies, 1)
    assert.equal(logs.some((message) => message.includes('reference request retry') && message.includes('not valid JSON')), true)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('reference builds enforce the physical request budget', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-budget-'))
  const budgetedConfig = { ...config(), referenceMaxRequestsPerBuild: 1 }
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    return response(successfulContent(body.model, prompt))
  }
  try {
    await assert.rejects(
      buildModelReference({ model: MODEL, referencesDir: directory, config: budgetedConfig, fetchFn }),
      /request budget exhausted \(1\)/,
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a run\'s new-request budget stops the build; the next run continues it from the checkpoint', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-run-budget-'))
  const budgetedConfig = { ...config(), referenceMaxRequestsPerBuild: 10_000 }
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    return response(successfulContent(body.model, prompt))
  }
  const logs: string[] = []
  const build = (maxNewRequests?: number) => buildModelReference({
    model: MODEL, referencesDir: directory, config: budgetedConfig, fetchFn, log: (line) => logs.push(line),
    ...(maxNewRequests === undefined ? {} : { maxNewRequests }),
  })
  try {
    await assert.rejects(build(1), /request budget exhausted for this run \(1 new requests\)/)
    // Running out is not a discovery finding: no route fell back to 'bare' because of it.
    assert.equal(logs.some((line) => line.includes("continuing with 'bare'")), false, logs.join('\n'))
    // The next run replays the first run's answer and gets one new request of its own.
    await assert.rejects(build(1), /request budget exhausted for this run \(1 new requests\)/)
    assert.ok(logs.some((line) => /continues from its checkpoint: 1 requests/.test(line)), logs.join('\n'))
    // With enough budget the build finishes from where the earlier runs stopped.
    const built = await build(10_000)
    assert.ok(built.reference.probes.length > 0)
    assert.ok(logs.some((line) => /continu\w+ from (the|its) checkpoint: [2-9]\d* /.test(line)), logs.join('\n'))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('failed builds resume cached reference responses', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-resume-'))
  const promptCalls = new Map<string, number>()
  let failSecondCandidateBatch = true
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    promptCalls.set(prompt, (promptCalls.get(prompt) ?? 0) + 1)
    if (failSecondCandidateBatch && prompt.includes('domain chemistry_mp') && prompt.includes('batch 1')) {
      failSecondCandidateBatch = false
      return response('invalid request', 400)
    }
    return response(successfulContent(body.model, prompt))
  }
  try {
    await assert.rejects(buildModelReference({ model: MODEL, referencesDir: directory, config: config(), fetchFn }), /reference endpoint 400/)
    await buildModelReference({ model: MODEL, referencesDir: directory, config: config(), fetchFn })
    const firstCandidatePrompt = [...promptCalls.keys()].find((prompt) => prompt.includes('generation round 1, batch 1'))!
    assert.equal(promptCalls.get(firstCandidatePrompt), 1)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('domain exclusions preserve safe exact-request checkpoint responses', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-domain-resume-'))
  const promptCalls = new Map<string, number>()
  let failSecondCandidateBatch = true
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    promptCalls.set(prompt, (promptCalls.get(prompt) ?? 0) + 1)
    if (failSecondCandidateBatch && prompt.includes('domain chemistry_mp') && prompt.includes('batch 1')) {
      failSecondCandidateBatch = false
      return response('invalid request', 400)
    }
    return response(successfulContent(body.model, prompt))
  }
  try {
    await assert.rejects(buildModelReference({ model: MODEL, referencesDir: directory, config: config(), fetchFn }))
    const medicalPrompt = [...promptCalls.keys()].find((prompt) => prompt.includes('domain medical'))!
    const reusablePrompt = [...promptCalls.keys()].find((prompt) => prompt.includes('domain chemistry_bp'))!
    const excludedConfig = config()
    excludedConfig.models![MODEL]!.excludedDomains = ['medical']
    await buildModelReference({ model: MODEL, referencesDir: directory, config: excludedConfig, fetchFn })
    assert.equal(promptCalls.get(medicalPrompt), 1)
    assert.equal(promptCalls.get(reusablePrompt), 1)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('checkpoint compatibility invalidates changed sizing policies', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-policy-checkpoint-'))
  let failSecondCandidateBatch = true
  const promptCalls = new Map<string, number>()
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    promptCalls.set(prompt, (promptCalls.get(prompt) ?? 0) + 1)
    if (failSecondCandidateBatch && prompt.includes('domain chemistry_mp') && prompt.includes('batch 1')) {
      failSecondCandidateBatch = false
      return response('invalid request', 400)
    }
    return response(successfulContent(body.model, prompt))
  }
  try {
    await assert.rejects(buildModelReference({ model: MODEL, referencesDir: directory, config: config(), fetchFn }))
    await buildModelReference({
      model: MODEL,
      referencesDir: directory,
      config: config({ referenceMinimumStatisticalPower: 0.91 }),
      fetchFn,
    })
    const firstCandidatePrompt = [...promptCalls.keys()].find((prompt) => prompt.includes('generation round 1, batch 1'))!
    assert.equal(promptCalls.get(firstCandidatePrompt), 2)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('checkpoint compatibility invalidates changed Antseed target routes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-route-checkpoint-'))
  const promptCalls = new Map<string, number>()
  let failSecondCandidateBatch = true
  const value = config()
  value.models![MODEL]!.referenceRoute = {
    type: 'antseed', service: 'fable-5-coding-only', peerId: '56'.repeat(20),
    pricing: { inputUsdPerMillion: 0.45, outputUsdPerMillion: 1.15 },
  }
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    promptCalls.set(prompt, (promptCalls.get(prompt) ?? 0) + 1)
    if (failSecondCandidateBatch && prompt.includes('domain chemistry_mp') && prompt.includes('batch 1')) {
      failSecondCandidateBatch = false
      return response('invalid request', 400)
    }
    const logicalModel = body.model.startsWith('fable-') ? 'upstream-test' : body.model
    return response(successfulContent(logicalModel, prompt))
  }
  try {
    await assert.rejects(buildModelReference({
      model: MODEL, referencesDir: directory, config: value, buyerProxyPort: 8377, fetchFn,
    }))
    value.models![MODEL]!.referenceRoute = {
      type: 'antseed', service: 'fable-5-reference-v2', peerId: '78'.repeat(20),
      pricing: { inputUsdPerMillion: 0.5, outputUsdPerMillion: 1.25 },
    }
    await buildModelReference({
      model: MODEL, referencesDir: directory, config: value, buyerProxyPort: 8378, fetchFn,
    })
    const firstCandidatePrompt = [...promptCalls.keys()].find((prompt) => prompt.includes('generation round 1, batch 1'))!
    assert.equal(promptCalls.get(firstCandidatePrompt), 2)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('failed builds preserve an existing reference file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-preserve-'))
  const path = join(directory, `${MODEL}.json`)
  await mkdir(directory, { recursive: true })
  await writeFile(path, 'existing-reference')
  try {
    await assert.rejects(buildModelReference({
      model: MODEL,
      referencesDir: directory,
      config: config(),
      fetchFn: async () => response('missing content', 400),
    }), /reference endpoint 400/)
    assert.equal(await readFile(path, 'utf8'), 'existing-reference')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('reference checkpoint writes recover after a failed write', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-reference-checkpoint-'))
  try {
    const path = join(dir, 'checkpoint.json')
    const checkpoint = await ReferenceBuildCheckpoint.open(path, 'compat-hash')

    // Replace the checkpoint file with a non-empty directory so the atomic
    // rename fails for the next write.
    await rm(path)
    await mkdir(path)
    await writeFile(join(path, 'blocker'), '')
    await assert.rejects(checkpoint.reserveRequest(10))

    await rm(path, { recursive: true })
    await checkpoint.reserveRequest(10)
    const saved = JSON.parse(await readFile(path, 'utf8')) as { requestsUsed: number }
    assert.equal(saved.requestsUsed, 2)

    await assert.rejects(checkpoint.reserveRequest(2), /budget exhausted/)
    await checkpoint.delete('missing-key')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

function providerResponse(content: string, provider: string): Response {
  return new Response(JSON.stringify({
    provider,
    choices: [{ message: { content } }],
    usage: { prompt_tokens: 100, completion_tokens: 20 },
  }), { headers: { 'content-type': 'application/json' } })
}

test('reference build pins the target upstream provider and records it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-provider-pin-'))
  const value = config()
  value.models![MODEL]!.referenceProvider = { order: ['Provider-A'] }
  const requestBodies: Array<Record<string, unknown>> = []
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown> & {
      model: string
      messages: Array<{ content: string }>
    }
    requestBodies.push(body)
    const prompt = body.messages.at(-1)?.content ?? ''
    return providerResponse(successfulContent(body.model, prompt), body.model === 'upstream-test' ? 'Provider-A' : 'Other')
  }
  try {
    const built = await buildModelReference({ model: MODEL, referencesDir: directory, config: value, fetchFn })
    const targetBodies = requestBodies.filter((body) => body.model === 'upstream-test')
    const contrastBodies = requestBodies.filter((body) => body.model === 'contrast-test')
    assert.equal(targetBodies.length > 0, true)
    assert.equal(targetBodies.every((body) => JSON.stringify(body.provider) === JSON.stringify({
      order: ['Provider-A'],
      allow_fallbacks: false,
    })), true)
    assert.equal(contrastBodies.every((body) => body.provider === undefined), true)
    assert.deepEqual(built.reference.generator.params.referenceProvider, {
      pinned: { order: ['Provider-A'], allowFallbacks: false },
      served: ['Provider-A'],
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a pinned endpoint tag matches the provider name OpenRouter reports', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-provider-tag-'))
  const value = config()
  value.models![MODEL]!.referenceProvider = { order: ['provider-a/prime'] }
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    return providerResponse(successfulContent(body.model, body.messages.at(-1)?.content ?? ''), body.model === 'upstream-test' ? 'Provider A' : 'Other')
  }
  try {
    const built = await buildModelReference({ model: MODEL, referencesDir: directory, config: value, fetchFn })
    assert.deepEqual((built.reference.generator.params.referenceProvider as { served?: string[] }).served, ['Provider A'])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a new OpenRouter bank uses the built-in provider pin; a bank built unpinned stays unpinned', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-builtin-pin-'))
  setAuditedModelsForTesting({ [MODEL]: { upstreamModel: 'upstream-test', contrastModels: [], referenceProvider: ['maker/fp8'] } })
  const openRouter = () => {
    const value = config()
    value.referenceEndpoint!.baseUrl = 'https://openrouter.ai/api/v1'
    return value
  }
  const bodies: Array<Record<string, unknown>> = []
  const fetchFn: typeof fetch = async (url, init) => {
    if (String(url).endsWith('/endpoints')) return Response.json({ data: { endpoints: [{ tag: 'maker/fp8', quantization: 'fp8' }] } })
    const body = JSON.parse(String(init?.body)) as Record<string, unknown> & { model: string; messages: Array<{ content: string }> }
    bodies.push(body)
    return providerResponse(successfulContent(body.model, body.messages.at(-1)?.content ?? ''), body.model === 'upstream-test' ? 'Maker' : 'Other')
  }
  try {
    const pinned = await buildModelReference({ model: MODEL, referencesDir: join(directory, 'new'), config: openRouter(), fetchFn })
    const targetBodies = bodies.filter((body) => body.model === 'upstream-test')
    assert.ok(targetBodies.length > 0)
    for (const body of targetBodies) assert.deepEqual(body.provider, { order: ['maker/fp8'], allow_fallbacks: false })
    assert.deepEqual(pinned.reference.generator.params.referenceProvider, {
      pinned: { order: ['maker/fp8'], allowFallbacks: false },
      served: ['Maker'],
    })

    // A bank enrolled before the built-in pin keeps being extended unpinned, so its measurements stay comparable.
    setAuditedModelsForTesting({ [MODEL]: { upstreamModel: 'upstream-test', contrastModels: [] } })
    const unpinned = await buildModelReference({ model: MODEL, referencesDir: join(directory, 'old'), config: openRouter(), fetchFn })
    await unpinned.finalize()
    setAuditedModelsForTesting({ [MODEL]: { upstreamModel: 'upstream-test', contrastModels: [], referenceProvider: ['maker/fp8'] } })
    bodies.length = 0
    const extended = await buildModelReference({
      model: MODEL, referencesDir: join(directory, 'extended'), config: openRouter(), fetchFn,
      settingsReference: unpinned.reference,
    })
    assert.equal(bodies.filter((body) => body.model === 'upstream-test').every((body) => body.provider === undefined), true)
    assert.equal((extended.reference.generator.params.referenceProvider as { pinned: unknown }).pinned, null)

    // Provider routing is an OpenRouter feature: other endpoints get no built-in pin.
    bodies.length = 0
    await buildModelReference({ model: MODEL, referencesDir: join(directory, 'other'), config: config(), fetchFn })
    assert.equal(bodies.every((body) => body.provider === undefined), true)
  } finally {
    setAuditedModelsForTesting({ [MODEL]: { upstreamModel: 'upstream-test', contrastModels: [] } })
    await rm(directory, { recursive: true, force: true })
  }
})

test('a new bank\'s pin leaves out providers OpenRouter no longer lists; an extended bank keeps its pin, an unreadable listing the configured one', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-listed-pin-'))
  const builtIn = (order: string[]) => setAuditedModelsForTesting({ [MODEL]: { upstreamModel: 'upstream-test', contrastModels: [], referenceProvider: order } })
  const openRouter = () => {
    const value = config()
    value.referenceEndpoint!.baseUrl = 'https://openrouter.ai/api/v1'
    return value
  }
  // The pinned provider left the model; OpenRouter answers a request pinned to it alone with a 404.
  let listing = () => Response.json({ data: { endpoints: [
    { tag: 'other/fp4', quantization: 'fp4' }, { tag: 'maker/fp8/eu', quantization: 'fp8' }, { tag: 'maker/fp8', quantization: 'fp8' },
  ] } })
  const listed: string[] = []
  const bodies: Array<Record<string, unknown>> = []
  const fetchFn: typeof fetch = async (url, init) => {
    if (String(url).endsWith('/endpoints')) {
      listed.push(String(url))
      return listing()
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown> & { model: string; messages: Array<{ content: string }> }
    bodies.push(body)
    const order = (body.provider as { order?: string[] } | undefined)?.order ?? []
    if (body.model === 'upstream-test' && order.every((provider) => provider === 'gone/fp8')) {
      return Response.json({ error: { message: 'No endpoints found for upstream-test' } }, { status: 404 })
    }
    return providerResponse(successfulContent(body.model, body.messages.at(-1)?.content ?? ''), body.model === 'upstream-test' ? 'Maker' : 'Other')
  }
  const targetOrders = () => bodies.filter((body) => body.model === 'upstream-test')
    .map((body) => (body.provider as { order?: string[] } | undefined)?.order)
  const logs: string[] = []
  const log = (message: string) => logs.push(message)
  try {
    builtIn(['gone/fp8'])
    const built = await buildModelReference({ model: MODEL, referencesDir: join(directory, 'new'), config: openRouter(), fetchFn, log })
    await built.finalize()
    assert.deepEqual(listed, ['https://openrouter.ai/api/v1/models/upstream-test/endpoints'])
    assert.ok(targetOrders().length > 0)
    for (const order of targetOrders()) assert.deepEqual(order, ['maker/fp8'])
    assert.deepEqual((built.reference.generator.params.referenceProvider as { pinned: unknown }).pinned, { order: ['maker/fp8'], allowFallbacks: false })
    assert.ok(logs.includes('OpenRouter no longer lists gone/fp8 for upstream-test; pinning maker/fp8 instead'), logs.join('\n'))

    // More builds of the same bank keep the pin it recorded, whatever the built-in pin says now; no listing is read.
    builtIn(['newer/fp8'])
    listed.length = 0
    bodies.length = 0
    const extended = await buildModelReference({
      model: MODEL, referencesDir: join(directory, 'extended'), config: openRouter(), fetchFn, settingsReference: built.reference,
    })
    await extended.finalize()
    assert.deepEqual(listed, [])
    for (const order of targetOrders()) assert.deepEqual(order, ['maker/fp8'])

    // A listing that can't be read changes nothing: the pin stays, and the build fails on it as before.
    builtIn(['gone/fp8'])
    listing = () => Response.json({ error: 'not found' }, { status: 404 })
    bodies.length = 0
    logs.length = 0
    await assert.rejects(buildModelReference({ model: MODEL, referencesDir: join(directory, 'unread'), config: openRouter(), fetchFn, log }))
    assert.ok(logs.some((message) => message.startsWith('could not read which providers OpenRouter lists for upstream-test')), logs.join('\n'))
    for (const order of targetOrders()) assert.deepEqual(order, ['gone/fp8'])
  } finally {
    setAuditedModelsForTesting({ [MODEL]: { upstreamModel: 'upstream-test', contrastModels: [] } })
    await rm(directory, { recursive: true, force: true })
  }
})

test('a pin on google-vertex accepts the provider name OpenRouter reports for it, and no other Google provider', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-vertex-pin-'))
  const value = config()
  value.referenceEndpoint!.baseUrl = 'https://openrouter.ai/api/v1'
  let served = 'Google'
  const fetchFn: typeof fetch = async (url, init) => {
    if (String(url).endsWith('/endpoints')) {
      return Response.json({ data: { endpoints: [
        { tag: 'google-vertex/global', provider_name: 'Google' }, { tag: 'google-vertex/global/priority', provider_name: 'Google' },
      ] } })
    }
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    return providerResponse(successfulContent(body.model, body.messages.at(-1)?.content ?? ''), served)
  }
  try {
    setAuditedModelsForTesting({ [MODEL]: { upstreamModel: 'upstream-test', contrastModels: [], referenceProvider: ['google-ai-studio'] } })
    const built = await buildModelReference({ model: MODEL, referencesDir: join(directory, 'vertex'), config: value, fetchFn })
    await built.finalize()
    assert.deepEqual((built.reference.generator.params.referenceProvider as { pinned: unknown }).pinned, { order: ['google-vertex/global'], allowFallbacks: false })

    served = 'Google AI Studio'
    await assert.rejects(
      buildModelReference({ model: MODEL, referencesDir: join(directory, 'studio'), config: value, fetchFn }),
      /served upstream-test from provider Google AI Studio, outside the pinned providers google-vertex\/global/,
    )
  } finally {
    setAuditedModelsForTesting({ [MODEL]: { upstreamModel: 'upstream-test', contrastModels: [] } })
    await rm(directory, { recursive: true, force: true })
  }
})

test('the KBF layout filter drops probes whose answer moves under audit layout and self-tests only the survivors', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-layout-filter-'))
  // Facts numbered 3 mod 7 answer right in the stability passes and in the self-test, but far off
  // in the layout-filter pass (after a round's probes are selected, before the filter logs): a probe
  // that is sensitive to how it is asked.
  const wobbly = (value: number) => value % 7 === 3
  let layoutPass = false
  const phaseLog = (message: string): void => {
    if (/^generation round \d+: .* selected$/.test(message)) layoutPass = true
    if (message.startsWith('layout filter:')) layoutPass = false
  }
  const trackingFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    if (prompt.startsWith('Generate ') || body.model !== 'upstream-test') return response(successfulContent(body.model, prompt))
    const values = testPromptValues(prompt).map((value) => (layoutPass && wobbly(value) ? value * 3 + 50 : value))
    return response(values.map((value, index) => `(${index + 1}) ${value}`).join('\n'))
  }
  try {
    const built = await buildModelReference({ model: MODEL, referencesDir: directory, config: config(), fetchFn: trackingFetch, log: phaseLog })
    const values = built.reference.probes.map((probe) => Number(probe.consensus))
    assert.ok(values.length > 0)
    assert.equal(values.some(wobbly), false)
    // Survivors are self-tested on separate requests, so their limit is not set by the answers that chose them.
    assert.equal(built.reference.selfTest.hamming, 0)
    const layoutFilter = built.reference.generator.params.layoutFilter as { passes: number; droppedProbeCount: number; checkedProbeCount: number }
    assert.equal(layoutFilter.passes, 2)
    assert.ok(layoutFilter.droppedProbeCount > 0)
    assert.ok(layoutFilter.checkedProbeCount >= values.length + layoutFilter.droppedProbeCount)
    assert.equal(built.reference.generator.params.layoutFilterPasses, 2)

    // Turned off, nothing is re-asked and the wobbly probes stay.
    const unfiltered = await buildModelReference({
      model: MODEL, referencesDir: join(directory, 'off'), config: config({ referenceLayoutFilterPasses: 0 }), fetchFn: trackingFetch, log: phaseLog,
    })
    assert.equal(unfiltered.reference.probes.some((probe) => wobbly(Number(probe.consensus))), true)
    assert.equal(unfiltered.reference.generator.params.layoutFilter, undefined)
    assert.equal(unfiltered.reference.generator.params.layoutFilterPasses, undefined)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('the layout filter asks its whole pool in single-domain batches of ten, not each size step\'s leftovers', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-layout-pool-'))
  const filterBatches: number[][] = []
  let layoutPass = false
  const phaseLog = (message: string): void => {
    if (/^generation round \d+: .* selected$/.test(message)) layoutPass = true
    if (message.startsWith('layout filter:') || message.startsWith('self-testing')) layoutPass = false
  }
  const trackingFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    if (prompt.startsWith('Generate ') || body.model !== 'upstream-test') return response(successfulContent(body.model, prompt))
    const values = testPromptValues(prompt)
    if (layoutPass) filterBatches.push(values)
    // The first of the two passes drops some probes, so a size step would have only a few to re-ask.
    const moved = (value: number) => layoutPass && filterBatches.length <= 12 && value % 11 === 4
    return response(values.map((value, index) => `(${index + 1}) ${moved(value) ? value + 5_000 : value}`).join('\n'))
  }
  try {
    const built = await buildModelReference({
      model: MODEL, referencesDir: directory, config: config({ referenceSelfTestRuns: 1 }), fetchFn: trackingFetch, log: phaseLog,
    })
    const layoutFilter = built.reference.generator.params.layoutFilter as { method: string; version: number; batchSize: number; droppedProbeCount: number }
    assert.equal(layoutFilter.method, 'kbf-layout-filter-audit-batches-v2')
    assert.equal(layoutFilter.batchSize, 10)
    assert.ok(layoutFilter.droppedProbeCount > 0)
    assert.equal(built.reference.generator.version, REFERENCE_BUILDER_VERSION)
    assert.ok(filterBatches.length > 0)
    // Every fact in these tests has one domain per fifteen, so a pool fills its batches; only domain tails are short.
    const asked = filterBatches.flat().length
    assert.ok(asked / filterBatches.length >= 7, `${asked} probes in ${filterBatches.length} filter requests`)
    assert.ok(filterBatches.filter((batch) => batch.length <= 2).length / filterBatches.length < 0.2)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a relative-domain label is the temperature-0 answer, not a rounded mean', async () => {
  const stabilityAnswers = new Map([['stability-0', 0.01234], ['stability-1', 0.01236], ['stability-2', 0.01238]])
  const query = async (_model: string, body: Record<string, unknown>): Promise<string> => {
    const prompt = (body.messages as Array<{ content: string }>).at(-1)?.content ?? ''
    if (prompt.startsWith('Generate ')) return prompt.includes('domain medical') ? 'test medicine | 0.0123' : ''
    return `(1) ${String(stabilityAnswers.get(String(body.__antseedReferenceCacheDomain)) ?? 0)}`
  }
  const collected = await collectReferenceProbes({
    model: 'reference-model', contrastModels: [], targetCount: 1, candidateCountPerRound: 15, query: referenceQuery(query),
  })
  assert.equal(collected.probes[0]?.domain, 'medical')
  assert.equal(collected.probes[0]?.consensus, 0.01234)
})

test('exact-match answers round halves away from zero, as the KBF reference code does', async () => {
  const stabilityAnswers = new Map([['stability-0', 100.5], ['stability-1', 100.6], ['stability-2', 100.7]])
  const query = async (_model: string, body: Record<string, unknown>): Promise<string> => {
    const prompt = (body.messages as Array<{ content: string }>).at(-1)?.content ?? ''
    if (prompt.startsWith('Generate ')) return 'test compound | 100'
    return `(1) ${String(stabilityAnswers.get(String(body.__antseedReferenceCacheDomain)) ?? 100)}`
  }
  const collected = await collectReferenceProbes({
    model: 'reference-model', contrastModels: [], targetCount: 1, candidateCountPerRound: 1, query: referenceQuery(query),
  })
  assert.equal(collected.probes[0]?.consensus, 101)
})

test('the reference builder strips think blocks before parsing, as seller audits do', async () => {
  const query = async (_model: string, body: Record<string, unknown>): Promise<string> => {
    const prompt = (body.messages as Array<{ content: string }>).at(-1)?.content ?? ''
    if (prompt.startsWith('Generate ')) return 'test compound | 100'
    return '(1) 100\n<think>\n(1) 7\n</think>'
  }
  const collected = await collectReferenceProbes({
    model: 'reference-model', contrastModels: [], targetCount: 1, candidateCountPerRound: 1, query: referenceQuery(query),
  })
  assert.equal(collected.probes[0]?.consensus, 100)
})

test('reference build fails when a pinned provider is not the one that served', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-provider-mismatch-'))
  const value = config()
  value.models![MODEL]!.referenceProvider = { order: ['Provider-A'] }
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    return providerResponse(successfulContent(body.model, body.messages.at(-1)?.content ?? ''), 'Provider-B')
  }
  try {
    await assert.rejects(
      buildModelReference({ model: MODEL, referencesDir: directory, config: value, fetchFn }),
      /outside the pinned providers Provider-A/,
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('unpinned reference builds record served providers and warn when they change', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-provider-drift-'))
  const logs: string[] = []
  let targetRequests = 0
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown> & {
      model: string
      messages: Array<{ content: string }>
    }
    assert.equal(body.provider, undefined)
    const content = successfulContent(body.model, body.messages.at(-1)?.content ?? '')
    if (body.model !== 'upstream-test') return response(content)
    targetRequests += 1
    return providerResponse(content, targetRequests <= 3 ? 'Provider-A' : 'Provider-B')
  }
  try {
    const built = await buildModelReference({
      model: MODEL,
      referencesDir: directory,
      config: config(),
      fetchFn,
      log: (message) => logs.push(message),
    })
    assert.deepEqual(built.reference.generator.params.referenceProvider, {
      pinned: null,
      served: ['Provider-A', 'Provider-B'],
    })
    assert.equal(logs.some((message) => /changed mid-build from Provider-A to Provider-B/.test(message)), true)
    assert.equal(logs.some((message) => /pin referenceProvider\.order/.test(message)), true)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('reference builds record contrast detection and grow until every contrast is flagged', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-reference-contrast-detection-'))
  const value = config()
  value.models![MODEL]!.contrastModels = ['contrast-test', 'close-contrast']
  value.referenceEndpoint!.contrastModelBank!['close-contrast'] = {
    upstreamModel: 'close-contrast',
    pricing: { inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.2 },
    capabilityRank: 2,
  }
  // close-contrast misses only every twentieth fact, so small references cannot detect it.
  const fetchFn: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> }
    const prompt = body.messages.at(-1)?.content ?? ''
    if (body.model !== 'close-contrast') return response(successfulContent(body.model, prompt))
    return response(testPromptValues(prompt)
      .map((fact, index) => `(${index + 1}) ${fact % 20 === 0 ? fact + 100_000 : fact}`).join('\n'))
  }
  try {
    const built = await buildModelReference({ model: MODEL, referencesDir: directory, config: value, fetchFn })
    assert.ok(built.reference.probes.length > 100)
    const detection = built.reference.contrastDetection!
    assert.deepEqual(detection.map((entry) => entry.model), ['contrast-test', 'close-contrast'])
    assert.equal(detection.every((entry) => entry.detected), true)
    assert.equal(detection[0]!.mismatches, built.reference.probes.length)
    assert.equal(detection[1]!.total, built.reference.probes.length)

    const capped = config({ referenceMaximumProbeCount: 100 })
    capped.referenceEndpoint = value.referenceEndpoint
    capped.models = value.models
    await assert.rejects(
      buildModelReference({
        model: MODEL,
        referencesDir: join(directory, 'capped'),
        config: capped,
        fetchFn,
      }),
      /contrast models that would pass as SAME: close-contrast/,
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a replayed thinking-discovery reply keeps its token-limit cut-off; one cached without a finish reason is asked again', () => {
  const base = {
    model: 'm', purpose: 'thinking-discovery' as const, inputTokens: 10, outputTokens: 20,
    inputUsdPerMillion: 0, outputUsdPerMillion: 0, costUsdMicros: '0', reasoningTokens: 0,
  }
  const answers = '1) 1\n2) 2'
  assert.deepEqual(replayedThinkingDiscovery({ ...base, content: answers, finishReason: 'length' }),
    { ok: true, content: answers, reasoningTokens: 0, truncated: true })
  assert.deepEqual(replayedThinkingDiscovery({ ...base, content: answers, finishReason: 'stop' }),
    { ok: true, content: answers, reasoningTokens: 0, truncated: false })
  assert.equal(replayedThinkingDiscovery({ ...base, content: answers }), null, 'older checkpoint entry: re-asked, not trusted')
  assert.deepEqual(replayedThinkingDiscovery({
    ...base, outcome: 'terminal-empty', finishReason: 'length', nativeFinishReason: null, detail: 'empty',
  }), { ok: true, content: null, reasoningTokens: 0, truncated: true })
})
