import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { Command } from 'commander'
import { createReferenceQueryProfile } from '@antseed/fingerprints'
import type { ModelAuditSummaryV1, VerifierRunManifestV1 } from '../../../verifier/audit-artifacts.js'
import {
  emptyAuditCostSummary,
  writeProxyAuditEvidence,
  type ProxyAuditEvidenceV1,
} from '../../../verifier/proxy-evidence.js'
import { setAuditedModelsForTesting } from '../../../verifier/audited-models.js'
import { sellerLedgerPath } from '../../../verifier/probe-bank.js'
import { registerVerifierCommands } from './index.js'
import { validateRunEpoch } from './submit.js'
import {
  enrollmentRequestBudget,
  filterCompatibleResumeCandidates,
  filterResumeCandidatesByPeer,
  loadResumeCandidates,
  normalizeVerifierPeerId,
  resolveAssignedAuditModels,
  resolveRunModels,
  selectVerifierPeer,
  isAssignedMode,
  validateAssignedModeOptions,
  confirmationPlanKey,
  unauditedConfirmations,
  flipsMasterFor,
  type ResumeCandidate,
} from './run.js'
import { parseFlipsProbe } from '../../../verifier/methods/flips/flips-run.js'

setAuditedModelsForTesting({
  'model-a': { upstreamModel: 'vendor/model-a', contrastModels: [] },
  'model-b': { upstreamModel: 'vendor/model-b', contrastModels: [] },
  'model-c': { upstreamModel: 'vendor/model-c', contrastModels: [] },
})

function command(): Command {
  const program = new Command().exitOverride().configureOutput({ writeErr: () => undefined, writeOut: () => undefined })
  registerVerifierCommands(program)
  return program
}

test('verifier exposes run, assignment, logs, models, overview, status, submit, watch, rewards, and check workflows', () => {
  const verifier = command().commands.find((entry) => entry.name() === 'verifier')
  assert.ok(verifier)
  assert.deepEqual(
    verifier.commands.map((entry) => entry.name()).sort(),
    ['assignment', 'check', 'logs', 'models', 'overview', 'profile', 'rewards', 'run', 'status', 'submit', 'watch'],
  )
})

test('verifier submit and rewards expose the auditor controls', () => {
  const verifier = command().commands.find((entry) => entry.name() === 'verifier')!
  const options = (name: string) => verifier.commands.find((entry) => entry.name() === name)!
    .options.map((option) => option.long)
  assert.deepEqual(options('submit'), ['--run-id', '--no-publish-ipfs', '--dry-run', '--publish-only', '--auditor', '--yes', '--rpc-url', '--keystore', '--skip-version-check'])
  assert.deepEqual(options('rewards'), ['--epochs', '--claim', '--yes', '--auditor', '--rpc-url'])
})

test('verifier run accepts one model, all configured models, or an auditor assignment', () => {
  const verifier = command().commands.find((entry) => entry.name() === 'verifier')!
  const run = verifier.commands.find((entry) => entry.name() === 'run')!
  assert.deepEqual(
    run.options.map((option) => option.long),
    ['--all', '--auditor', '--peer', '--resume-run', '--fresh', '--skip-version-check',
      '--no-enroll', '--max-enrollment-requests', '--ignore-pre-run-checks', '--max-rounds', '--no-confirm'],
  )
  assert.deepEqual(run.registeredArguments.map((argument) => argument.name()), ['model'])
})

test('enrollment is on by default (2000 requests per model), off with --no-enroll and for repair runs', () => {
  assert.equal(enrollmentRequestBudget({}), 2000)
  assert.equal(enrollmentRequestBudget({ enroll: true }), 2000)
  assert.equal(enrollmentRequestBudget({ maxEnrollmentRequests: '250' }), 250)
  for (const maxEnrollmentRequests of ['0', '-1', '2.5', 'Infinity', 'no']) {
    assert.throws(() => enrollmentRequestBudget({ maxEnrollmentRequests }), /positive integer/)
  }
  assert.equal(enrollmentRequestBudget({ enroll: false }), null)
  assert.throws(() => enrollmentRequestBudget({ enroll: false, maxEnrollmentRequests: '10' }), /--no-enroll/)
  assert.equal(enrollmentRequestBudget({ resumeRun: 'run' }), null)
  assert.throws(() => enrollmentRequestBudget({ resumeRun: 'run', maxEnrollmentRequests: '10' }), /never builds fresh questions/)
})

test('verifier peer selector normalizes supported peer ids', () => {
  assert.equal(normalizeVerifierPeerId(`0x${'AB'.repeat(20)}`), 'ab'.repeat(20))
  assert.equal(normalizeVerifierPeerId(`  ${'12'.repeat(20)}  `), '12'.repeat(20))
})

test('verifier peer selector rejects malformed peer ids', () => {
  assert.throws(() => normalizeVerifierPeerId('not-a-peer'), /exactly 40 hexadecimal characters/)
  assert.throws(() => normalizeVerifierPeerId('11'.repeat(19)), /exactly 40 hexadecimal characters/)
})

test('verifier peer selector requires the peer in the live snapshot', () => {
  const peerId = '11'.repeat(20)
  assert.equal(selectVerifierPeer([{ peerId }, { peerId: '22'.repeat(20) }], peerId).peerId, peerId)
  assert.throws(
    () => selectVerifierPeer([{ peerId }], '33'.repeat(20)),
    /not present in the buyer proxy's live discovered-peer snapshot/,
  )
})

test('verifier peer selector intersects resume candidates', () => {
  const selectedPeerId = '11'.repeat(20)
  const candidate = (peerId: string): ResumeCandidate => ({
    model: 'model-a',
    peerId,
    service: 'model-a',
    auditId: `0x${'22'.repeat(32)}`,
    reservationAuditId: `0x${'33'.repeat(32)}`,
    evidencePath: '/tmp/evidence.json',
    evidenceHash: `0x${'44'.repeat(32)}`,
    referenceId: 'reference',
    queryProfileHash: `0x${'55'.repeat(32)}`,
    probeIds: ['probe'],
    exchanges: [],
  })
  const selected = filterResumeCandidatesByPeer(new Map([
    ['selected', candidate(selectedPeerId)],
    ['other', candidate('66'.repeat(20))],
  ]), selectedPeerId)
  assert.deepEqual([...selected.keys()], ['selected'])
})

test('explicit resume limits model selection to the source manifest', () => {
  const verifier = {
    referenceEndpoint: {
      baseUrl: 'https://example.test',
      apiKeyEnv: 'TEST_API_KEY',
      sourceId: 'test',
      trust: 'trusted' as const,
    },
  }
  const manifest = {
    version: 1 as const,
    kind: 'antseed-verifier-run-manifest' as const,
    runId: 'source-run',
    state: 'completed' as const,
    epoch: '7',
    epochSource: 'utc-day' as const,
    epochStartedAt: '2026-08-10T00:00:00.000Z',
    epochEndsAt: '2026-08-11T00:00:00.000Z',
    startedAt: '2026-08-10T01:00:00.000Z',
    completedAt: '2026-08-10T02:00:00.000Z',
    summaryPath: '/tmp/summary.json',
    modelOrder: ['model-b'],
    models: [],
    failureCount: 0,
  }
  assert.deepEqual(resolveRunModels(verifier, undefined, false, manifest), ['model-b'])
  assert.deepEqual(resolveRunModels(verifier, 'MODEL-B', false, manifest), ['model-b'])
  assert.throws(
    () => resolveRunModels(verifier, 'model-a', false, manifest),
    /does not include model model-a/,
  )
})

test('second repair keeps the original seller reservation audit id', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-verifier-resume-'))
  const originalAuditId = `0x${'11'.repeat(32)}`
  const firstRepairAuditId = `0x${'22'.repeat(32)}`
  const peerId = '33'.repeat(20)
  try {
    const evidence: ProxyAuditEvidenceV1 = {
      version: 1,
      kind: 'antseed-buyer-proxy-kbf-audit',
      evidenceLevel: 'proxy-observation-with-verified-response-auth-no-payment-evidence',
      createdAt: '2026-08-12T12:00:00.000Z',
      buyerProxy: { baseUrl: 'http://127.0.0.1:8377', statePath: '/tmp/buyer.state.json', pid: 1 },
      target: { peerId, displayName: null, agentId: null, service: 'claude-fable-5' },
      reference: {
        referenceId: 'fable-reference',
        referenceModel: 'claude-fable-5',
        queryProfileHash: `0x${'44'.repeat(32)}`,
        queryProfile: createReferenceQueryProfile({ upstreamModel: 'claude-fable-5' }),
        statisticalPower: 0.9,
        statisticalPowerEvidence: {},
        selfTest: { hamming: 0, total: 1, coverage: 1, errorRate: 0 },
        probes: [{
          id: 'probe-1', name: 'probe', domain: 'test', template: 'Value is ___.',
          consensus: 1, range: [0, 2], tolerance: { mode: 'absolute', value: 0 },
        }],
      },
      exchanges: [],
      resume: {
        parentAuditId: originalAuditId,
        parentEvidenceHash: `0x${'55'.repeat(32)}`,
        reusedBatchIndexes: [],
      },
      result: {
        selectedProbeCount: 1,
        parsedProbeCount: 0,
        matchVector: [null],
        matchVectorHash: `0x${'66'.repeat(32)}`,
        stats: {
          selfHamming: 0,
          selfTotal: 1,
          targetHamming: 0,
          targetTotal: 0,
          selfCoverage: 1,
          targetCoverage: 0,
          p0Cp99: 1,
          pValueBinomial: 1,
        },
        verdict: 'UNDETERMINED',
        verdictReason: 'no scoreable probes',
        cost: emptyAuditCostSummary(),
      },
    }
    const written = await writeProxyAuditEvidence(directory, firstRepairAuditId, evidence)
    const summaryPath = join(directory, 'summary.json')
    const summary = {
      version: 1,
      kind: 'antseed-verifier-model-summary',
      runId: 'first-repair-run',
      epoch: '2026-08-12',
      model: 'claude-fable-5',
      startedAt: evidence.createdAt,
      completedAt: evidence.createdAt,
      results: [{
        peerId,
        displayName: null,
        agentId: null,
        service: 'claude-fable-5',
        status: 'UNDETERMINED',
        outcomeReason: null,
        auditId: firstRepairAuditId,
        parsedProbeCount: 0,
        probeCount: 1,
        correctProbeCount: 0,
        incorrectProbeCount: 0,
        correctRate: 0,
        requestCount: 0,
        cost: emptyAuditCostSummary(),
        evidencePath: written.path,
        evidenceHash: written.evidenceHash,
      }],
      failures: [],
      skipped: [],
      cost: emptyAuditCostSummary(),
    } satisfies ModelAuditSummaryV1
    await writeFile(summaryPath, JSON.stringify(summary))
    const manifest = {
      version: 1,
      kind: 'antseed-verifier-run-manifest',
      runId: summary.runId,
      state: 'completed',
      epoch: summary.epoch,
      epochSource: 'utc-day',
      epochStartedAt: '2026-08-12T00:00:00.000Z',
      epochEndsAt: '2026-08-13T00:00:00.000Z',
      startedAt: summary.startedAt,
      completedAt: summary.completedAt,
      summaryPath: join(directory, 'epoch-summary.json'),
      modelOrder: [summary.model],
      models: [{
        model: summary.model,
        summaryPath,
        resultCount: 1,
        failureCount: 0,
        skippedCount: 0,
        cost: emptyAuditCostSummary(),
      }],
      failureCount: 0,
    } satisfies VerifierRunManifestV1

    const candidates = await loadResumeCandidates(manifest, ['claude-fable-5'])
    assert.equal(candidates.size, 1)
    const candidate = [...candidates.values()][0]
    assert.equal(candidate?.auditId, firstRepairAuditId)
    assert.equal(candidate?.reservationAuditId, originalAuditId)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('automatic resume ignores candidates whose archived bank reservation no longer exists', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-verifier-stale-resume-'))
  const banksDir = join(directory, 'fresh-bank')
  const candidate = {
    model: 'claude-opus-4-6',
    peerId: '11'.repeat(20),
    service: 'claude-opus-4-6',
    auditId: `0x${'22'.repeat(32)}`,
    reservationAuditId: `0x${'33'.repeat(32)}`,
    evidencePath: join(directory, 'evidence.json'),
    evidenceHash: `0x${'44'.repeat(32)}`,
    referenceId: 'archived-reference',
    queryProfileHash: `0x${'55'.repeat(32)}`,
    probeIds: ['archived-probe'],
    exchanges: [],
  }
  try {
    // Its reservation is on no question set any more (an archived bank).
    const ledgerPath = sellerLedgerPath(banksDir, candidate.model, candidate.peerId)
    await mkdir(dirname(ledgerPath), { recursive: true })
    await writeFile(ledgerPath, JSON.stringify({
      version: 1, kind: 'antseed-kbf-seller-probe-ledger', model: candidate.model, sellerPeerId: candidate.peerId,
      assignments: [{
        auditId: candidate.reservationAuditId, runId: 'archived-run', epoch: '2026-08-12', service: candidate.service,
        referenceId: candidate.referenceId, probeIds: candidate.probeIds, selection: 'epoch-shared-set-v1', reservedAt: '2026-08-12T00:00:00.000Z',
      }],
    }))
    const candidates = new Map([['candidate', candidate]])
    const automatic = await filterCompatibleResumeCandidates({
      candidates,
      banksDir,
      epoch: '2026-08-13',
      strict: false,
    })
    assert.equal(automatic.size, 0)
    await assert.rejects(
      filterCompatibleResumeCandidates({
        candidates,
        banksDir,
        epoch: '2026-08-13',
        strict: true,
      }),
      /incompatible with the active probe bank: audit reservation 0x3{64} is on no claude-opus-4-6 question set of epoch 2026-08-12/,
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('assigned mode gives the auditor its round-robin share of the models for the on-chain epoch', () => {
  const config = {
    verifier: {
      referenceEndpoint: {
        baseUrl: 'https://example.test',
        apiKeyEnv: 'TEST_API_KEY',
        sourceId: 'test',
        trust: 'trusted' as const,
      },
    },
  } as unknown as Parameters<typeof resolveAssignedAuditModels>[0]
  const auditors = ['0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc', '0x70997970c51812dc3a010c7d01b50e0d17dc79c8']
  const at = (epoch: string) => resolveAssignedAuditModels(
    config, '0x70997970c51812dc3a010c7d01b50e0d17dc79c8', { epoch, startedAt: 220, endsAt: 230, source: 'onchain' }, auditors,
  )
  // 0x3C44… sorts first, so 0x7099… is auditor 1 of 2 over model-a..c.
  assert.deepEqual(at('12'), {
    auditor: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
    epoch: '12',
    strategy: 'round-robin',
    models: ['model-b'],
  })
  assert.deepEqual(['12', '13', '14'].map((epoch) => at(epoch).models), [['model-b'], ['model-a', 'model-c'], ['model-b']])
  assert.throws(
    () => resolveAssignedAuditModels(config, '0x90f79bf6eb2c4f870365e785982e1f101e93b906', { epoch: '12', startedAt: 220, endsAt: 230, source: 'onchain' }, auditors),
    /not an approved auditor when epoch 12 started/,
  )
  assert.throws(
    () => resolveAssignedAuditModels(config, auditors[1]!, { epoch: '2026-10-28', startedAt: 0, endsAt: 1, source: 'utc-day' }, auditors),
    (error: Error) => {
      // A short RPC outage: watch retries it. Auditing a model by hand would not help, its evidence could not be submitted.
      assert.match(error.message, /on-chain epoch unavailable/)
      assert.match(error.message, /`verifier watch` tries again at its next tick/)
      assert.doesNotMatch(error.message, /verifier run <model>|--all/)
      return true
    },
  )
})

test('a bare verifier run audits the assigned models', () => {
  assert.equal(isAssignedMode(undefined, {}), true)
  assert.equal(isAssignedMode(undefined, { auditor: '0x70997970c51812dc3a010c7d01b50e0d17dc79c8' }), true)
  assert.equal(isAssignedMode('model-a', {}), false)
  assert.equal(isAssignedMode(undefined, { all: true }), false)
  assert.equal(isAssignedMode(undefined, { resumeRun: 'run-1' }), false)
})

test('--auditor cannot be combined with an explicit model, --all, or --resume-run', () => {
  const auditor = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8'
  assert.doesNotThrow(() => validateAssignedModeOptions(undefined, { auditor }))
  assert.throws(() => validateAssignedModeOptions('model-a', { auditor }), /--auditor/)
  assert.throws(() => validateAssignedModeOptions(undefined, { auditor, all: true }), /--auditor/)
  assert.throws(() => validateAssignedModeOptions(undefined, { auditor, resumeRun: 'run-1' }), /--resume-run/)
})

test('submit only accepts runs audited in the current on-chain epoch', () => {
  const manifest = {
    version: 1 as const,
    kind: 'antseed-verifier-run-manifest' as const,
    runId: 'run-1',
    state: 'completed' as const,
    epoch: '7',
    epochSource: 'onchain' as const,
    epochStartedAt: '1970-01-01T00:11:40.000Z',
    epochEndsAt: '1970-01-01T00:13:20.000Z',
    startedAt: '1970-01-01T00:12:00.000Z',
    completedAt: '1970-01-01T00:13:00.000Z',
    summaryPath: '/tmp/summary.json',
    modelOrder: [],
    models: [],
    failureCount: 0,
  }
  const window = { epoch: 7n, startedAt: 700, endsAt: 800 }
  assert.doesNotThrow(() => validateRunEpoch(manifest, window))
  assert.throws(() => validateRunEpoch({ ...manifest, epochSource: 'utc-day' }, window), /epoch fallback/)
  assert.throws(() => validateRunEpoch(manifest, { ...window, epoch: 8n }), /current on-chain epoch is 8/)
  assert.throws(() => validateRunEpoch({ ...manifest, completedAt: '1970-01-01T00:13:30.000Z' }, window), /outside/)
})

test('verifier run retries what is left for up to --max-rounds rounds; --resume-run is one round', async () => {
  const { maxRunRounds } = await import('./run.js')
  assert.equal(maxRunRounds({}), 3)
  assert.equal(maxRunRounds({ maxRounds: '5' }), 5)
  assert.equal(maxRunRounds({ maxRounds: '5', resumeRun: '0xabc' }), 1)
  assert.throws(() => maxRunRounds({ maxRounds: '0' }), /positive integer/)
})

test('a model whose question build fails is retried in the next round, not dropped', async () => {
  const { runVerifierRounds } = await import('./run.js')
  const lines: string[] = []
  const rounds: number[] = []
  // Round 1: every build fails (all models). Round 2: kimi still fails, glm works. Round 3: all done.
  const outcomes = [
    { left: 2, secondsLeftInEpoch: 86_400, enrollmentFailures: new Map([['kimi-k3', 'fetch failed'], ['glm-5.3', 'fetch failed']]) },
    { left: 1, secondsLeftInEpoch: 86_400, enrollmentFailures: new Map([['kimi-k3', 'fetch failed']]) },
    { left: 0, secondsLeftInEpoch: 86_400, enrollmentFailures: new Map<string, string>() },
  ]
  const last = await runVerifierRounds(3, async (round) => { rounds.push(round); return outcomes[round - 1]! }, (line) => lines.push(line))
  assert.deepEqual(rounds, [1, 2, 3])
  assert.equal(last?.left, 0)
  assert.ok(!lines.some((line) => line.includes('Not audited this run')), lines.join('\n'))
})

test('a build that keeps failing is reported once at the end, and a round without progress stops', async () => {
  const { runVerifierRounds } = await import('./run.js')
  const lines: string[] = []
  const rounds: number[] = []
  const failing = () => ({ left: 1, secondsLeftInEpoch: 86_400, enrollmentFailures: new Map([['glm-5.3', 'no contrast models selected for glm-5.3']]) })
  const last = await runVerifierRounds(3, async (round) => { rounds.push(round); return failing() }, (line) => lines.push(line))
  assert.deepEqual(rounds, [1, 2])
  assert.equal(last?.enrollmentFailures?.size, 1)
  const report = lines.join('\n')
  assert.match(report, /made no progress/)
  assert.match(report, /Not audited this run \(1\)/)
  assert.match(report, /glm-5\.3: no contrast models selected/)
})

test('a confirmation the plan cannot audit is reported with its reason, not dropped silently', () => {
  const target = (agentId: bigint, service: string) => ({ agentId, service, waiting: [{ verdict: 'DIFF' as const, reports: 1, required: 2 }], ownReportedAt: null })
  const confirmations = new Map([
    ['gpt-6-astra', new Map([
      ['1135214', target(1135214n, 'gpt-6-astra')],
      ['54037', target(54037n, 'gpt-6-astra')],
      ['777', target(777n, 'gpt-6-astra')],
    ])],
    ['grok-4.7', new Map([['42', target(42n, 'grok-4.7')]])],
  ])
  const unaudited = unauditedConfirmations({
    confirmations,
    plannedModels: ['GPT-6-Astra'],
    audited: new Set([confirmationPlanKey('gpt-6-astra', 54037n)]),
    reasons: new Map([[confirmationPlanKey('gpt-6-astra', '1135214'), [
      'peer d9c0f46fa386… no longer advertises gpt-6-astra',
      'peer d9c0f46fa386… no longer advertises gpt-6-astra',
    ]]]),
  })
  assert.deepEqual(unaudited.map(({ agentId, reason }) => [agentId, reason]), [
    [1135214n, 'peer d9c0f46fa386… no longer advertises gpt-6-astra'],
    [777n, 'the buyer sees no peer for this seller agent now'],
    [42n, 'grok-4.7 is not audited in this run (see the warnings above)'],
  ])
})

test('a retry after an extra set carries the settled tests of its seller file, checked against the file itself', async () => {
  const { writeSignedAuditRun, referenceFixture } = await import('../../../verifier/model-audit-fixtures.test-support.js')
  const { loadEpochCarriedTests } = await import('./run.js')
  const { Wallet } = await import('ethers')
  const { readFile } = await import('node:fs/promises')
  const directory = await mkdtemp(join(tmpdir(), 'antseed-carried-tests-'))
  try {
    const evidenceDir = join(directory, 'evidence')
    const seller = new Wallet(Wallet.createRandom().privateKey)
    const capPass = { rule: { id: 'output-cap-v1' }, outcome: 'pass', reason: 'within', asks: [] } as never
    const manifest = await writeSignedAuditRun({
      evidenceDir, banksDir: join(directory, 'banks'), runId: 'run-1', epoch: '7', auditor: new Wallet(Wallet.createRandom().privateKey),
      audits: [{ agentId: '1', seller, model: 'model-a', service: 'model-a', verdict: 'SAME', reference: referenceFixture('model-a', 20), outputCap: capPass }],
    })
    const summary = JSON.parse(await readFile(manifest.models[0]!.summaryPath, 'utf8')) as ModelAuditSummaryV1
    // As a run writes an undecided close call after its extra set: the questions' own verdict and the pooled look say so.
    const result = {
      ...summary.results[0]!, status: 'UNDETERMINED' as const, questionsStatus: 'UNDETERMINED' as const,
      extension: { rule: 'kbf-extension-v2', pooled: { verdict: 'UNDETERMINED' } } as never,
    }
    const cell = (row: typeof result) => ({ action: 'retry', model: 'model-a', result: row })
    const state = (row: typeof result) => ({ cells: new Map([['k', cell(row)]]) }) as never
    const carried = await loadEpochCarriedTests(state(result), ['model-a'])
    const entry = [...carried.values()][0]!
    assert.deepEqual(Object.keys(entry.records), ['outputCap'])
    assert.deepEqual([entry.service, entry.confirming], ['model-a', null])
    // A summary row that names another service than its own file carries nothing.
    assert.equal((await loadEpochCarriedTests(state({ ...result, service: 'model-b' }), ['model-a'])).size, 0)
    // Without an extra set the row is a resume candidate instead, not a carry.
    const { extension: _extension, ...firstLook } = result
    assert.equal((await loadEpochCarriedTests(state(firstLook as typeof result), ['model-a'])).size, 0)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('the FLIPS key is made once, atomically, readable by its owner only; a key others can read is refused', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-flips-key-'))
  try {
    const keys = await Promise.all(Array.from({ length: 6 }, () => flipsMasterFor(dir, '7')))
    assert.equal(new Set(keys).size, 1, 'concurrent runs share one key')
    assert.match(keys[0]!, /^[0-9a-f]{64}$/)
    assert.equal(await flipsMasterFor(dir, '7'), keys[0])
    const keyAt = await findKey(dir)
    const path = join(dir, ...keyAt)
    const files = await readdir(dirname(path))
    assert.equal(files.filter((name) => name.endsWith('.tmp')).length, 0, 'no partial file is left')
    await chmod(path, 0o644)
    await assert.rejects(flipsMasterFor(dir, '7'), /flips-master\.key is readable by others .*chmod 600/)
    await chmod(path, 0o600)
    await writeFile(path, '')
    await assert.rejects(flipsMasterFor(dir, '7'), /flips-master\.key is unreadable: rename it/, 'an empty key is never taken for a new one')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

async function findKey(root: string, at: string[] = []): Promise<string[]> {
  for (const entry of await readdir(join(root, ...at), { withFileTypes: true })) {
    if (entry.isFile() && entry.name === 'flips-master.key') return [...at, entry.name]
    if (entry.isDirectory()) {
      const found = await findKey(root, [...at, entry.name]).catch(() => [])
      if (found.length) return found
    }
  }
  return []
}

test('a FLIPS probe value that cannot be read is no probe, with the reason, and never stops the run', () => {
  assert.deepEqual(parseFlipsProbe(undefined), { probe: null, problem: null })
  assert.match(parseFlipsProbe('{nope').problem!, /not JSON/)
  assert.match(parseFlipsProbe('[]').problem!, /not an object/)
  assert.match(parseFlipsProbe('{"pairs":[["amber","amber"],["dune","ember"]]}').problem!, /pairs must be/)
  assert.match(parseFlipsProbe('{"stage":"third"}').problem!, /stage must be/)
  assert.match(parseFlipsProbe('{"pairs":[[{"toString":null},"basin"],["dune","ember"]]}').problem!, /pairs must be/, 'a word is a string, never an object')
  assert.deepEqual(parseFlipsProbe('{"stage":"confirm","followUpFirstFlags":true}'), { probe: { stage: 'confirm', followUpFirstFlags: true }, problem: null })
  assert.deepEqual(parseFlipsProbe('{"pairs":[["amber","basin"],["dune","ember"]]}').probe, { pairs: [['amber', 'basin'], ['dune', 'ember']] })
})

test('a scoped single-model run preserves another model\'s imminent confirmation deadline', async () => {
  const { isFullConfirmationScan } = await import('./run.js')
  const { epochHealth } = await import('../../../verifier/health.js')
  const { checkVerifier } = await import('../../../gateway/alerts/verifier.js')

  const NOW = Date.UTC(2026, 10, 10, 12)
  const ENDS_AT = NOW / 1_000 + 24 * 3_600
  const configuredModels = ['model-a', 'model-b']

  // Full scan opened a deadline alert for model-b (30 min remaining).
  assert.equal(isFullConfirmationScan({ assigned: true, configuredModels, scannedModels: configuredModels, resumeRun: false, confirmEnabled: true }), true)
  const initialEpoch = epochHealth(undefined, { epoch: '7', endsAt: ENDS_AT, minConfirmationRemainingSec: 1_800, confirmationCheckedAt: NOW }, NOW)
  assert.deepEqual(
    checkVerifier({ health: { version: 1, updatedAt: NOW, epoch: initialEpoch }, watchAlive: true }, NOW + 1_000).issues.map((issue) => issue.type),
    ['verifier.deadline_risk'],
  )

  // Scoped run for model-a only (or --resume-run / --no-confirm / --auditor) must not overwrite model-b's countdown.
  assert.equal(isFullConfirmationScan({ assigned: false, configuredModels, scannedModels: ['model-a'], resumeRun: false, confirmEnabled: true }), false)
  assert.equal(isFullConfirmationScan({ assigned: false, configuredModels, scannedModels: configuredModels, resumeRun: true, confirmEnabled: true }), false)
  assert.equal(isFullConfirmationScan({ assigned: false, configuredModels, scannedModels: configuredModels, resumeRun: false, confirmEnabled: false }), false)
  assert.equal(isFullConfirmationScan({ assigned: true, configuredModels, scannedModels: configuredModels, resumeRun: false, confirmEnabled: true, auditorFlag: '0x1' }), false)

  const scopedFull = isFullConfirmationScan({ assigned: false, configuredModels, scannedModels: ['model-a'], resumeRun: false, confirmEnabled: true })
  const afterScoped = epochHealth(initialEpoch, {
    epoch: '7', endsAt: ENDS_AT, ...(scopedFull ? { minConfirmationRemainingSec: null, confirmationCheckedAt: NOW + 60_000 } : {}),
  }, NOW + 60_000)
  assert.equal(afterScoped.minConfirmationRemainingSec, 1_800)
  assert.equal(afterScoped.confirmationCheckedAt, NOW)
  const checked = checkVerifier({ health: { version: 1, updatedAt: NOW + 60_000, epoch: afterScoped }, watchAlive: true }, NOW + 60_000)
  assert.deepEqual(checked.issues.map((issue) => issue.type), ['verifier.deadline_risk'])
  assert.deepEqual(checked.recovered, [])

  // An unscoped --all scan covering every configured model may clear the countdown.
  assert.equal(isFullConfirmationScan({ assigned: false, configuredModels, scannedModels: ['MODEL-A', 'model-b'], resumeRun: false, confirmEnabled: true }), true)

  // `verifier watch --no-submit --auditor <addr>` (and `watch --keystore`) records `watch.auditor`,
  // so its assigned child `run --auditor <addr>` still updates the countdown while a one-off run for another auditor does not.
  const dir = await mkdtemp(join(tmpdir(), 'antseed-watch-auditor-'))
  try {
    const { readVerifierHealth, updateVerifierHealth } = await import('../../../verifier/health.js')
    const watchedAuditor = '0x00000000000000000000000000000000000000Aa'
    const otherAuditor = '0x00000000000000000000000000000000000000bB'
    await updateVerifierHealth(dir, () => ({
      watch: { pid: 42, intervalMs: 600_000, startedAt: NOW, lastTickStartedAt: NOW, lastTickFinishedAt: null, tickCount: 1, auditor: watchedAuditor },
    }), NOW)
    const monitoredAuditor = (await readVerifierHealth(dir))?.watch?.auditor ?? null
    assert.equal(
      isFullConfirmationScan({
        assigned: true, configuredModels, scannedModels: configuredModels, resumeRun: false, confirmEnabled: true,
        auditorFlag: watchedAuditor.toLowerCase(), monitoredAuditor,
      }),
      true,
    )
    assert.equal(
      isFullConfirmationScan({
        assigned: true, configuredModels, scannedModels: configuredModels, resumeRun: false, confirmEnabled: true,
        auditorFlag: otherAuditor, monitoredAuditor,
      }),
      false,
    )
    // Even without --auditor, a manual run resolved to a different auditor must not replace watch's countdown.
    assert.equal(
      isFullConfirmationScan({
        assigned: false, configuredModels, scannedModels: configuredModels, resumeRun: false, confirmEnabled: true,
        auditorAddress: otherAuditor, monitoredAuditor,
      }),
      false,
    )
    assert.equal(
      isFullConfirmationScan({
        assigned: false, configuredModels, scannedModels: configuredModels, resumeRun: false, confirmEnabled: true,
        auditorAddress: watchedAuditor.toLowerCase(), monitoredAuditor,
      }),
      true,
    )
    await updateVerifierHealth(dir, (current) => ({
      epoch: epochHealth(current.epoch, { epoch: '7', endsAt: ENDS_AT, minConfirmationRemainingSec: 1_800, confirmationCheckedAt: NOW }, NOW),
    }), NOW)
    const afterWatchTick = (await readVerifierHealth(dir))!
    assert.deepEqual(
      checkVerifier({ health: afterWatchTick, watchAlive: true }, NOW + 1_000).issues.map((issue) => issue.type),
      ['verifier.deadline_risk'],
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('loadRunConfirmations anchors confirmationCheckedAt to pre-scan observedAt so slow scans do not delay warnings', async () => {
  const { loadRunConfirmations } = await import('./run.js')
  const { epochHealth } = await import('../../../verifier/health.js')
  const { checkVerifier } = await import('../../../gateway/alerts/verifier.js')

  const T0 = Date.UTC(2026, 10, 10, 12, 0, 0)
  const SLOW_SCAN_MS = 15 * 60_000
  const result = await loadRunConfirmations({
    config: {} as never,
    dataDir: '/tmp/unused',
    epochWindow: { epoch: '7', startedAt: T0 / 1_000 - 3_600, endsAt: T0 / 1_000 + 24 * 3_600, source: 'onchain' },
    models: [],
    now: Math.floor(T0 / 1_000),
    observedAt: T0,
  })
  assert.equal(result.confirmationCheckedAt, T0)

  // At T0 the confirmation had 3h 10m left (outside the 3h warning window). When a slow scan finishes
  // 15 minutes later (T0 + 15m, only 2h 55m left), anchoring to T0 fires verifier.deadline_risk immediately.
  const anchored = epochHealth(undefined, {
    epoch: '7',
    endsAt: T0 / 1_000 + 24 * 3_600,
    minConfirmationRemainingSec: 3 * 3_600 + 10 * 60,
    confirmationCheckedAt: result.confirmationCheckedAt,
  }, T0 + SLOW_SCAN_MS)
  assert.equal(anchored.confirmationCheckedAt, T0)
  assert.deepEqual(
    checkVerifier({ health: { version: 1, updatedAt: T0 + SLOW_SCAN_MS, epoch: anchored }, watchAlive: true }, T0 + SLOW_SCAN_MS).issues.map((i) => i.type),
    ['verifier.deadline_risk'],
  )
})
