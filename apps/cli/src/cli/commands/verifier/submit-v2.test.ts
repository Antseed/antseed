import assert from 'node:assert/strict'
import { access, copyFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { Wallet, getAddress } from 'ethers'
import {
  AUDITOR_ROLE, INTEGRITY_CHECK, INTEGRITY_VERDICT, ReceiptWaitTimeoutError, VERIFIER_VERDICT, integrityFlag, modelHash, serviceHash,
  type IntegrityAuditSubmission, type IntegrityCheckBit, type IntegrityServiceStatus, type KbfV2ServiceStatus, type ModelAuditSubmission, type ModelAuditedEvent, type ServiceAuditedEvent, type ServiceIntegrityAuditedEvent, type VerificationV2Suite,
} from '@antseed/node/payments'
import { writeVerifierRunManifest, type VerifierRunManifestV1 } from '../../../verifier/audit-artifacts.js'
import { FIXTURE_CONFIG, freshReferenceFixture, peerIdOf, referenceFixture, signedBilling, signedInputOverhead, writeSignedAuditRun, type FixtureAudit } from '../../../verifier/model-audit-fixtures.test-support.js'
import type { AntseedConfig } from '../../../config/types.js'
import { auditedModels } from '../../../verifier/audited-models.js'
import { closeFinishedAuditWindows, openAuditWindow } from '../../../verifier/audit-window.js'
import { loadEpochState } from '../../../verifier/epoch-plan.js'
import { epochOverviewPath } from '../../../verifier/epoch-overview.js'
import { dryRunPreparedPath, recordSubmitOutcome, unsentEpochRuns } from '../../../verifier/epoch-submission-record.js'
import {
  modelAuditLedgerPath, resultTimeKey, type ModelAuditLedgerEntryV1, type ModelAuditLedgerV1, type PreparedModelAudit, type PreparedRowDecisionV1,
} from '../../../verifier/model-audit.js'
import { epochQuestionSetPath } from '../../../verifier/probe-bank.js'
import type { ChannelView } from '../../../verifier/channel/view.js'
import { loadEpochCarriedTests, loadEpochRetryCandidates } from './run.js'
import { isRpcError, type SubmitReport } from '../../../verifier/health.js'
import { stageErrorsOf, type ExchangeContext } from './exchange-context.js'
import { kbfExchange } from './exchange-kbf.js'
import { decisionsAfterGuards, heldModels, mergeDecisions, prepareV2Audits, submitV2, v2SubmissionSource, withLedgerKey, type SubmitV2Input } from './submit-v2.js'

function manifest(runId: string, epoch: string, overrides: Partial<VerifierRunManifestV1> = {}): VerifierRunManifestV1 {
  return {
    version: 1,
    kind: 'antseed-verifier-run-manifest',
    runId,
    state: 'completed',
    epoch,
    epochSource: 'onchain',
    epochStartedAt: '2026-01-01T00:00:00.000Z',
    epochEndsAt: '2026-01-02T00:00:00.000Z',
    startedAt: '2026-01-01T01:00:00.000Z',
    completedAt: `2026-01-01T0${runId.length % 9}:30:00.000Z`,
    summaryPath: `/runs/${runId}.summary.json`,
    modelOrder: [],
    models: [],
    failureCount: 0,
    ...overrides,
  }
}

const KBF_AUDITS = getAddress('0x' + '0a'.repeat(20))
const INTEGRITY_AUDITS = getAddress('0x' + '0b'.repeat(20))

/** The billing audits beside KBF V2, where a test configures them. */
interface MockBilling {
  submit?: (audit: IntegrityAuditSubmission) => Promise<{ hash: string; blockNumber: number; logs: [] }>
  canAct?: () => boolean
  /** In a verification registry slot; default true. */
  attached?: () => boolean
  /** Read on every call, so a test can change the chain between the preparation and a send. */
  serviceEvents?: () => ServiceIntegrityAuditedEvent[]
  /** The service's recorded billing status; none by default. */
  status?: () => Partial<IntegrityServiceStatus>
  modelEvents?: ModelAuditedEvent[]
  /** The check settings can't be read. */
  checksUnreadable?: boolean
  /** The penalty of each check bit in basis points, 0 for observe-only. */
  penalties?: number[]
}

function mockV2Suite(input: {
  billing?: MockBilling
  /** KBF V2's report reads fail, as with its RPC down. */
  kbfReadFails?: () => boolean
  epoch: bigint
  pendingNonce?: number
  latestNonce?: number
  nonceError?: Error
  kbfSubmit?: () => Promise<{ hash: string; blockNumber: number; logs: [] }>
  /** The chain moving on while a submit runs; default the epoch it started in. */
  epochNow?: () => bigint
  onNonceRead?: () => void
  roster?: string[]
  /** Payout address of a key, when it is not the key itself. */
  payouts?: Map<string, string>
  /** Read on every call, so a test can change the chain between the preparation and a send. */
  serviceEvents?: () => ServiceAuditedEvent[]
  modelEvents?: ModelAuditedEvent[]
  status?: () => Partial<KbfV2ServiceStatus>
  round?: () => bigint
  /** Whether the auditor holds ROLE_KBF; default true. */
  canAct?: boolean
  /** Unix seconds of a block; default the chain's clock, 02:00. */
  blockTime?: (block: number | string) => number
}) {
  const calls: ModelAuditSubmission[] = []
  const billingCalls: IntegrityAuditSubmission[] = []
  const sellerOwner = getAddress('0x' + '9'.repeat(40))
  const billing = input.billing
  const penalties = billing?.penalties ?? [1_000, 5_000, 5_000, 0, 5_000]
  const suite = {
    addresses: { kbfAuditsV2: KBF_AUDITS, ...(billing ? { integrityAudits: INTEGRITY_AUDITS } : {}) },
    provider: {
      getNetwork: async () => ({ chainId: 8453n }),
      getBlock: async (block: number | string) => ({ timestamp: input.blockTime?.(block) ?? Math.floor(Date.parse('2026-10-07T02:00:00.000Z') / 1_000) }),
      getTransactionCount: async (_addr: string, tag: string) => {
        if (input.nonceError) throw input.nonceError
        input.onNonceRead?.()
        return tag === 'pending' ? (input.pendingNonce ?? 5) : (input.latestNonce ?? 5)
      },
    },
    assertWiring: async () => {},
    integrityAttached: async () => billing?.attached?.() ?? true,
    firstBlockAtOrAfter: async () => 10n,
    agentOwner: async () => sellerOwner,
    agentOwners: async (ids: readonly bigint[]) => ids.map(() => sellerOwner),
    registry: {
      currentEpoch: async () => input.epochNow?.() ?? input.epoch,
      epochStartTime: async (e: bigint) => BigInt(Math.floor(Date.parse('2026-10-07T00:00:00.000Z') / 1_000)) + (e - input.epoch) * 86_400n,
      latestBlockNumber: async () => 100n,
      moduleSlotPlusOne: async () => 1,
    },
    auditorRegistry: {
      canActAt: async (_auditor: string, _epoch: bigint, role: number) => (role === AUDITOR_ROLE.INTEGRITY ? billing?.canAct?.() : input.canAct) ?? true,
      payoutOfAt: async (addr: string) => input.payouts?.get(getAddress(addr)) ?? addr,
      auditorsAt: async () => input.roster ?? [],
    },
    kbf: {
      deploymentBlock: 1,
      reportRound: async () => input.round?.() ?? 0n,
      requiredReports: async () => 2,
      serviceStatus: async () => ({
        modelHash: '0x' + '00'.repeat(32), verdict: VERIFIER_VERDICT.NONE, epoch: 0n, validUntilEpoch: 0n, updatedAt: 0n, diffChecks: 0, ...input.status?.(),
      }),
      reportKey: async () => '0x' + '00'.repeat(32),
      reportOf: async () => VERIFIER_VERDICT.NONE,
      reportChecksOf: async () => 0,
      queryServiceAudits: async () => { if (input.kbfReadFails?.()) throw new Error('kbf rpc down'); return input.serviceEvents?.() ?? [] },
      queryModelAudits: async () => input.modelEvents ?? [],
      simulateSubmit: async () => {},
      errorName: () => null,
      submitModelAudits: async (_signer: unknown, audits: readonly ModelAuditSubmission[]) => {
        calls.push(...audits)
        return input.kbfSubmit ? input.kbfSubmit() : { hash: '0x' + '11'.repeat(32), blockNumber: 20, logs: [] }
      },
    },
    integrity: !billing ? null : {
      deploymentBlock: 1,
      latestBlockNumber: async () => 100,
      enabledChecks: async () => (1 << penalties.length) - 1,
      observeChecks: async () => penalties.reduce((mask, penalty, bit) => (penalty === 0 ? mask | (1 << bit) : mask), 0),
      checkConfigs: async () => {
        if (billing.checksUnreadable) throw new Error('billing rpc down')
        return penalties.map((penaltyBps, bit) => ({ enabled: true, penaltyBps, requiredReports: bit === INTEGRITY_CHECK.TOKENIZER ? 1 : 2 }))
      },
      reportRound: async () => 0n,
      serviceStatus: async () => ({
        modelHash: '0x' + '00'.repeat(32), verdict: INTEGRITY_VERDICT.NONE, penaltyBps: 0, faultFlags: 0, observedFlags: 0, epoch: 0n, validUntilEpoch: 0n, updatedAt: 0n,
        ...billing.status?.(),
      }),
      reportKey: async () => '0x' + '00'.repeat(32),
      reportOf: async () => ({ verdict: INTEGRITY_VERDICT.NONE, faultFlags: 0 }),
      queryServiceIntegrityAudits: async () => billing.serviceEvents?.() ?? [],
      queryIntegrityModelAudits: async (filter: { epoch?: bigint } = {}) => (
        (billing.modelEvents ?? []).filter((event) => filter.epoch === undefined || event.epoch === filter.epoch)
      ),
      simulateSubmit: async () => {},
      errorName: () => null,
      submitIntegrityAudits: async (_signer: unknown, audits: readonly IntegrityAuditSubmission[]) => {
        billingCalls.push(...audits)
        return billing.submit ? billing.submit(audits[0]!) : { hash: '0x' + '22'.repeat(32), blockNumber: 21, logs: [] }
      },
    },
  } as unknown as VerificationV2Suite
  return { suite, calls, billingCalls }
}

/** One run of `epoch` that audited `models`, each on one seller whose questions gave `verdict` (`verdicts` for one model). */
async function prepareFixtureRun(t: test.TestContext, epoch: string, options: { runId?: string; verdict?: 'SAME' | 'DIFF'; verdicts?: Record<string, 'SAME' | 'DIFF'>; models?: string[]; billed?: boolean; overbilled?: string[] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'antseed-submit-v2-exec-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const evidenceDir = join(root, 'evidence')
  const banksDir = join(root, 'banks')
  const auditor = new Wallet(Wallet.createRandom().privateKey)
  const seller = new Wallet(Wallet.createRandom().privateKey)
  const audits = (options.models ?? ['model-a']).map((model): FixtureAudit => ({
    agentId: '1', seller, model, service: model, verdict: options.verdicts?.[model] ?? options.verdict ?? 'SAME', reference: referenceFixture(model, 20),
    ...(options.overbilled?.includes(model) ? { verdict: 'DIFF', questionsVerdict: 'SAME' } : {}),
  }))
  if (options.billed) {
    for (const audit of audits) {
      const inflated = options.overbilled?.includes(audit.model) ? { inflateInput: 1_500, inflateFrom: 2 } : {}
      audit.billing = await signedBilling({ audit, behaviour: { protocols: ['anthropic-messages'], cache: 'exact', ...inflated } })
    }
  }
  await writeSignedAuditRun({ evidenceDir, banksDir, runId: options.runId ?? 'run-1', epoch, auditor, audits })
  const config = { verifier: FIXTURE_CONFIG } as unknown as AntseedConfig
  return { evidenceDir, banksDir, auditor, seller, config }
}

test('submit --run-id reads that run alone, never the other runs of the epoch or the last one', async (t) => {
  const evidenceDir = await mkdtemp(join(tmpdir(), 'antseed-submit-v2-'))
  t.after(() => rm(evidenceDir, { recursive: true, force: true }))
  for (const entry of [
    manifest('run-a', '7'), manifest('run-bb', '7'), manifest('run-ccc', '6'),
    manifest('run-live', '7', { state: 'running' }), manifest('run-day', '7', { epochSource: 'utc-day' }),
    manifest('run-late', '7', { completedAt: '2026-01-03T00:00:00.000Z' }),
  ]) await writeVerifierRunManifest(evidenceDir, entry)
  const window = { epoch: 7n, startedAt: Date.parse('2026-01-01T00:00:00.000Z') / 1_000, endsAt: Date.parse('2026-01-02T00:00:00.000Z') / 1_000 }
  const source = (runId: string) => v2SubmissionSource({ evidenceDir, window, testTiming: null, runId })

  const one = await source('run-a')
  assert.deepEqual([one!.runIds, one!.manifest.runId], [['run-a'], 'run-a'])
  // A run that is missing, of another epoch, unfinished, off the on-chain clock or made outside the epoch is an error:
  // nothing else is picked instead.
  await assert.rejects(source('run-missing'), /verifier run manifest not found/)
  await assert.rejects(source('run-ccc'), /run run-ccc belongs to epoch 6; the current on-chain epoch is 7/)
  await assert.rejects(source('run-live'), /has not completed yet/)
  await assert.rejects(source('run-day'), /utc-day epoch fallback/)
  await assert.rejects(source('run-late'), /timestamps fall outside on-chain epoch 7/)
})

test('without --run-id the current epoch\'s completed runs merge, and no other epoch\'s', async (t) => {
  const evidenceDir = await mkdtemp(join(tmpdir(), 'antseed-submit-v2-'))
  t.after(() => rm(evidenceDir, { recursive: true, force: true }))
  for (const entry of [manifest('run-a', '7'), manifest('run-bb', '7'), manifest('run-ccc', '6')]) await writeVerifierRunManifest(evidenceDir, entry)
  const day = { startedAt: Date.parse('2026-01-01T00:00:00.000Z') / 1_000, endsAt: Date.parse('2026-01-02T00:00:00.000Z') / 1_000 }
  const merged = await v2SubmissionSource({ evidenceDir, window: { epoch: 7n, ...day }, testTiming: null })
  assert.deepEqual([...merged!.runIds].sort(), ['run-a', 'run-bb'])
  assert.equal(await v2SubmissionSource({ evidenceDir, window: { epoch: 8n, ...day }, testTiming: null }), null)
})

test('a run that waited less than the rules is refused off a local fork, also once the config no longer says so', async (t) => {
  const evidenceDir = await mkdtemp(join(tmpdir(), 'antseed-submit-v2-timing-'))
  t.after(() => rm(evidenceDir, { recursive: true, force: true }))
  // The mock's epoch 7 starts on 7 October: the run is made inside it.
  await writeVerifierRunManifest(evidenceDir, manifest('run-fast', '7', {
    testTiming: { sellerRetrySpacingSeconds: 1 }, startedAt: '2026-10-07T00:10:00.000Z', completedAt: '2026-10-07T01:00:00.000Z',
  }))
  const { suite, calls } = mockV2Suite({ epoch: 7n })
  const submit = (rpcUrl: string, runId?: string) => submitV2({
    config: { verifier: FIXTURE_CONFIG, payments: { crypto: { chainId: 'base-mainnet' } } } as unknown as AntseedConfig,
    suite, evidenceDir, banksDir: join(evidenceDir, 'banks'), address: getAddress('0x' + '1'.repeat(40)), signer: null,
    testTiming: null, target: null, dryRun: true, rpcUrl, ...(runId ? { runId } : {}),
  })
  for (const runId of ['run-fast', undefined]) {
    await assert.rejects(submit('https://rpc.example.com', runId), /waited less than the audit rules .*not rpc\.example\.com/)
  }
  await submit('http://127.0.0.1:8545', 'run-fast')
  assert.deepEqual(calls, [])
})

test('submit sends nothing while the signer has a pending transaction or its pending nonce is unreadable', async (t) => {
  const fixture = await prepareFixtureRun(t, '7')
  for (const chain of [{ pendingNonce: 6, latestNonce: 5 }, { nonceError: new Error('rpc down') }]) {
    const mock = mockV2Suite({ epoch: 7n, ...chain })
    const { tally } = await submitFixture(fixture, mock.suite, { confirm: async () => {} })
    assert.deepEqual(mock.calls, [])
    assert.deepEqual([tally?.submitted, tally?.deferred, tally?.failed], [0, 1, 1])
  }
  // Control: once pending equals latest it sends.
  const clear = mockV2Suite({ epoch: 7n })
  const { tally } = await submitFixture(fixture, clear.suite)
  assert.deepEqual([clear.calls.length, tally?.submitted, tally?.failed], [1, 1, 0])
})

test('after an unmined transaction the models after it are not sent, and are recorded as unsent', async (t) => {
  const fixture = await prepareFixtureRun(t, '7', { models: ['model-a', 'model-b'] })
  const mock = mockV2Suite({ epoch: 7n, kbfSubmit: async () => { throw new ReceiptWaitTimeoutError(['0x' + 'aa'.repeat(32)], 60_000) } })
  const { tally } = await submitFixture(fixture, mock.suite)
  assert.equal(mock.calls.length, 1)
  assert.deepEqual([tally?.notMined, tally?.deferred, tally?.submitted], [1, 1, 0])
  const items = (await unsentEpochRuns(fixture.evidenceDir, '7'))?.outstanding?.items ?? []
  assert.deepEqual(items.map((item) => item.replace(/^[^:]+: /, '')), ['sent but not mined', 'not sent after an unmined transaction'])
})

test('the prompt is asked once, right after the models and verdicts it would send, and cancelling it sends nothing', async (t) => {
  const fixture = await prepareFixtureRun(t, '7', { models: ['model-a', 'model-b', 'model-c'], verdicts: { 'model-b': 'DIFF' } })
  // Another auditor judged model-c's seller: the guards leave that result out, so it isn't listed either.
  const chain = () => mockV2Suite({ epoch: 7n, roster: [OTHER_AUDITOR], serviceEvents: () => [kbfEvent(OTHER_AUDITOR, { serviceHash: serviceHash('model-c'), modelHash: modelHash('model-c') })] })
  const listed = (lines: string[]) => lines.filter((line) => /^model-.*result\(s\)/.test(line))
  const target = { kind: 'local-test' as const, directory: join(fixture.evidenceDir, 'published') }
  const cancelled = chain()
  const asked: number[] = []
  const { lines } = await captured(async () => {
    await assert.rejects(submitFixture(fixture, cancelled.suite, {
      target, confirm: async (count) => { console.log('PROMPT'); asked.push(count); throw new Error('submission cancelled') },
    }), /submission cancelled/)
  })
  assert.deepEqual([asked, cancelled.calls], [[2], []])
  const expected = ['model-a: KBF V2: 1 result(s), 1 SAME: 1=1/0', 'model-b: KBF V2: 1 result(s), 1 DIFF: 1=2/1']
  assert.deepEqual(lines.slice(-3), [...expected, 'PROMPT'])
  assert.deepEqual(listed(lines), expected)
  // A dry run lists the same.
  const dry = await captured(() => submitFixture(fixture, chain().suite, { target, dryRun: true }))
  assert.deepEqual(listed(dry.lines), expected)
})

/** One submit of a prepared fixture, with nothing published and nothing to confirm unless `overrides` say so. */
function submitFixture(
  fixture: Awaited<ReturnType<typeof prepareFixtureRun>>, suite: VerificationV2Suite, overrides: Partial<SubmitV2Input> = {},
) {
  return submitV2({
    config: fixture.config, suite, evidenceDir: fixture.evidenceDir, banksDir: fixture.banksDir, address: fixture.auditor.address,
    signer: fixture.auditor, testTiming: null, target: null, dryRun: false, pendingTxSettleMs: 0, ...overrides,
  })
}

/** The lines `console` printed while `run` ran. */
async function captured<T>(run: () => Promise<T>): Promise<{ value: T; lines: string[] }> {
  const { log, warn } = console
  const lines: string[] = []
  console.log = (...args: unknown[]) => { lines.push(args.join(' ')) }
  console.warn = (...args: unknown[]) => { lines.push(args.join(' ')) }
  try {
    return { value: await run(), lines }
  } finally {
    console.log = log
    console.warn = warn
  }
}

const OTHER_AUDITOR = getAddress('0x' + '6'.repeat(40))
const PAYOUT = getAddress('0x' + '7'.repeat(40))
function kbfEvent(auditor: string, overrides: Partial<ServiceAuditedEvent> = {}): ServiceAuditedEvent {
  return {
    agentId: 1n, serviceHash: serviceHash('model-a'), auditor, reporter: auditor, modelHash: modelHash('model-a'), verdict: VERIFIER_VERDICT.SAME, checks: 0, round: 0n,
    reports: 1, required: 1, blockNumber: 15, logIndex: 1, transactionHash: '0x' + 'a1'.repeat(32), ...overrides,
  }
}

test('once the chain is in the next epoch, or its epoch is unreadable, nothing is published or sent', async (t) => {
  for (const [epochAfter, reason] of [
    [() => 8n, /the chain is in epoch 8 now, so nothing of model-a from epoch 7 is published/],
    [() => { throw new Error('rpc down') }, /could not read the epoch on the chain right before the upload \(rpc down\)/],
  ] as const) {
    const fixture = await prepareFixtureRun(t, '7')
    const directory = join(fixture.evidenceDir, '..', 'published')
    let sending = false
    // The epoch moves right before the first send: after the preparation, before anything is public.
    const mock = mockV2Suite({ epoch: 7n, epochNow: () => (sending ? epochAfter() : 7n), onNonceRead: () => { sending = true } })
    const { tally } = await submitFixture(fixture, mock.suite, { target: { kind: 'local-test', directory } })
    assert.deepEqual([mock.calls.length, tally?.failed], [0, 1])
    assert.match(tally!.unsent[0]!.detail, reason)
    assert.deepEqual(await readdir(directory).catch(() => []), [])
  }
})

test('a submit that loses every model to the next epoch during its preparation counts them as failed', async (t) => {
  const fixture = await prepareFixtureRun(t, '7', { models: ['model-a', 'model-b'] })
  const mock = mockV2Suite({ epoch: 7n, epochNow: () => 8n })
  const window = { epoch: 7n, startedAt: Date.parse('2026-10-07T00:00:00.000Z') / 1_000, endsAt: Date.parse('2026-10-08T00:00:00.000Z') / 1_000 }
  const submission = await v2SubmissionSource({ evidenceDir: fixture.evidenceDir, window, testTiming: null })
  const { tally } = await submitFixture(fixture, mock.suite, { prefetched: { window, submission: submission! } })
  assert.deepEqual([mock.calls.length, tally?.failed], [0, 2])
  assert.match(tally!.unsent[0]!.detail, /KBF V2 takes only the current epoch \(8\); this audit is of epoch 7/)
})

test('a DIFF names its check and goes out with its evidence published; without a publication it is not sent', async (t) => {
  const fixture = await prepareFixtureRun(t, '7', { verdict: 'DIFF' })
  const held = mockV2Suite({ epoch: 7n })
  const left = await submitFixture(fixture, held.suite)
  assert.deepEqual([held.calls.length, left.dropped.map((row) => [row.code, row.held])], [0, [['unpublished-diff', true]]])
  assert.match((await unsentEpochRuns(fixture.evidenceDir, '7'))!.outstanding!.items[0]!, /DIFF requires IPFS publication/)
  const sent = mockV2Suite({ epoch: 7n })
  await submitFixture(fixture, sent.suite, { target: { kind: 'local-test', directory: join(fixture.evidenceDir, '..', 'published') } })
  assert.deepEqual(sent.calls[0]!.serviceResults.map((row) => [row.verdict, row.checks]), [[VERIFIER_VERDICT.DIFF, 1]])
  assert.match(sent.calls[0]!.evidenceUri, /^ipfs:\/\//)
})

/** A built-in audited model: only their waiting reports have a confirmer. */
const channelWith = (usable: boolean, heldModels: string[] = [], sharedAt: number | null = null): ChannelView => ({
  usable, progress: new Map(), workedOn: new Set(), announcedTurns: [], tee: { nones: [], answers: [] },
  reports: { now: 0, audits: [], answers: [], turns: [], sharedAt: sharedAt === null ? {} : Object.fromEntries(heldModels.map((model) => [model, sharedAt])), lastPostAt: new Map() },
  own: {
    version: 1, auditor: OTHER_AUDITOR, epoch: 7, startedAt: 0, nones: [], confirming: [], answers: [], unfetched: {},
    audits: heldModels.map((model) => ({ model, key: model, audit: { kind: 'kbf', evidenceHash: model, finishedAt: sharedAt } })) as ChannelView['own']['audits'],
  },
})
const dayStart = Date.parse('2026-10-07T00:00:00.000Z') / 1_000
/** An epoch of a week, so its last day is far away. */
const longEpoch = async (evidenceDir: string) => {
  const window = { epoch: 7n, startedAt: dayStart, endsAt: dayStart + 604_800 }
  return { window, submission: (await v2SubmissionSource({ evidenceDir, window, testTiming: null }))! }
}

test('with the auditor channel working, a model with a DIFF stays unsent and unpublished as a whole', async (t) => {
  const fixture = await prepareFixtureRun(t, '7', { models: ['model-a', 'model-b'], verdicts: { 'model-a': 'DIFF' } })
  const directory = join(fixture.evidenceDir, '..', 'published')
  const submit = async (channel: ChannelView | null) => {
    const { suite, calls } = mockV2Suite({ epoch: 7n })
    const { lines } = await captured(async () => submitFixture(fixture, suite, {
      target: { kind: 'local-test', directory }, channel, prefetched: await longEpoch(fixture.evidenceDir),
    }))
    return { sent: calls.flatMap(({ serviceResults }) => serviceResults.map((row) => row.verdict)), output: lines.join('\n') }
  }
  const held = await submit(channelWith(true))
  assert.deepEqual(held.sent, [VERIFIER_VERDICT.SAME])
  assert.match(held.output, /model-a: goes to the other auditors first/)
  assert.equal((await readdir(directory)).length, 1, 'only the clean model is public')
  assert.match((await unsentEpochRuns(fixture.evidenceDir, '7'))!.outstanding!.items.join(), /model-a: shared with the other auditors, not sent yet/)
  // The signed audit waits: nothing newer of its model overtakes it, whatever its verdict.
  assert.deepEqual((await submit(channelWith(true, ['model-b', 'model-a']))).sent, [])
  assert.ok((await submit(channelWith(false))).sent.includes(VERIFIER_VERDICT.DIFF), 'a channel that does not work holds nothing')
})

test('a DIFF or a billing FAULT holds the whole model on both contracts, and so does any auditor\'s audit of it in the channel', async (t) => {
  const fixture = await prepareFixtureRun(t, '7', { billed: true, models: ['model-a', 'model-b', 'model-c'], verdicts: { 'model-a': 'DIFF' }, overbilled: ['model-b'] })
  const submit = async (channel: ChannelView | null, chain: Partial<Parameters<typeof mockV2Suite>[0]> = {}) => {
    const mock = mockV2Suite({ epoch: 7n, billing: {}, ...chain })
    await captured(async () => submitFixture(fixture, mock.suite, {
      target: { kind: 'local-test', directory: join(fixture.evidenceDir, '..', 'published') }, channel, prefetched: await longEpoch(fixture.evidenceDir), dryRun: false,
    }).catch(() => null))
    return [mock.calls, mock.billingCalls].map((calls) => calls.map((call) => call.modelHash))
  }
  const [a, b, c] = ['model-a', 'model-b', 'model-c'].map(modelHash) as [string, string, string]
  const channel = channelWith(true)
  const waiting: ChannelView['reports']['audits'][number] = {
    kind: 'billing', epoch: 7, modelHash: c, auditor: OTHER_AUDITOR, finishedAt: dayStart, evidenceHash: '0x' + 'e7'.repeat(32), signature: '0x',
    serviceResults: [{ agentId: '9', serviceHash: serviceHash('model-c'), verdict: INTEGRITY_VERDICT.FAULT, faultFlags: INPUT_OVERBILL }],
  }
  assert.deepEqual(await submit({ ...channel, reports: { ...channel.reports, audits: [waiting] } }), [[], []])
  // An audit's evidence shows what its auditor found for the other contract too, so it waits until that can be shared.
  assert.deepEqual(await submit(channel, { kbfReadFails: () => true }), [[], [c]], 'KBF V2 cannot be prepared')
  const rpcDown = () => { throw new Error('billing rpc down') }
  for (const billing of [{ serviceEvents: rpcDown }, { checksUnreadable: true }]) {
    assert.deepEqual(await submit(channel, { billing }), [[c], []], 'nor can billing')
  }
  const observed = [0, 5_000, 5_000, 0, 5_000]
  assert.deepEqual(await submit(channel, { billing: { serviceEvents: rpcDown, penalties: observed } }), [[b, c], []], 'a finding without a penalty is no FAULT')
  assert.deepEqual(await submit(channel, { billing: { serviceEvents: rpcDown, canAct: () => false } }), [[b, c], []], 'an auditor of KBF V2 alone has no FAULT to share')
  assert.deepEqual(await submit(channelWith(true, ['model-c'])), [[], []], 'nothing newer overtakes a held audit')
  assert.deepEqual(await submit(channel, { canAct: false }), [[], [a, c]], 'an auditor of the billing audits alone holds its FAULT')
  const lapsed = { ...waiting, finishedAt: dayStart - 30 * 3_600 }
  assert.deepEqual(await submit({ ...channel, reports: { ...channel.reports, audits: [lapsed] } }), [[c], [c]])
  assert.deepEqual((await submit(null)).map((models) => new Set(models)), [new Set([a, b, c]), new Set([a, b, c])], 'without a channel nothing waits')
})

test('a KBF audit that shows a FAULT is shared after the billing audit with it, and nothing waits in the epoch\'s last day', async (t) => {
  const fixture = await prepareFixtureRun(t, '7', { billed: true, models: ['model-a', 'model-b'], overbilled: ['model-b'] })
  const down: MockBilling = { serviceEvents: () => { throw new Error('billing rpc down') } }
  const prepared = async (kind: 'kbf' | 'billing', billing: MockBilling) => {
    const { value } = await captured(async () => prepareV2Audits(kind, {
      config: fixture.config, suite: mockV2Suite({ epoch: 7n, billing }).suite, evidenceDir: fixture.evidenceDir, banksDir: fixture.banksDir, address: fixture.auditor.address,
      signer: fixture.auditor, testTiming: null, target: { kind: 'local-test', directory: 'unused' }, dryRun: false, channel: channelWith(true),
    }, await longEpoch(fixture.evidenceDir), new Set()))
    return value.items.map(({ audit }) => audit.model)
  }
  assert.deepEqual(await prepared('billing', {}), ['model-a', 'model-b'])
  assert.deepEqual(await prepared('kbf', {}), ['model-a'], 'the FAULT is not shared yet')
  assert.deepEqual(await prepared('kbf', down), ['model-a'], 'nor can it be')
  const shared = [billingEvent(fixture.auditor.address, { serviceHash: serviceHash('model-b'), modelHash: modelHash('model-b') })]
  const modelEvents = [{
    modelHash: modelHash('model-b'), auditor: fixture.auditor.address, epoch: 7n, evidenceHash: '0x' + 'ee'.repeat(32), evidenceUri: 'ipfs://bafy', resultCount: 1,
    blockNumber: 15, logIndex: 2, transactionHash: shared[0]!.transactionHash,
  } as ModelAuditedEvent]
  assert.deepEqual(await prepared('kbf', { serviceEvents: () => shared, modelEvents }), ['model-a', 'model-b'], 'the others know the FAULT')

  const { suite, calls } = mockV2Suite({ epoch: 7n, billing: down })
  await captured(() => submitFixture(fixture, suite, { target: { kind: 'local-test', directory: join(fixture.evidenceDir, '..', 'published') }, channel: channelWith(true) }))
  assert.equal(calls.length, 2, 'this epoch is a day long')
})

test('a billing audit that shows a DIFF still to be shared names it, and its FAULT then holds no model audit back', async (t) => {
  const fixture = await prepareFixtureRun(t, '7', { billed: true, models: ['model-a', 'model-b'], verdicts: { 'model-a': 'DIFF' }, overbilled: ['model-b'] })
  const { window, submission } = await longEpoch(fixture.evidenceDir)
  const prepared = async (kind: 'kbf' | 'billing', { canAct = true, endsAt = window.endsAt, billingToShare = new Set<string>() } = {}) => (await captured(async () => prepareV2Audits(kind, {
    config: fixture.config, suite: mockV2Suite({ epoch: 7n, canAct, billing: {} }).suite, evidenceDir: fixture.evidenceDir, banksDir: fixture.banksDir, address: fixture.auditor.address,
    signer: fixture.auditor, testTiming: null, target: { kind: 'local-test', directory: 'unused' }, dryRun: false, channel: channelWith(true),
  }, { window: { ...window, endsAt }, submission }, new Set(), billingToShare))).value.items
  const named = async (options?: Parameters<typeof prepared>[1]) => (
    (await prepared('billing', options)).map(({ audit, unsharedDiffs }) => [audit.model, [...unsharedDiffs ?? []]])
  )
  assert.deepEqual(await named(), [['model-a', [resultTimeKey(1n, serviceHash('model-a'))]], ['model-b', []]])
  assert.deepEqual(await named({ canAct: false }), [['model-a', []], ['model-b', []]], 'an auditor of the billing audits alone has no DIFF to share')
  assert.deepEqual(await named({ endsAt: dayStart + 86_400 }), [['model-a', []], ['model-b', []]], 'nothing waits in the epoch\'s last day')

  const models = async (billingToShare?: Set<string>) => (await prepared('kbf', billingToShare ? { billingToShare } : {})).map(({ audit }) => audit.model)
  assert.deepEqual(await models(), ['model-a'])
  const faulty = (await prepared('billing')).find(({ audit }) => audit.model === 'model-b')!
  assert.deepEqual(await models(new Set([faulty.audit.evidenceHash])), ['model-a', 'model-b'], 'both are shared together')
})

test('a shared audit waits for its own day also while the channel does not work; one nobody got does not', () => {
  const [now, end] = [1_000_000, 1_400_000]
  const held = (view: ChannelView, at = now) => [...heldModels(view, at, end)]
  assert.deepEqual(held(channelWith(false, ['Model-a'], now - 3_700)), ['model-a'])
  assert.deepEqual(held(channelWith(false, ['model-a'], now - 86_400)), [], 'overdue')
  assert.deepEqual(held(channelWith(false, ['model-a'], end - 86_500), end - 86_400), [], 'the epoch\'s last day')
  assert.deepEqual(held(channelWith(false, ['model-a'])), [], 'nobody got it')
  assert.deepEqual(held(channelWith(true, ['model-a'], now - 86_400)), ['model-a'], 'the exchange sends it')
})

test('in the last day of the epoch a DIFF is submitted at once, channel or not', async (t) => {
  const fixture = await prepareFixtureRun(t, '7', { verdict: 'DIFF' })
  const { suite, calls } = mockV2Suite({ epoch: 7n })
  await submitFixture(fixture, suite, { target: { kind: 'local-test', directory: join(fixture.evidenceDir, '..', 'published') }, channel: channelWith(true) })
  assert.equal(calls[0]!.serviceResults[0]!.verdict, VERIFIER_VERDICT.DIFF)
})

const WAITING_MODEL = Object.keys(auditedModels()).sort()[0]!

/** An epoch whose only result waits beside a confirmation of seller 2 that has started and is to be audited again. */
async function waitingConfirmationFixture(t: test.TestContext, as?: Wallet) {
  const root = await mkdtemp(join(tmpdir(), 'antseed-submit-v2-hold-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const evidenceDir = join(root, 'evidence')
  const banksDir = join(root, 'banks')
  const [seller, confirmed] = Array.from({ length: 2 }, () => new Wallet(Wallet.createRandom().privateKey)) as [Wallet, Wallet]
  const auditor = as ?? new Wallet(Wallet.createRandom().privateKey)
  const audit: FixtureAudit = { agentId: '1', seller, model: WAITING_MODEL, service: WAITING_MODEL, verdict: 'SAME', reference: referenceFixture(WAITING_MODEL, 20) }
  await openAuditWindow({ evidenceDir, epoch: '7', model: WAITING_MODEL, runId: 'run-1', sellers: [peerIdOf(seller)], now: () => Date.parse('2026-10-07T00:01:00.000Z') })
  await writeSignedAuditRun({
    evidenceDir, banksDir, runId: 'run-1', epoch: '7', auditor, audits: [audit],
    failures: { [WAITING_MODEL]: [{
      peerId: peerIdOf(confirmed), agentId: '2', service: WAITING_MODEL, status: 'FAILED' as const, reason: 'connection reset',
      outcomeReason: { version: 1, code: 'transport_error', summary: 'connection reset', retryable: true, source: 'transport', affectedBatchCount: 1, totalBatchCount: 1, nextAction: 'retry later' } as never,
      confirming: ['kbf'], confirmingReportedAt: Date.parse('2026-10-06T22:00:00.000Z') / 1_000,
    }] },
  })
  await closeFinishedAuditWindows({ evidenceDir, epoch: '7', state: await loadEpochState(evidenceDir, '7'), secondsLeftInEpoch: 86_400 })
  const config = { verifier: FIXTURE_CONFIG } as unknown as AntseedConfig
  return { evidenceDir, banksDir, auditor, seller, config }
}

test('a model is held while a confirmation of it, still this auditor\'s turn, waits to be audited again', async (t) => {
  const fixture = await waitingConfirmationFixture(t)
  const waiting = { agentId: 2n, modelHash: modelHash(WAITING_MODEL), serviceHash: serviceHash(WAITING_MODEL), verdict: VERIFIER_VERDICT.DIFF, checks: 1, required: 2 }
  const roster = [OTHER_AUDITOR, fixture.auditor.address]
  // The other auditor's DIFF on seller 2 waits, and this auditor confirms it.
  const held = mockV2Suite({ epoch: 7n, roster, serviceEvents: () => [kbfEvent(OTHER_AUDITOR, waiting)] })
  const { value, lines } = await captured(() => submitFixture(fixture, held.suite))
  assert.deepEqual([held.calls, value.tally], [[], null])
  assert.ok(lines.some((line) => /confirmation\(s\) of this model wait to be audited again/.test(line)))
  const unsent = await unsentEpochRuns(fixture.evidenceDir, '7')
  assert.ok(unsent?.outstanding?.items.some((item) => /1: held for the model's confirmations/.test(item)))

  // Unreadable turns hold it too.
  const unreadable = mockV2Suite({ epoch: 7n, roster, serviceEvents: () => { throw new Error('rpc down') } })
  const failed = await captured(() => submitFixture(fixture, unreadable.suite).catch((error: Error) => error.message))
  assert.ok(failed.lines.some((line) => /every confirmation waiting to be audited again holds its model this time/.test(line)))
  assert.deepEqual(unreadable.calls, [])

  // Settled, or the DIFF of this operator's other key: no confirmation of this auditor's waits, so the model goes out.
  const payouts = new Map([OTHER_AUDITOR, fixture.auditor.address].map((key) => [getAddress(key), PAYOUT]))
  for (const chain of [
    { round: () => 1n, serviceEvents: () => [kbfEvent(OTHER_AUDITOR, waiting)] },
    { payouts, serviceEvents: () => [kbfEvent(OTHER_AUDITOR, { ...waiting, reporter: PAYOUT })] },
  ]) {
    const free = mockV2Suite({ epoch: 7n, roster, ...chain })
    await submitFixture(await waitingConfirmationFixture(t, fixture.auditor), free.suite)
    assert.equal(free.calls.length, 1)
  }
})

test('billing reports hold KBF V2\'s results only while the billing audits are attached and readable', async (t) => {
  const roster = async () => {
    const fixture = await waitingConfirmationFixture(t)
    return { fixture, roster: [OTHER_AUDITOR, fixture.auditor.address] }
  }
  // The other auditor's FAULT on seller 2 waits for this auditor, and nothing on KBF V2.
  const waiting = () => [billingEvent(OTHER_AUDITOR, { agentId: 2n, modelHash: modelHash(WAITING_MODEL), serviceHash: serviceHash(WAITING_MODEL), transactionHash: FIRST_TX })]
  const modelEvents = [{
    modelHash: modelHash(WAITING_MODEL), auditor: OTHER_AUDITOR, epoch: 7n, evidenceHash: '0x' + '00'.repeat(32), evidenceUri: 'ipfs://example', resultCount: 1,
    blockNumber: 15, logIndex: 2, transactionHash: FIRST_TX,
  } as ModelAuditedEvent]
  const sent = async (billing: MockBilling) => {
    const { fixture, roster: auditors } = await roster()
    const mock = mockV2Suite({ epoch: 7n, roster: auditors, billing: { modelEvents, ...billing } })
    const { lines } = await captured(() => submitFixture(fixture, mock.suite).catch((error: Error) => error))
    return { kbf: mock.calls.length, lines: lines.join('\n') }
  }
  assert.equal((await sent({ serviceEvents: waiting })).kbf, 0, 'attached: the model waits for its billing confirmation')
  assert.equal((await sent({ serviceEvents: waiting, attached: () => false })).kbf, 1, 'taken out')
  const unreadable = await sent({ serviceEvents: () => { throw new Error('billing rpc down') } })
  assert.equal(unreadable.kbf, 1, 'unreadable')
  assert.match(unreadable.lines, /Could not read which billing confirmations are still this auditor's/)
  assert.equal((await sent({ serviceEvents: waiting, attached: () => { throw new Error('registry rpc down') } })).kbf, 1, 'unknown whether attached')
})

test('an audit reported this epoch is not sent again, and goes out on the same evidence once a revocation dropped it', async (t) => {
  const fixture = await prepareFixtureRun(t, '7')
  const first = mockV2Suite({ epoch: 7n })
  await submitFixture(fixture, first.suite)
  const { evidenceHash } = first.calls[0]!
  const own = kbfEvent(fixture.auditor.address, { transactionHash: '0x' + '11'.repeat(32) })
  const chain = {
    serviceEvents: () => [own],
    modelEvents: [{
      modelHash: modelHash('model-a'), auditor: fixture.auditor.address, epoch: 7n, evidenceHash, evidenceUri: '', resultCount: 1,
      blockNumber: 15, logIndex: 2, transactionHash: own.transactionHash,
    } as ModelAuditedEvent],
  }
  const again = mockV2Suite({ epoch: 7n, ...chain })
  const left = await submitFixture(fixture, again.suite)
  assert.deepEqual([again.calls.length, left.dropped.map((row) => row.code)], [0, ['already-on-chain']])
  // The round moved and nothing was recorded since: the report no longer counts.
  const revoked = mockV2Suite({ epoch: 7n, ...chain, round: () => 1n })
  const resent = await submitFixture(fixture, revoked.suite)
  assert.deepEqual([revoked.calls.length, resent.tally?.submitted, resent.tally?.recovered], [1, 1, 0])
})

test('a report the operator\'s other key sent is its own: not sent again', async (t) => {
  const fixture = await prepareFixtureRun(t, '7')
  const payouts = new Map([[OTHER_AUDITOR, PAYOUT], [fixture.auditor.address, PAYOUT]])
  // Its block time is later than this run's audit, so the two keys' verdicts are the same report.
  const mock = mockV2Suite({ epoch: 7n, payouts, serviceEvents: () => [kbfEvent(OTHER_AUDITOR, { reporter: PAYOUT })] })
  const outcome = await submitFixture(fixture, mock.suite)
  assert.deepEqual([mock.calls.length, outcome.dropped.map((row) => row.code)], [0, ['already-on-chain']])
})

test('a report another auditor makes after the preparation stops the send', async (t) => {
  const fixture = await prepareFixtureRun(t, '7')
  let sending = false
  const mock = mockV2Suite({ epoch: 7n, onNonceRead: () => { sending = true }, serviceEvents: () => (sending ? [kbfEvent(OTHER_AUDITOR)] : []) })
  const { tally } = await submitFixture(fixture, mock.suite)
  assert.deepEqual([mock.calls.length, tally?.held], [0, 1])
  assert.match(tally!.unsent[0]!.detail, /already judged this epoch/)
})

test('after a submit, the results still waiting for another auditor are listed by payout address', async (t) => {
  const fixture = await prepareFixtureRun(t, '7')
  let sent = false
  const payouts = new Map([[fixture.auditor.address, PAYOUT], [OTHER_AUDITOR, PAYOUT]])
  const diff = { verdict: VERIFIER_VERDICT.DIFF, checks: 1, required: 2, reporter: PAYOUT, agentId: 3n }
  const mock = mockV2Suite({
    epoch: 7n, payouts, kbfSubmit: async () => { sent = true; return { hash: '0x' + '11'.repeat(32), blockNumber: 20, logs: [] } },
    // Both of the operator's keys flagged agent 3: one vote of two.
    serviceEvents: () => (sent ? [kbfEvent(fixture.auditor.address, { reporter: PAYOUT }), kbfEvent(fixture.auditor.address, diff), kbfEvent(OTHER_AUDITOR, diff)] : []),
  })
  const { lines } = await captured(() => submitFixture(fixture, mock.suite))
  assert.ok(lines.some((line) => line.includes('model-a: 1 recorded, 1 waiting for another auditor')), lines.join('\n'))
  assert.ok(lines.some((line) => line.includes('agent 3: DIFF 1/2')), lines.join('\n'))
})

test('a submit records what it left unsent, then covers its runs, and writes the epoch overview', async (t) => {
  const fixture = await prepareFixtureRun(t, '7')
  const pending = mockV2Suite({ epoch: 7n, pendingNonce: 6, latestNonce: 5 })
  await submitFixture(fixture, pending.suite, { confirm: async () => {} })
  const left = await unsentEpochRuns(fixture.evidenceDir, '7')
  assert.deepEqual(left?.runIds, ['run-1'])
  assert.deepEqual(left?.outstanding?.items, ['model-a: not sent while earlier transaction(s) are pending'])
  await submitFixture(fixture, mockV2Suite({ epoch: 7n }).suite)
  assert.equal(await unsentEpochRuns(fixture.evidenceDir, '7'), null, 'everything was sent')
  assert.match(await readFile(epochOverviewPath(fixture.evidenceDir, '7'), 'utf8'), /model-a/)
})

test('the first submit of an epoch says once what the last one left', async (t) => {
  const fixture = await prepareFixtureRun(t, '6')
  await recordSubmitOutcome(fixture.evidenceDir, '6', ['run-1'], [{ model: 'model-a', detail: 'model-a: failed (rpc down)' }])
  const submit = () => captured(() => submitFixture(fixture, mockV2Suite({ epoch: 7n }).suite))
  const warned = (lines: string[]) => lines.filter((line) => /Epoch 6 ended with results that may never have reached the chain/.test(line))
  const first = warned((await submit()).lines)
  assert.equal(first.length, 1)
  assert.match(first[0]!, /model-a: failed \(rpc down\)/)
  assert.deepEqual(warned((await submit()).lines), [])
  const idle = await captured(() => submitFixture(fixture, mockV2Suite({ epoch: 9n }).suite))
  assert.ok(idle.lines.some((line) => /Nothing to submit: no verifier run completed this epoch yet/.test(line)))
})

test('a dry run sends nothing, and leaves what it decided and no submission record', async (t) => {
  const fixture = await prepareFixtureRun(t, '7')
  const read = async () => JSON.parse(await readFile(dryRunPreparedPath(fixture.evidenceDir, '7'), 'utf8')) as { state: string; runIds: string[]; rows: PreparedRowDecisionV1[] }
  await submitFixture(fixture, mockV2Suite({ epoch: 7n }).suite, { dryRun: true })
  const sent = await read()
  assert.deepEqual([sent.state, sent.runIds, sent.rows.map((row) => row.decision)], ['complete', ['run-1'], ['send']])
  assert.equal((await unsentEpochRuns(fixture.evidenceDir, '7'))?.outstanding, null)
  // A dry run that fails half-way never leaves the older file looking current.
  await assert.rejects(submitFixture(fixture, mockV2Suite({ epoch: 7n, serviceEvents: () => { throw new Error('rpc down') } }).suite, { dryRun: true }), /rpc down/)
  assert.equal((await read()).state, 'incomplete')
})

test('a dry run\'s row is sent when an audit of its model takes it, else it has the reason it was left out', () => {
  const row = (agentId: string, decision: PreparedRowDecisionV1['decision'] = 'send'): PreparedRowDecisionV1 => ({
    model: 'model-a', peerId: '', agentId, service: 'model-a', serviceHash: serviceHash('model-a'), auditId: null, reportKey: null, evidenceHash: null,
    verdict: 'SAME', decision, reasonCode: decision === 'send' ? null : 'failed',
  })
  const drop = (agentId: bigint, code: string, held = false) => ({ agentId, serviceHash: serviceHash('model-a'), reason: code, code, ...(held ? { held: true as const } : {}) })
  const result = decisionsAfterGuards([row('1'), row('2'), row('3'), row('4', 'excluded')], [
    { model: 'model-a', sent: [], dropped: [], none: null },
    { model: 'model-a', sent: [{ agentId: 1n, serviceHash: serviceHash('model-a') }], dropped: [drop(2n, 'confirmation-hold', true), drop(3n, 'already-on-chain')], none: null },
  ])
  assert.deepEqual(result.decisions.map((entry) => [entry.decision, entry.reasonCode]), [
    ['send', null], ['held', 'confirmation-hold'], ['already-on-chain', 'already-on-chain'], ['excluded', 'failed'],
  ])
  assert.deepEqual(result.alreadyOnChain, [{ model: 'model-a', count: 1 }])
  assert.deepEqual(decisionsAfterGuards([row('1')], [{ model: 'model-a', sent: [], dropped: [], none: 'no-role' }]).decisions[0]!.reasonCode, 'no-role')
})

test('a second audit of a model gets its own ledger key, so the first one\'s audit times and evidence stay', () => {
  const entry = (status: ModelAuditLedgerEntryV1['status'], evidenceHash: string) => ({ status, evidenceHash }) as ModelAuditLedgerEntryV1
  const audit = { key: 'model-a', evidenceHash: '0xAA', evidencePath: '/first.json' } as PreparedModelAudit
  const keyWith = (models: Record<string, ModelAuditLedgerEntryV1>) => withLedgerKey(audit, { models }, '/evidence', 'run-1')
  assert.equal(keyWith({}), audit)
  assert.equal(keyWith({ 'model-a': entry('submitted', '0xaa') }), audit, 'the same evidence is the same audit')
  assert.equal(keyWith({ 'model-a': entry('failed', '0xbb') }), audit, 'an unfinished attempt keeps its key')
  const second = keyWith({ 'model-a': entry('submitted', '0xbb') })
  assert.equal(second.key, 'model-a~2')
  assert.notEqual(second.evidencePath, audit.evidencePath)
  assert.equal(keyWith({ 'model-a': entry('submitted', '0xbb'), 'model-a~2': entry('submitted', '0xcc') }).key, 'model-a~3')
})

test('without a publication the SAMEs of a model go out and only its DIFF is held', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'antseed-submit-v2-unpublished-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const [evidenceDir, banksDir] = [join(root, 'evidence'), join(root, 'banks')]
  const [auditor, ...sellers] = Array.from({ length: 4 }, () => new Wallet(Wallet.createRandom().privateKey)) as [Wallet, Wallet, Wallet, Wallet]
  const row = (index: number, verdict: FixtureAudit['verdict'], extra: Partial<FixtureAudit> = {}): FixtureAudit => ({
    agentId: String(index), seller: sellers[index - 1]!, model: 'model-a', service: 'model-a', verdict, reference: referenceFixture('model-a', 20), ...extra,
  })
  // Seller 3 is a DIFF by the token-count pre-check alone, which KBF V2 does not take: a SAME there.
  await writeSignedAuditRun({ evidenceDir, banksDir, runId: 'run-1', epoch: '7', auditor, audits: [row(1, 'SAME'), row(2, 'DIFF'), row(3, 'DIFF', { tokenizerMismatch: true })] })
  const mock = mockV2Suite({ epoch: 7n })
  const fixture = { evidenceDir, banksDir, auditor, seller: sellers[0]!, config: { verifier: FIXTURE_CONFIG } as unknown as AntseedConfig }
  // Dry-run preview must record the projected V2 verdict (`SAME`) matching what the transaction sends.
  await submitFixture(fixture, mock.suite, { dryRun: true })
  const preview = JSON.parse(await readFile(dryRunPreparedPath(evidenceDir, '7'), 'utf8')) as { rows: PreparedRowDecisionV1[] }
  const seller3Preview = preview.rows.find((entry) => entry.agentId === '3')
  assert.equal(seller3Preview?.decision, 'send')
  assert.equal(seller3Preview?.verdict, 'SAME')
  assert.equal(seller3Preview?.localVerdict, 'DIFF')
  const { tally, dropped } = await submitFixture(fixture, mock.suite)
  assert.deepEqual(mock.calls.map((call) => call.serviceResults.map((entry) => [entry.agentId, entry.verdict])), [[[1n, VERIFIER_VERDICT.SAME], [3n, VERIFIER_VERDICT.SAME]]])
  assert.deepEqual([tally?.submitted, tally?.held, tally?.failed], [1, 0, 0])
  assert.deepEqual(dropped.map((entry) => [entry.agentId, entry.code]), [[2n, 'unpublished-diff']])
})

test('a confirmation of a waiting DIFF goes out while another alias of the seller holds a live SAME', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'antseed-submit-v2-same-confirm-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const [seller, auditor] = Array.from({ length: 2 }, () => new Wallet(Wallet.createRandom().privateKey)) as [Wallet, Wallet]
  const first = await publishedFirstDiff(t, seller)
  const confirmService = WAITING_MODEL
  const confirmHash = serviceHash(confirmService)
  const lowerService = Array.from({ length: 50 }, (_, i) => `alias-${i}`).find((name) => serviceHash(name) < confirmHash)!
  const lowerHash = serviceHash(lowerService)

  const [evidenceDir, banksDir] = [join(root, 'evidence'), join(root, 'banks')]
  const ref = referenceFixture(WAITING_MODEL, 20)
  // Lower-hash service is a tokenizer-only DIFF (projects to SAME in V2, no confirmation);
  // higher-hash service is a passing SAME confirmation of the waiting DIFF on WAITING_MODEL.
  await writeSignedAuditRun({
    evidenceDir, banksDir, runId: 'run-1', epoch: '7', auditor, completedAt: '2026-10-07T01:30:00.000Z',
    audits: [
      { agentId: '2', seller, model: WAITING_MODEL, service: lowerService, verdict: 'DIFF', tokenizerMismatch: true, reference: ref, auditSalt: 'alias' },
      {
        agentId: '2', seller, model: WAITING_MODEL, service: confirmService, verdict: 'SAME', reference: ref,
        confirmsDiff: true, confirming: { checks: ['kbf'], reportedAt: atEpochTime('00:10:00') },
      },
    ],
  })
  const mock = mockV2Suite({
    epoch: 7n, roster: [first.auditor.address, auditor.address], serviceEvents: () => [first.event],
    modelEvents: [first.modelEvent], blockTime: first.blockTime,
  })
  ;(mock.suite.kbf as unknown as { serviceStatus: (_id: bigint, hash: string) => Promise<unknown> }).serviceStatus = async (_id, hash) => ({
    modelHash: modelHash(WAITING_MODEL), verdict: hash === lowerHash ? VERIFIER_VERDICT.SAME : VERIFIER_VERDICT.NONE,
    epoch: 6n, validUntilEpoch: 8n, updatedAt: 1n, diffChecks: 0,
  })
  const published = join(root, 'published')
  const fixture = { evidenceDir, banksDir, auditor, seller, config: { verifier: FIXTURE_CONFIG } as unknown as AntseedConfig }
  await submitFixture(fixture, mock.suite, { runId: 'run-1', ipfsGateway: first.gatewayUrl, target: { kind: 'local-test', directory: published } })
  assert.deepEqual(
    mock.calls.map((call) => call.serviceResults.map((entry) => [entry.agentId, entry.serviceHash, entry.verdict])),
    [[[2n, lowerHash, VERIFIER_VERDICT.SAME], [2n, confirmHash, VERIFIER_VERDICT.SAME]]],
  )
})

const atEpochTime = (time: string) => Date.parse(`2026-10-07T${time}.000Z`) / 1_000
const FIRST_TX = '0x' + 'f1'.repeat(32)

/** Another auditor's DIFF on seller 2 of `WAITING_MODEL`, sent at 00:10 and published where `gatewayUrl` serves it. */
async function publishedFirstDiff(t: test.TestContext, seller: Wallet) {
  const root = await mkdtemp(join(tmpdir(), 'antseed-submit-v2-first-'))
  const auditor = new Wallet(Wallet.createRandom().privateKey)
  const published = join(root, 'published')
  const [evidenceDir, banksDir] = [join(root, 'evidence'), join(root, 'banks')]
  await writeSignedAuditRun({ evidenceDir, banksDir, runId: 'first', epoch: '7', auditor, audits: [{
    agentId: '2', seller, model: WAITING_MODEL, service: WAITING_MODEL, verdict: 'DIFF', reference: referenceFixture(WAITING_MODEL, 20),
  }] })
  const { suite, calls } = mockV2Suite({ epoch: 7n })
  await submitFixture({ evidenceDir, banksDir, auditor, seller, config: { verifier: FIXTURE_CONFIG } as unknown as AntseedConfig }, suite, { target: { kind: 'local-test', directory: published } })
  const gateway = { up: true }
  const server = createServer(async (request, response) => {
    const body = gateway.up ? await readFile(join(published, decodeURIComponent(request.url ?? '/'))).catch(() => null) : null
    response.writeHead(body ? 200 : 404).end(body ?? undefined)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(async () => {
    await new Promise((done) => server.close(done))
    await rm(root, { recursive: true, force: true })
  })
  const report = { agentId: 2n, modelHash: modelHash(WAITING_MODEL), serviceHash: serviceHash(WAITING_MODEL), verdict: VERIFIER_VERDICT.DIFF, checks: 1, required: 2, transactionHash: FIRST_TX }
  return {
    auditor, gateway, gatewayUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    event: kbfEvent(auditor.address, report),
    modelEvent: {
      modelHash: report.modelHash, auditor: auditor.address, epoch: 7n, evidenceHash: calls[0]!.evidenceHash, evidenceUri: calls[0]!.evidenceUri, resultCount: 1,
      blockNumber: 15, logIndex: 2, transactionHash: FIRST_TX,
    } as ModelAuditedEvent,
    blockTime: (block: number | string) => atEpochTime(block === 15 ? '00:10:00' : '02:00:00'),
  }
}

test('a confirmation offered beside the seller\'s latest result is sent for the DIFF waiting now', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'antseed-submit-v2-alternate-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const [seller, auditor] = Array.from({ length: 2 }, () => new Wallet(Wallet.createRandom().privateKey)) as [Wallet, Wallet]
  const first = await publishedFirstDiff(t, seller)
  const [evidenceDir, banksDir] = [join(root, 'evidence'), join(root, 'banks')]
  const latest: FixtureAudit = { agentId: '2', seller, model: WAITING_MODEL, service: WAITING_MODEL, verdict: 'SAME', reference: referenceFixture(WAITING_MODEL, 20) }
  await writeSignedAuditRun({
    evidenceDir, banksDir, runId: 'run-1', epoch: '7', auditor, completedAt: '2026-10-07T01:30:00.000Z',
    audits: [latest, {
      ...latest, verdict: 'DIFF', auditSalt: 'report', offeredAsAlternate: true, confirmsDiff: true, confirming: { checks: ['kbf'], reportedAt: atEpochTime('00:10:00') },
    }],
  })
  const fixture = { evidenceDir, banksDir, auditor, seller, config: { verifier: FIXTURE_CONFIG } as unknown as AntseedConfig }
  const published = join(root, 'published')
  const submit = async (events: ServiceAuditedEvent[]) => {
    const mock = mockV2Suite({
      epoch: 7n, roster: [first.auditor.address, auditor.address], serviceEvents: () => events, modelEvents: [first.modelEvent], blockTime: first.blockTime,
    })
    const outcome = await submitFixture(fixture, mock.suite, { runId: 'run-1', ipfsGateway: first.gatewayUrl, target: { kind: 'local-test', directory: published } })
    return { ...outcome, calls: mock.calls }
  }
  const sent = await submit([first.event])
  assert.deepEqual(sent.calls.map((call) => call.serviceResults.map((row) => [row.agentId, row.verdict, row.checks])), [[[2n, VERIFIER_VERDICT.DIFF, 1]]])
  assert.deepEqual([sent.tally?.submitted, sent.tally?.held, sent.dropped], [1, 0, []])
  // Its evidence names the DIFF it answers, and the last read before the send found the same one.
  const evidence = (await readdir(join(evidenceDir, 'submissions', 'run-1'))).filter((name) => name.endsWith('.evidence.json'))
  const { results } = JSON.parse(await readFile(join(evidenceDir, 'submissions', 'run-1', evidence[0]!), 'utf8')) as PreparedModelAudit['evidence']
  assert.deepEqual(results.map((row) => [row.agentId, row.confirmation?.auditor, row.confirmation?.sameCheck]), [['2', first.auditor.address, 'kbf']])
  // With no report waiting, the seller's latest result is the one sent.
  await rm(join(evidenceDir, 'submissions'), { recursive: true })
  assert.deepEqual((await submit([])).calls.map((call) => call.serviceResults.map((row) => row.verdict)), [[VERIFIER_VERDICT.SAME]])
})

test('two submits that send different sellers of one model are two audits, each publishing only what it sends', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'antseed-submit-v2-split-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const [sellerA, sellerB, auditor] = Array.from({ length: 3 }, () => new Wallet(Wallet.createRandom().privateKey)) as [Wallet, Wallet, Wallet]
  const first = await publishedFirstDiff(t, sellerB)
  const [evidenceDir, banksDir, published] = [join(root, 'evidence'), join(root, 'banks'), join(root, 'published')]
  const references = { a: freshReferenceFixture(WAITING_MODEL, 'set-a', 20), b: freshReferenceFixture(WAITING_MODEL, 'set-b', 20) }
  const row = { model: WAITING_MODEL, service: WAITING_MODEL }
  await writeSignedAuditRun({ evidenceDir, banksDir, runId: 'run-1', epoch: '7', auditor, completedAt: '2026-10-07T01:30:00.000Z', audits: [
    { ...row, agentId: '1', seller: sellerA, verdict: 'SAME', reference: references.a },
    { ...row, agentId: '2', seller: sellerB, verdict: 'DIFF', reference: references.b },
  ] })
  // Seller A was asked an earlier set, retired since, and seller B the set in use.
  const setPath = epochQuestionSetPath(banksDir, WAITING_MODEL, '7')
  const fixtureSet = (seller: Wallet) => join(dirname(setPath), 'fixture-sets', `${peerIdOf(seller)}.json`)
  const retired = { at: '2026-10-07T01:00:00.000Z', runId: 'run-0', bankExchanges: [] }
  await writeFile(join(dirname(setPath), 'set.published-1.json'), JSON.stringify({ ...JSON.parse(await readFile(fixtureSet(sellerA), 'utf8')) as object, retired }))
  await copyFile(fixtureSet(sellerB), setPath)
  const inUse = () => access(setPath).then(() => true, () => false)

  const fixture = { evidenceDir, banksDir, auditor, seller: sellerA, config: { verifier: FIXTURE_CONFIG } as unknown as AntseedConfig }
  const chain = { services: [first.event], models: [first.modelEvent] }
  const submit = async (transactionHash: string) => {
    const before = new Set(await readdir(published).catch(() => []))
    const mock = mockV2Suite({
      epoch: 7n, roster: [first.auditor.address, auditor.address], serviceEvents: () => chain.services, modelEvents: chain.models, blockTime: first.blockTime,
      kbfSubmit: async () => ({ hash: transactionHash, blockNumber: 20, logs: [] }),
    })
    const outcome = await submitFixture(fixture, mock.suite, { runId: 'run-1', ipfsGateway: first.gatewayUrl, target: { kind: 'local-test', directory: published } })
    const added = (await readdir(published)).filter((name) => !before.has(name))
    const files = (await Promise.all(added.map((name) => readdir(join(published, name), { recursive: true, withFileTypes: true })))).flat().filter((entry) => entry.isFile())
    const text = (await Promise.all(files.map((entry) => readFile(join(entry.parentPath, entry.name), 'utf8')))).join('\n')
    return { ...outcome, call: mock.calls[0], calls: mock.calls.length, publishes: (value: string) => text.includes(value) }
  }
  const ledger = async () => (
    JSON.parse(await readFile(modelAuditLedgerPath(evidenceDir, 'run-1', 8453n, '0x' + '0a'.repeat(20)), 'utf8')) as ModelAuditLedgerV1
  ).models

  // The DIFF seller B waits with can't be read yet, so only seller A is sent.
  first.gateway.up = false
  const one = await submit('0x' + 'a1'.repeat(32))
  assert.deepEqual(one.dropped.map((entry) => [entry.agentId, entry.code, entry.held]), [[2n, 'confirmation-hold', true]])
  assert.deepEqual(one.call!.serviceResults.map((entry) => entry.agentId), [1n])
  assert.deepEqual([one.publishes(peerIdOf(sellerA)), one.publishes(peerIdOf(sellerB))], [true, false])
  assert.deepEqual([one.publishes(references.a.referenceId), one.publishes(references.b.referenceId), one.publishes('set-b-1')], [true, false, false])
  assert.equal(await inUse(), true, 'the questions of the seller left out stay in use')
  const sentA = (await ledger())[WAITING_MODEL]!

  chain.services.push(kbfEvent(auditor.address, { modelHash: modelHash(WAITING_MODEL), serviceHash: serviceHash(WAITING_MODEL), blockNumber: 20, transactionHash: sentA.transactionHash! }))
  first.gateway.up = true
  const two = await submit('0x' + 'b2'.repeat(32))
  assert.deepEqual(two.dropped.map((entry) => [entry.agentId, entry.code]), [[1n, 'already-on-chain']])
  assert.deepEqual(two.call!.serviceResults.map((entry) => [entry.agentId, entry.verdict]), [[2n, VERIFIER_VERDICT.DIFF]])
  assert.deepEqual([two.publishes(peerIdOf(sellerA)), two.publishes(peerIdOf(sellerB))], [false, true])
  assert.deepEqual([two.publishes(references.a.referenceId), two.publishes(references.b.referenceId)], [false, true])
  assert.equal(await inUse(), false, 'published now, so retired')

  // Two entries: the second never replaced the first, whose transaction and audit time are still needed.
  const models = await ledger()
  assert.deepEqual(Object.keys(models), [WAITING_MODEL, `${WAITING_MODEL}~2`])
  const sentB = models[`${WAITING_MODEL}~2`]!
  assert.deepEqual(models[WAITING_MODEL], sentA)
  assert.notEqual(sentA.evidenceHash, sentB.evidenceHash)
  const keyOf = (agentId: bigint) => resultTimeKey(agentId, serviceHash(WAITING_MODEL))
  assert.deepEqual([sentA, sentB].map((entry) => [entry.transactionHash, entry.resultCount, Object.keys(entry.auditedAt!)]), [
    ['0x' + 'a1'.repeat(32), 1, [keyOf(1n)]], ['0x' + 'b2'.repeat(32), 1, [keyOf(2n)]],
  ])
  for (const entry of [sentA, sentB]) assert.equal((JSON.parse(await readFile(entry.evidencePath, 'utf8')) as PreparedModelAudit['evidence']).results.length, 1)
})

/** A run per epoch that audited one seller of `model`, whose billing records show it bills honestly or overbills its input. */
async function billingRuns(t: test.TestContext, runs: Array<{ epoch: string; overbills?: boolean; inputClean?: boolean; tokenizerInputPrice?: number; completedAt?: string; freeReplies?: number | boolean; overheadAt?: number; cache?: 'blind'; overread?: number }>, model = 'model-a') {
  const root = await mkdtemp(join(tmpdir(), 'antseed-submit-v2-billing-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const [evidenceDir, banksDir] = [join(root, 'evidence'), join(root, 'banks')]
  const [auditor, seller] = Array.from({ length: 2 }, () => new Wallet(Wallet.createRandom().privateKey)) as [Wallet, Wallet]
  for (const { epoch, overbills, inputClean, tokenizerInputPrice, completedAt, freeReplies, overheadAt, cache = 'exact', overread } of runs) {
    const audit: FixtureAudit = {
      agentId: '1', seller, model, service: model, reference: referenceFixture(model, 20),
      // A billing flag is a DIFF of the audit beside questions that match.
      ...(overbills || overheadAt !== undefined || cache === 'blind' || overread ? { verdict: 'DIFF', questionsVerdict: 'SAME' } : { verdict: 'SAME' }),
      ...(tokenizerInputPrice !== undefined ? { tokenizerMatch: true, tokenizerInputPrice } : {}),
    }
    audit.billing = await signedBilling({
      audit, behaviour: { protocols: [overread ? 'openai-chat-completions' : 'anthropic-messages'], cache, overread, ...(overbills ? { inflateInput: 1_500, inflateFrom: 2 } : {}), freeAllowance: freeReplies },
    })
    // A prompt of its own on the long text, billed at this input price.
    if (overheadAt !== undefined) audit.inputOverhead = await signedInputOverhead({ audit, auditor, overhead: 6_501, inputPrice: overheadAt })
    if (inputClean) audit.inputOverhead = await signedInputOverhead({ audit, auditor, overhead: 0 })
    await writeSignedAuditRun({ evidenceDir, banksDir, runId: `run-${epoch}`, epoch, auditor, audits: [audit], ...(completedAt ? { completedAt } : {}) })
  }
  return { evidenceDir, banksDir, auditor, seller, config: { verifier: FIXTURE_CONFIG } as unknown as AntseedConfig }
}

const INPUT_OVERBILL = integrityFlag(INTEGRITY_CHECK.INPUT_OVERBILL)
const billingRows = (calls: readonly IntegrityAuditSubmission[]) => calls.map((call) => [call.epoch, call.serviceResults.map((row) => [row.agentId, row.verdict, row.faultFlags])])

test('one run goes to both contracts, each with its own verdicts, ledger and evidence file', async (t) => {
  const fixture = await billingRuns(t, [{ epoch: '7', overbills: true }])
  const mock = mockV2Suite({ epoch: 7n, billing: {} })
  const asked: number[] = []
  const target = { kind: 'local-test' as const, directory: join(fixture.evidenceDir, '..', 'published') }
  const { tally, billing, dropped } = await submitFixture(fixture, mock.suite, { runId: 'run-7', target, confirm: async (count) => { asked.push(count) } })
  assert.deepEqual(asked, [2], 'asked once for both')
  // Overbilling is no finding about the model: a SAME for KBF V2, and a FAULT naming its check for the billing audits.
  assert.deepEqual(mock.calls.map((call) => call.serviceResults.map((row) => [row.agentId, row.verdict, row.checks])), [[[1n, VERIFIER_VERDICT.SAME, 0]]])
  assert.deepEqual(billingRows(mock.billingCalls), [[7n, [[1n, INTEGRITY_VERDICT.FAULT, INPUT_OVERBILL]]]])
  assert.deepEqual([tally?.submitted, billing.map((sent) => sent.submitted), dropped], [1, [1], []])
  const ledgers = await Promise.all([KBF_AUDITS, INTEGRITY_AUDITS].map(async (contract) => (
    JSON.parse(await readFile(modelAuditLedgerPath(fixture.evidenceDir, 'run-7', 8453n, contract), 'utf8')) as ModelAuditLedgerV1
  )))
  assert.deepEqual(ledgers.map((ledger) => ledger.models['model-a']?.transactionHash), ['0x' + '11'.repeat(32), '0x' + '22'.repeat(32)])
  const paths = ledgers.map((ledger) => ledger.models['model-a']!.evidencePath)
  assert.notEqual(paths[0], paths[1])
  for (const path of paths) await access(path)

  // Both ledgers hold their audit and the chain both reports, so a second submit sends neither again.
  const own = { auditor: fixture.auditor.address, reporter: fixture.auditor.address, blockNumber: 15 }
  const base = { modelHash: modelHash('model-a'), auditor: fixture.auditor.address, epoch: 7n, evidenceUri: '', resultCount: 1, blockNumber: 15, logIndex: 2 }
  const again = mockV2Suite({
    epoch: 7n,
    serviceEvents: () => [kbfEvent(fixture.auditor.address, { transactionHash: '0x' + '11'.repeat(32) })],
    modelEvents: [{ ...base, evidenceHash: mock.calls[0]!.evidenceHash, transactionHash: '0x' + '11'.repeat(32) } as ModelAuditedEvent],
    billing: {
      serviceEvents: () => [billingEvent(own.auditor, { transactionHash: '0x' + '22'.repeat(32) })],
      modelEvents: [{ ...base, evidenceHash: mock.billingCalls[0]!.evidenceHash, transactionHash: '0x' + '22'.repeat(32) } as ModelAuditedEvent],
    },
  })
  const second = await submitFixture(fixture, again.suite, { runId: 'run-7', target })
  assert.deepEqual([again.calls, again.billingCalls], [[], []])
  assert.deepEqual(second.dropped.map((row) => [row.audit, row.code]), [['KBF V2', 'already-on-chain'], ['billing', 'already-on-chain']])
})

/** A billing FAULT report, by default on agent 1 of `model-a` for overbilled input. */
function billingEvent(auditor: string, overrides: Partial<ServiceIntegrityAuditedEvent> = {}): ServiceIntegrityAuditedEvent {
  return {
    agentId: 1n, serviceHash: serviceHash('model-a'), auditor, reporter: auditor, modelHash: modelHash('model-a'), verdict: INTEGRITY_VERDICT.FAULT,
    faultFlags: INPUT_OVERBILL, round: 0n, reports: 1, required: 2, blockNumber: 15, logIndex: 1, transactionHash: '0x' + 'a1'.repeat(32), ...overrides,
  }
}

test('a CLEAN whose audit could not judge what a live FAULT is about stays here, while KBF V2 goes out', async (t) => {
  // This Messages seller itemises no reasoning: its output is not judged, its input and cache reads are.
  const [fixture, freeCount] = await Promise.all([1, 0].map((tokenizerInputPrice) => billingRuns(t, [{ epoch: '7', inputClean: true, tokenizerInputPrice }])))
  const submitBeside = async (check: IntegrityCheckBit, validUntilEpoch: bigint, of = fixture!) => {
    const mock = mockV2Suite({ epoch: 7n, billing: { status: () => ({ verdict: INTEGRITY_VERDICT.FAULT, faultFlags: integrityFlag(check), epoch: 6n, validUntilEpoch }) } })
    const { dropped } = await submitFixture(of, mock.suite, { runId: 'run-7', target: { kind: 'local-test' as const, directory: join(of.evidenceDir, '..', `published-${check}-${validUntilEpoch}`) } })
    return [mock.calls.length, billingRows(mock.billingCalls), dropped.map((row) => row.code)]
  }
  const CLEAN = [[7n, [[1n, INTEGRITY_VERDICT.CLEAN, 0]]]]
  assert.deepEqual(await submitBeside(INTEGRITY_CHECK.OUTPUT_OVERBILL, 8n), [1, [], ['live-fault-unjudged']])
  assert.deepEqual((await submitBeside(INTEGRITY_CHECK.IMPOSSIBLE_CACHE, 8n))[1], CLEAN)
  assert.deepEqual((await submitBeside(INTEGRITY_CHECK.TOKENIZER, 8n))[1], CLEAN)
  assert.deepEqual(await submitBeside(INTEGRITY_CHECK.TOKENIZER, 8n, freeCount), [1, [], ['live-fault-unjudged']], 'the buyer paid nothing for the count that matched')
})

test('a first look raises no billing FAULT on replies the buyer paid nothing for, and does on the paid ones after a free allowance', async (t) => {
  const sent = async (run: { overbills?: boolean; freeReplies?: number | boolean; overheadAt?: number; cache?: 'blind'; overread?: number }) => {
    const fixture = await billingRuns(t, [{ epoch: '7', ...run }])
    const mock = mockV2Suite({ epoch: 7n, billing: {} })
    await submitFixture(fixture, mock.suite, { runId: 'run-7', target: { kind: 'local-test' as const, directory: join(fixture.evidenceDir, '..', 'published') } })
    return billingRows(mock.billingCalls)
  }
  const [free, freeCache, paid, paidCache, allowance, overread] = await Promise.all([
    sent({ overheadAt: 0 }), sent({ cache: 'blind', freeReplies: true }), sent({ overheadAt: 1 }), sent({ cache: 'blind' }), sent({ overbills: true, freeReplies: 10 }),
    sent({ overread: 1.5, freeReplies: 10 }),
  ])
  for (const rows of [free, freeCache]) assert.deepEqual(rows, [[7n, [[1n, INTEGRITY_VERDICT.UNDETERMINED, 0]]]])
  // More tokens reported as cached than were sent, on each paid reply too, which the input finding does not see.
  for (const rows of [paidCache, overread]) assert.deepEqual(rows, [[7n, [[1n, INTEGRITY_VERDICT.FAULT, integrityFlag(INTEGRITY_CHECK.IMPOSSIBLE_CACHE)]]]])
  assert.deepEqual(paid, [[7n, [[1n, INTEGRITY_VERDICT.FAULT, INPUT_OVERBILL]]]])
  assert.deepEqual(allowance, [[7n, [[1n, INTEGRITY_VERDICT.FAULT, INPUT_OVERBILL]]]], 'the first ten replies were free')
})

test('--run-id of the epoch before is an error, for the billing audits too', async (t) => {
  const fixture = await billingRuns(t, [{ epoch: '6' }, { epoch: '7' }])
  const mock = mockV2Suite({ epoch: 7n, billing: {} })
  await assert.rejects(submitFixture(fixture, mock.suite, { runId: 'run-6' }), /run run-6 belongs to epoch 6; the current on-chain epoch is 7/)
  assert.deepEqual([mock.calls, mock.billingCalls], [[], []])
  await submitFixture(fixture, mock.suite)
  assert.deepEqual([mock.calls.length, billingRows(mock.billingCalls).map(([epoch]) => epoch)], [1, [7n]], 'only this epoch\'s run is sent')
})

test('a missing integrity role or a failing billing read never stops KBF V2', async (t) => {
  const refused = await billingRuns(t, [{ epoch: '7' }])
  const noRole = mockV2Suite({ epoch: 7n, billing: { canAct: () => false } })
  const { value, lines } = await captured(() => submitFixture(refused, noRole.suite))
  assert.deepEqual([noRole.calls.length, noRole.billingCalls.length, value.tally?.submitted, value.billing], [1, 0, 1, []])
  assert.ok(lines.some((line) => /has no integrity role in epoch 7/.test(line)))
  assert.equal(await unsentEpochRuns(refused.evidenceDir, '7'), null, 'a role this auditor does not hold leaves nothing unsent')

  const broken = await billingRuns(t, [{ epoch: '7' }])
  const down = mockV2Suite({ epoch: 7n, billing: { serviceEvents: () => { throw new Error('rpc down') } } })
  const left = await submitFixture(broken, down.suite)
  assert.deepEqual([down.calls.length, left.tally?.submitted, left.billing.map((sent) => sent.failed)], [1, 1, [1]])
  assert.match((await unsentEpochRuns(broken.evidenceDir, '7'))!.outstanding!.items[0]!, /billing audits of epoch 7 could not be prepared \(rpc down\)/)
})

test('the health snapshot hears what either contract could not send', async (t) => {
  const submit = async (chain: Partial<Parameters<typeof mockV2Suite>[0]>) => {
    const fixture = await billingRuns(t, [{ epoch: '7' }])
    const report: SubmitReport = { errors: [] }
    const health = { report, readBalance: async () => 1n }
    await submitFixture(fixture, mockV2Suite({ epoch: 7n, billing: {}, ...chain }).suite, { health }).catch((error: Error) => report.errors.push({ stage: 'other', error }))
    return { report, errors: report.errors.map(({ stage, model }) => [stage, model]) }
  }
  const both = await submit({})
  assert.deepEqual([both.errors, both.report.sent, both.report.idle, both.report.unsubmittedModels], [[], true, false, []])
  const noGas = async () => { throw new Error('insufficient funds for gas') }
  for (const chain of [{ billing: { submit: noGas } }, { kbfSubmit: noGas }]) {
    const { report, errors } = await submit(chain)
    assert.deepEqual([errors, report.sent, report.idle, report.unsubmittedModels], [[['transaction', 'model-a']], true, false, ['model-a']])
  }
  // Not prepared: what that contract still takes, and any confirmation on it, is as last known.
  const billingDown = await submit({ billing: { serviceEvents: () => { throw new Error('rpc down') } } })
  assert.deepEqual([billingDown.errors, billingDown.report.sent, billingDown.report.unsubmittedModels, billingDown.report.confirmation], [[['other', undefined]], true, undefined, undefined])
  const kbfDown = await submit({ kbfReadFails: () => true })
  assert.deepEqual([kbfDown.errors, kbfDown.report.sent, kbfDown.report.unsubmittedModels, kbfDown.report.confirmation], [[['other', undefined]], true, undefined, undefined])
  const pending = await submit({ pendingNonce: 6 })
  assert.deepEqual([pending.errors, pending.report.pendingTxCount, pending.report.sent, pending.report.unsubmittedModels], [[], 1, undefined, ['model-a']])
})

test('the deadline in the health snapshot also counts a FAULT that waits for this auditor', async (t) => {
  const fixture = await waitingConfirmationFixture(t)
  const waiting = { modelHash: modelHash(WAITING_MODEL), transactionHash: FIRST_TX }
  const billing: MockBilling = {
    serviceEvents: () => [billingEvent(OTHER_AUDITOR, { ...waiting, agentId: 2n, serviceHash: serviceHash(WAITING_MODEL) })],
    modelEvents: [{ ...waiting, auditor: OTHER_AUDITOR, epoch: 7n, evidenceHash: '0x' + '00'.repeat(32), evidenceUri: 'ipfs://example', resultCount: 1, blockNumber: 15, logIndex: 2 } as ModelAuditedEvent],
  }
  const report: SubmitReport = { errors: [] }
  await submitFixture(fixture, mockV2Suite({ epoch: 7n, roster: [OTHER_AUDITOR, fixture.auditor.address], billing }).suite, { health: { report } })
  assert.equal(typeof report.confirmation?.endsAt, 'number')
})

test('KBF V2 audits that cannot be prepared never stop the billing audits, and the submit still fails', async (t) => {
  const fixture = await billingRuns(t, [{ epoch: '7' }])
  const down = mockV2Suite({ epoch: 7n, billing: {}, kbfReadFails: () => true })
  await assert.rejects(submitFixture(fixture, down.suite), /kbf rpc down/)
  assert.deepEqual([down.calls.length, down.billingCalls.length], [0, 1])
  assert.match((await unsentEpochRuns(fixture.evidenceDir, '7'))!.outstanding!.items[0]!, /KBF V2 audits of epoch 7 could not be prepared \(kbf rpc down\)/)

  const alone = await prepareFixtureRun(t, '7')
  await assert.rejects(submitFixture(alone, mockV2Suite({ epoch: 7n, kbfReadFails: () => true }).suite), /kbf rpc down/)
})

test('one contract\'s audits are prepared without reading the other one\'s reports, and a failure is thrown', async (t) => {
  const fixture = await billingRuns(t, [{ epoch: '7' }])
  const prepare = async (kind: 'kbf' | 'billing', chain: Partial<Parameters<typeof mockV2Suite>[0]>) => {
    const { suite } = mockV2Suite({ epoch: 7n, billing: {}, ...chain })
    return (await prepareV2Audits(kind, {
      config: fixture.config, suite, evidenceDir: fixture.evidenceDir, banksDir: fixture.banksDir, address: fixture.auditor.address,
      signer: fixture.auditor, testTiming: null, target: null, dryRun: false,
    }, await longEpoch(fixture.evidenceDir), new Set())).items.map(({ label }) => label)
  }
  const billingDown = { billing: { serviceEvents: () => { throw new Error('rpc down') } } }
  assert.deepEqual(await prepare('kbf', billingDown), ['KBF V2'])
  assert.deepEqual(await prepare('billing', { kbfReadFails: () => true }), ['billing'])
  await assert.rejects(prepare('billing', billingDown), /rpc down/)
  await assert.rejects(prepare('kbf', { kbfReadFails: () => true }), /kbf rpc down/)
})

test('an auditor with the integrity role alone sends its billing audits while the KBF V2 reports cannot be read', async (t) => {
  const fixture = await billingRuns(t, [{ epoch: '7' }])
  const mock = mockV2Suite({ epoch: 7n, canAct: false, billing: {}, kbfReadFails: () => true })
  const sent = await submitFixture(fixture, mock.suite)
  assert.deepEqual([mock.calls.length, mock.billingCalls.length, sent.billing.map((tally) => tally.submitted)], [0, 1, [1]])
  assert.equal(await unsentEpochRuns(fixture.evidenceDir, '7'), null)
})

test('billing audits the owner took out of the registry are not sent, and KBF V2 is', async (t) => {
  const fixture = await billingRuns(t, [{ epoch: '7' }])
  const detached = mockV2Suite({ epoch: 7n, billing: { attached: () => false } })
  const { lines } = await captured(() => submitFixture(fixture, detached.suite))
  assert.deepEqual([detached.calls.length, detached.billingCalls.length], [1, 0])
  assert.ok(lines.some((line) => /in no verification registry slot/.test(line)))
})

test('without a publication a billing FAULT is held and the model\'s SAME still goes out', async (t) => {
  const fixture = await billingRuns(t, [{ epoch: '7', overbills: true }])
  const mock = mockV2Suite({ epoch: 7n, billing: {} })
  const { tally, dropped } = await submitFixture(fixture, mock.suite)
  assert.deepEqual([tally?.submitted, mock.billingCalls], [1, []])
  assert.deepEqual(dropped.map((row) => [row.audit, row.code, row.held]), [['billing', 'unpublished-fault', true]])
  assert.match((await unsentEpochRuns(fixture.evidenceDir, '7'))!.outstanding!.items[0]!, /^billing: model-a 1: a billing FAULT requires IPFS publication/)
})

test('nothing goes out behind an unmined transaction, on either contract', async (t) => {
  const timeout = async () => { throw new ReceiptWaitTimeoutError(['0x' + 'aa'.repeat(32)], 60_000) }
  const behindKbf = await billingRuns(t, [{ epoch: '7' }])
  const kbf = mockV2Suite({ epoch: 7n, kbfSubmit: timeout, billing: {} })
  const first = await submitFixture(behindKbf, kbf.suite)
  assert.deepEqual([kbf.calls.length, kbf.billingCalls.length, first.tally?.notMined, first.billing.map((sent) => sent.deferred)], [1, 0, 1, [1]])
})

test('another auditor\'s reports count on their own contract and for their own epoch only', async (t) => {
  // An unreadable FAULT on the seller, about the epoch before: it holds nothing of this epoch.
  const transactionHash = '0x' + 'de'.repeat(32)
  const about = (epoch: bigint): MockBilling => ({
    serviceEvents: () => [billingEvent(OTHER_AUDITOR, { transactionHash })],
    modelEvents: [{
      modelHash: modelHash('model-a'), auditor: OTHER_AUDITOR, epoch, evidenceHash: '0x' + 'ee'.repeat(32), evidenceUri: 'ipfs://bafyunreadable',
      resultCount: 1, blockNumber: 15, logIndex: 2, transactionHash,
    } as ModelAuditedEvent],
  })
  const fixture = await billingRuns(t, [{ epoch: '7', overbills: true }])
  const target = { kind: 'local-test' as const, directory: join(fixture.evidenceDir, '..', 'published') }
  const submit = (billing: MockBilling) => submitFixture(fixture, mockV2Suite({ epoch: 7n, billing }).suite, { dryRun: true, target, ipfsGateway: 'http://127.0.0.1:1' })
  assert.deepEqual((await submit(about(6n))).dropped, [])
  // About this epoch it waits for its confirmer, which keeps back the billing FAULT alone.
  assert.deepEqual((await submit(about(7n))).dropped.map((row) => row.audit), ['billing'])
})

/**
 * A first auditor's billing FAULT for overbilled input, published and reported at 00:10. `submit` sends a second auditor's
 * run of `audits` to both contracts while the FAULT waits. With `outputObserved` output overbilling has no penalty, and
 * `overbilled` audits flag the input by the input overhead check and only the output by the billing check.
 */
async function waitingBillingFault(t: test.TestContext, options: { kbfToo?: boolean; outputObserved?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'antseed-submit-v2-billing-alternate-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const [seller, first, auditor] = Array.from({ length: 3 }, () => new Wallet(Wallet.createRandom().privateKey)) as [Wallet, Wallet, Wallet]
  const published = join(root, 'published')
  const target = { kind: 'local-test' as const, directory: published }
  const config = { verifier: FIXTURE_CONFIG } as unknown as AntseedConfig
  const base: FixtureAudit = { agentId: '2', seller, model: WAITING_MODEL, service: WAITING_MODEL, verdict: 'SAME', reference: referenceFixture(WAITING_MODEL, 20) }
  const overbilled = async (extra: Partial<FixtureAudit> = {}): Promise<FixtureAudit> => {
    const audit: FixtureAudit = { ...base, verdict: 'DIFF', questionsVerdict: 'SAME', ...extra }
    if (options.outputObserved) {
      return {
        ...audit,
        inputOverhead: await signedInputOverhead({ audit, auditor: extra.confirming ? auditor : first, overhead: 6_501 }),
        billing: await signedBilling({
          audit, behaviour: { protocols: ['openai-chat-completions'], cache: 'exact', inflateOutputTo: 30 },
          thinking: { suppression: { overrides: { reasoning_effort: 'none' } }, unsuppressed: false },
        }),
      }
    }
    return { ...audit, billing: await signedBilling({ audit, behaviour: { protocols: ['anthropic-messages'], cache: 'exact', inflateInput: 1_500, inflateFrom: 2 } }) }
  }
  const dirs = (name: string) => ({ evidenceDir: join(root, name, 'evidence'), banksDir: join(root, name, 'banks') })

  // The first auditor's FAULT, sent at 00:10.
  await writeSignedAuditRun({ ...dirs('first'), runId: 'first', epoch: '7', auditor: first, audits: [await overbilled(options.kbfToo ? { questionsVerdict: 'DIFF' } : {})] })
  const penalties = options.outputObserved ? { penalties: [1_000, 0, 5_000, 0, 5_000] } : {}
  const reported = mockV2Suite({ epoch: 7n, billing: penalties })
  await submitFixture({ ...dirs('first'), auditor: first, seller, config }, reported.suite, { target })
  const sent = reported.billingCalls[0]!
  const server = createServer(async (request, response) => {
    const body = await readFile(join(published, decodeURIComponent(request.url ?? '/'))).catch(() => null)
    response.writeHead(body ? 200 : 404).end(body ?? undefined)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => new Promise((done) => server.close(done)))
  const ipfsGateway = `http://127.0.0.1:${(server.address() as { port: number }).port}`

  // With `kbfToo` the same evidence made a DIFF of its questions, waiting on KBF V2.
  const kbfReport = options.kbfToo ? reported.calls[0]! : null
  const KBF_TX = '0x' + 'f2'.repeat(32)
  const chain = !kbfReport ? {} : {
    serviceEvents: () => [kbfEvent(first.address, {
      agentId: 2n, modelHash: modelHash(WAITING_MODEL), serviceHash: serviceHash(WAITING_MODEL), verdict: VERIFIER_VERDICT.DIFF, checks: 1, required: 2, transactionHash: KBF_TX,
    })],
    modelEvents: [{
      modelHash: modelHash(WAITING_MODEL), auditor: first.address, epoch: 7n, evidenceHash: kbfReport.evidenceHash, evidenceUri: kbfReport.evidenceUri, resultCount: 1,
      blockNumber: 15, logIndex: 2, transactionHash: KBF_TX,
    } as ModelAuditedEvent],
  }
  const submit = async (audits: FixtureAudit[], now = '02:00:00', run: {
    runId: string; completedAt: string; merged?: true
    /** The bits the waiting FAULT names, when not those its evidence was sent with; `sending` once the preparation is over. */
    names?: (sending: boolean) => number
  } = { runId: 'run-1', completedAt: '01:30:00' }) => {
    await writeSignedAuditRun({ ...dirs('second'), runId: run.runId, epoch: '7', auditor, completedAt: `2026-10-07T${run.completedAt}.000Z`, audits })
    let sending = false
    const mock = mockV2Suite({
      ...chain,
      onNonceRead: () => { sending = true },
      epoch: 7n, roster: [first.address, auditor.address], blockTime: (block) => atEpochTime(block === 15 ? '00:10:00' : now),
      billing: {
        ...penalties,
        serviceEvents: () => [billingEvent(first.address, {
          agentId: 2n, modelHash: modelHash(WAITING_MODEL), serviceHash: serviceHash(WAITING_MODEL), transactionHash: FIRST_TX,
          faultFlags: run.names?.(sending) ?? sent.serviceResults[0]!.faultFlags,
        })],
        modelEvents: [{
          modelHash: modelHash(WAITING_MODEL), auditor: first.address, epoch: 7n, evidenceHash: sent.evidenceHash, evidenceUri: sent.evidenceUri, resultCount: 1,
          blockNumber: 15, logIndex: 2, transactionHash: FIRST_TX,
        } as ModelAuditedEvent],
      },
    })
    const { dropped, billing } = await submitFixture({ ...dirs('second'), auditor, seller, config }, mock.suite, { ...(run.merged ? {} : { runId: run.runId }), target, ipfsGateway })
    return { mock, dropped, unsent: billing.flatMap((tally) => tally.unsent.map(({ detail }) => detail)) }
  }
  const confirming = { confirmsDiff: true as const, confirming: { checks: ['billing' as const], reportedAt: atEpochTime('00:10:00') } }
  return { base, overbilled, confirming, submit, first, firstFlags: sent.serviceResults[0]!.faultFlags, evidenceDir: dirs('second').evidenceDir }
}

test('a billing confirmation offered beside the seller\'s latest result answers the FAULT waiting on the billing audits', async (t) => {
  const { base, overbilled, confirming, submit, first, evidenceDir } = await waitingBillingFault(t)
  // The second auditor's latest audit is clean; its confirmation of the report is offered beside it.
  const clean: FixtureAudit = { ...base }
  clean.billing = await signedBilling({ audit: clean, behaviour: { protocols: ['anthropic-messages'], cache: 'exact' } })
  const { mock, dropped } = await submit([clean, await overbilled({ auditSalt: 'report', offeredAsAlternate: true, ...confirming })])
  assert.deepEqual(dropped, [])
  assert.deepEqual(billingRows(mock.billingCalls), [[7n, [[2n, INTEGRITY_VERDICT.FAULT, INPUT_OVERBILL]]]])
  // KBF V2 has no report waiting, so it gets the latest result.
  assert.deepEqual(mock.calls.map((call) => call.serviceResults.map((row) => [row.agentId, row.verdict])), [[[2n, VERIFIER_VERDICT.SAME]]])
  const ledger = JSON.parse(await readFile(modelAuditLedgerPath(evidenceDir, 'run-1', 8453n, INTEGRITY_AUDITS), 'utf8')) as ModelAuditLedgerV1
  const { results } = JSON.parse(await readFile(ledger.models[WAITING_MODEL]!.evidencePath, 'utf8')) as PreparedModelAudit['evidence']
  assert.deepEqual(results.map((row) => [row.agentId, row.confirmation?.auditor, row.confirmation?.sameCheck]), [['2', first.address, 'billing']])
})

test('a billing confirmation whose every reply was free never clears the input FAULT waiting', async (t) => {
  const { base, confirming, submit } = await waitingBillingFault(t)
  const auditor = new Wallet(Wallet.createRandom().privateKey)
  const confirmedBy = async (runId: string, behaviour: Partial<Parameters<typeof signedBilling>[0]['behaviour']>, inputPrice?: number) => {
    const audit: FixtureAudit = { ...base, ...confirming }
    audit.billing = await signedBilling({ audit, behaviour: { protocols: ['anthropic-messages'], cache: 'exact', ...behaviour } })
    assert.equal(audit.billing.outcome, 'clean')
    if (inputPrice !== undefined) {
      audit.inputOverhead = await signedInputOverhead({ audit, auditor, overhead: 0, inputPrice })
      assert.equal(audit.inputOverhead.outcome, 'clean')
    }
    const { mock, dropped } = await submit([audit], undefined, { runId, completedAt: '01:30:00' })
    return [billingRows(mock.billingCalls), dropped.filter((row) => row.audit === 'billing').map((row) => row.code)]
  }
  // It bills the same extra input, under this buyer's free allowance: clean, for there was nothing to overbill.
  const free = { inflateInput: 1_500, inflateFrom: 2, freeAllowance: true }
  assert.deepEqual(await confirmedBy('run-1', free), [[], ['repeated-test-open']])
  // Nor does an input overhead pass of a seller whose price was 0, with no allowance named.
  assert.deepEqual(await confirmedBy('run-1b', free, 0), [[], ['repeated-test-open']])
  assert.deepEqual(await confirmedBy('run-1c', free, 1), [[[7n, [[2n, INTEGRITY_VERDICT.CLEAN, 0]]]], []], 'a paid one does')
  assert.deepEqual(await confirmedBy('run-2', {}), [[[7n, [[2n, INTEGRITY_VERDICT.CLEAN, 0]]]], []], 'an honest one the buyer paid clears it')
})

test('a billing confirmation that raised another bit than the waiting FAULT never takes the place of a result that confirms it', async (t) => {
  const { base, overbilled, confirming, submit } = await waitingBillingFault(t)
  // The confirmation found impossible cache use, which is not what the FAULT names; the latest result found the input overbilled too.
  const otherBit: FixtureAudit = { ...base, verdict: 'DIFF', questionsVerdict: 'SAME', auditSalt: 'report', offeredAsAlternate: true, ...confirming }
  otherBit.billing = await signedBilling({ audit: otherBit, behaviour: { protocols: ['anthropic-messages'], cache: 'blind' } })
  const { mock, dropped } = await submit([await overbilled(), otherBit])
  assert.deepEqual(billingRows(mock.billingCalls), [[7n, [[2n, INTEGRITY_VERDICT.FAULT, INPUT_OVERBILL]]]])
  assert.deepEqual(dropped.filter((row) => row.audit === 'billing'), [])
})

test('a confirmation repeats the test that proved the bit waiting, also when the billing test flagged only an observed bit', async (t) => {
  const { overbilled, submit, firstFlags } = await waitingBillingFault(t, { outputObserved: true })
  assert.equal(firstFlags, INPUT_OVERBILL | integrityFlag(INTEGRITY_CHECK.OUTPUT_OVERBILL))
  // The first evidence has both tests flagged, but the FAULT waits for the input alone: `verifier run` asks for that test only.
  const confirming = { confirmsDiff: true as const, confirming: { checks: ['input-overhead' as const], reportedAt: atEpochTime('00:10:00') } }
  const { mock, dropped, unsent } = await submit([await overbilled(confirming)])
  assert.deepEqual([dropped.filter((row) => row.audit === 'billing'), unsent], [[], []])
  assert.deepEqual(billingRows(mock.billingCalls), [[7n, [[2n, INTEGRITY_VERDICT.FAULT, INPUT_OVERBILL]]]])
})

test('a billing FAULT that names a bit its evidence does not prove is not confirmed, read before the preparation or right before the send', async (t) => {
  const { overbilled, confirming, submit } = await waitingBillingFault(t)
  const unproven = INPUT_OVERBILL | integrityFlag(INTEGRITY_CHECK.IMPOSSIBLE_CACHE)
  const early = await submit([await overbilled(confirming)], undefined, { runId: 'run-1', completedAt: '01:30:00', names: () => unproven })
  assert.deepEqual([early.mock.billingCalls, early.dropped.filter((row) => row.audit === 'billing').map((row) => [row.code, row.held])], [[], [['confirmation-hold', true]]])
  assert.match(early.dropped.find((row) => row.audit === 'billing')!.reason, /does not support every check its report names/)
  // Proven when the submit prepares, then replaced on the chain: the last read before the send decides again.
  const late = await submit([await overbilled(confirming)], undefined, { runId: 'run-2', completedAt: '01:30:00', names: (sending) => (sending ? unproven : INPUT_OVERBILL) })
  assert.deepEqual([late.mock.billingCalls, late.dropped.filter((row) => row.audit === 'billing')], [[], []])
  assert.match(late.unsent.join('\n'), /does not support every check its report names/)
})

test('an offered result no billing test ran for never takes the place of the seller\'s latest billing result', async (t) => {
  const { base, overbilled, confirming, submit } = await waitingBillingFault(t)
  // The latest result is a first look that flags the same check; an older attempt at the report never reached the billing test.
  // That attempt is asked again and holds the model until the epoch is nearly over.
  const { mock, dropped } = await submit([
    await overbilled(),
    // Its questions say SAME, but a confirmation of a billing report is decided by the billing test alone.
    { ...base, verdict: 'UNDETERMINED', questionsVerdict: 'SAME', auditSalt: 'report', offeredAsAlternate: true, ...confirming },
  ], '23:50:00')
  assert.deepEqual(billingRows(mock.billingCalls), [[7n, [[2n, INTEGRITY_VERDICT.FAULT, INPUT_OVERBILL]]]])
  assert.deepEqual(dropped.filter((row) => row.audit === 'billing'), [])
})

for (const [name, decided, open, sent] of [
  ['the questions flag again and the billing test stays open', 'kbf', 'billing', { kbf: VERIFIER_VERDICT.DIFF, billing: INTEGRITY_VERDICT.UNDETERMINED }],
  ['the billing test flags again and the questions stay open', 'billing', 'kbf', { kbf: VERIFIER_VERDICT.UNDETERMINED, billing: INTEGRITY_VERDICT.FAULT }],
] as const) {
  test(`a confirmation for both contracts, ${name}: asked again with the decided part kept, held on both, and sent whole at its last attempt`, async (t) => {
    const { base, overbilled, submit, evidenceDir } = await waitingBillingFault(t, { kbfToo: true })
    const confirming = { confirmsDiff: true as const, confirming: { checks: ['kbf' as const, 'billing' as const], reportedAt: atEpochTime('00:10:00') } }
    const attempt = async (salt: string): Promise<FixtureAudit> => {
      if (decided === 'billing') return overbilled({ verdict: 'UNDETERMINED', questionsVerdict: 'UNDETERMINED', auditSalt: salt, ...confirming })
      const audit: FixtureAudit = { ...base, verdict: 'UNDETERMINED', questionsVerdict: 'DIFF', auditSalt: salt, ...confirming }
      return { ...audit, billing: await signedBilling({ audit, behaviour: { protocols: ['anthropic-messages'], cache: 'exact', unavailable: true } }) }
    }
    const rows = (mock: ReturnType<typeof mockV2Suite>) => ({
      kbf: mock.calls.flatMap((call) => call.serviceResults.map((row) => row.verdict)), billing: mock.billingCalls.flatMap((call) => call.serviceResults.map((row) => row.verdict)),
    })
    const held = await submit([await attempt('try-1')], '01:35:00', { runId: 'run-1', completedAt: '01:30:00', merged: true })
    assert.deepEqual(rows(held.mock), { kbf: [], billing: [] })
    const state = await loadEpochState(evidenceDir, '7')
    const [cell] = [...state.reportCells!.values()]
    assert.deepEqual([cell!.state, cell!.action, cell!.attempts, cell!.result!.outcomeReason?.code], ['undetermined', 'retry', 1, 'confirmation_undecided'])
    assert.match(cell!.result!.outcomeReason!.summary, new RegExp(open))
    // The retry resumes the attempt: the answered questions and the decided billing record are not asked again.
    const [retry] = [...(await loadEpochRetryCandidates(state, [WAITING_MODEL])).values()]
    assert.ok(retry && retry.exchanges.length > 0)
    assert.equal(retry.records?.billing !== undefined, decided === 'billing')
    // Too late in the epoch for another attempt: the decided part goes out alone, the open one is no answer yet.
    const late = await submit([], '23:50:00', { runId: 'run-1b', completedAt: '01:31:00', merged: true })
    assert.deepEqual(rows(late.mock), decided === 'kbf' ? { kbf: [sent.kbf], billing: [] } : { kbf: [], billing: [sent.billing] })
    const { mock } = await submit([await attempt('try-2')], '02:05:00', { runId: 'run-2', completedAt: '02:00:00', merged: true })
    assert.deepEqual(rows(mock), { kbf: [sent.kbf], billing: [sent.billing] })
  })
}

for (const [name, failure, sent] of [
  ['the seller did not answer the billing test', { unavailable: true }, [INTEGRITY_VERDICT.UNDETERMINED]],
  // This auditor's own failure says nothing about the seller, also when another billing test passed.
  ['this auditor had no reference for the billing test', { referenceFails: true }, []],
] as const) test(`a confirmation for both contracts whose questions an extra set decided is final when ${name}: no second audit, and its DIFF is sent`, async (t) => {
  const { base, submit, evidenceDir } = await waitingBillingFault(t, { kbfToo: true })
  const audit: FixtureAudit = {
    ...base, verdict: 'DIFF', tokenizerMatch: true, closeCall: { rule: 'kbf-extension-v2', firstWrong: 7, extensionWrong: 4 },
    confirmsDiff: true, confirming: { checks: ['kbf', 'billing'], reportedAt: atEpochTime('00:10:00') },
  }
  audit.billing = await signedBilling({
    audit, behaviour: { protocols: ['anthropic-messages'], cache: 'exact', unavailable: 'unavailable' in failure }, referenceFails: 'referenceFails' in failure,
  })
  const { mock } = await submit([audit], '01:35:00', { runId: 'run-1', completedAt: '01:30:00', merged: true })
  const state = await loadEpochState(evidenceDir, '7')
  const [cell] = [...state.reportCells!.values()]
  assert.deepEqual([cell!.state, cell!.action, cell!.attempts, cell!.result!.extension?.pooled.verdict, cell!.result!.outcomeReason?.code], ['undetermined', 'done', 1, 'DIFF', 'confirmation_undecided'])
  assert.deepEqual([...(await loadEpochCarriedTests(state, [WAITING_MODEL])).values()], [])
  // Sent on the first attempt: nothing holds the model for another one.
  assert.deepEqual(mock.calls.flatMap((call) => call.serviceResults.map((row) => row.verdict)), [VERIFIER_VERDICT.DIFF])
  assert.deepEqual(mock.billingCalls.flatMap((call) => call.serviceResults.map((row) => row.verdict)), sent)
})

test('a confirmation for both contracts whose questions the auditor itself could not ask still sends its billing part', async (t) => {
  const { overbilled, submit, evidenceDir } = await waitingBillingFault(t, { kbfToo: true })
  const confirming = { confirmsDiff: true as const, confirming: { checks: ['kbf' as const, 'billing' as const], reportedAt: atEpochTime('00:10:00') } }
  await submit([await overbilled({ verdict: 'UNDETERMINED', questionsVerdict: 'UNDETERMINED', ...confirming })], '01:35:00', { runId: 'run-1', completedAt: '01:30:00', merged: true })
  // The buyer's own refusal is what kept the questions from an answer: that attempt counts on the auditor's side.
  const { summaryPath } = (await loadEpochState(evidenceDir, '7')).manifests[0]!.models[0]!
  const summary = JSON.parse(await readFile(summaryPath, 'utf8')) as { results: Array<Record<string, unknown>> }
  const cause = { version: 1, code: 'policy_rejected', summary: 'the buyer refused the request', retryable: true, source: 'buyer', affectedBatchCount: 1, totalBatchCount: 1, nextAction: 'retry later' }
  Object.assign(summary.results[0]!, { undecidedCause: cause, questionsOutcomeReason: cause })
  await writeFile(summaryPath, JSON.stringify(summary))
  const [cell] = [...(await loadEpochState(evidenceDir, '7')).reportCells!.values()]
  assert.deepEqual([cell!.blame, cell!.attempts], ['auditor', 0])
  const { mock } = await submit([], '23:50:00', { runId: 'run-2', completedAt: '01:46:00', merged: true })
  assert.deepEqual([mock.calls, mock.billingCalls.flatMap((call) => call.serviceResults.map((row) => row.verdict))], [[], [INTEGRITY_VERDICT.FAULT]])
})

test('a dry run counts a row as sent when either contract takes it', () => {
  const row = (agentId: string, decision: PreparedRowDecisionV1['decision'], reasonCode: string | null = null): PreparedRowDecisionV1 => ({
    model: 'model-a', peerId: '', agentId, service: 'model-a', serviceHash: serviceHash('model-a'), auditId: agentId, reportKey: null, evidenceHash: null,
    verdict: 'SAME', decision, reasonCode,
  })
  const of = (...decisions: PreparedRowDecisionV1[]) => ({ decisions, alreadyOnChain: [] })
  const merged = mergeDecisions([
    of(row('1', 'already-on-chain', 'already-on-chain'), row('2', 'already-on-chain', 'already-on-chain'), row('3', 'excluded', 'self-audit')),
    of(row('1', 'send'), row('2', 'excluded', 'no-billing-test'), row('3', 'held', 'confirmation-hold')),
  ])
  assert.deepEqual(merged.decisions.map((entry) => [entry.agentId, entry.decision, entry.reasonCode]), [
    ['1', 'send', null], ['2', 'already-on-chain', 'already-on-chain'], ['3', 'held', 'confirmation-hold'],
  ])
  assert.deepEqual(merged.alreadyOnChain, [{ model: 'model-a', count: 1 }])
})

test('live submit fails loudly without ROLE_KBF and never marks runs covered; dry-run still previews no-role', async (t) => {
  const fixture = await prepareFixtureRun(t, '7')
  const noRole = mockV2Suite({ epoch: 7n, canAct: false })
  await assert.rejects(submitFixture(fixture, noRole.suite), /does not hold the KBF auditor role in epoch 7/)
  assert.deepEqual(noRole.calls, [])
  // Run must remain uncovered so it is not silently lost if the role is granted or restored later.
  const unsent = await unsentEpochRuns(fixture.evidenceDir, '7')
  assert.deepEqual(unsent?.runIds, ['run-1'])

  // Dry run still succeeds and marks rows with reasonCode `no-role`.
  await submitFixture(fixture, noRole.suite, { dryRun: true })
  const prepared = JSON.parse(await readFile(dryRunPreparedPath(fixture.evidenceDir, '7'), 'utf8')) as { state: string; rows: PreparedRowDecisionV1[] }
  assert.equal(prepared.state, 'complete')
  assert.deepEqual(prepared.rows.map((row) => [row.decision, row.reasonCode]), [['excluded', 'no-role']])
})

test('a late-mined tx whose rows are now already-on-chain still reconciles its failed ledger entry without resending', async (t) => {
  const fixture = await prepareFixtureRun(t, '7')
  const ledgerPath = modelAuditLedgerPath(fixture.evidenceDir, 'run-1', 8453n, '0x' + '0a'.repeat(20))
  const lateTxHash = '0x' + 'de'.repeat(32)

  // First submit times out waiting for the receipt, leaving a failed entry in the ledger.
  const first = mockV2Suite({
    epoch: 7n,
    kbfSubmit: async () => { throw new ReceiptWaitTimeoutError([lateTxHash], 30_000) },
  })
  const failedRun = await submitFixture(fixture, first.suite, { runId: 'run-1' })
  assert.equal(failedRun.tally?.failed, 1)
  const failedLedger = JSON.parse(await readFile(ledgerPath, 'utf8')) as ModelAuditLedgerV1
  const entry = failedLedger.models['model-a']!
  assert.equal(entry.status, 'failed')

  // Later the timed-out tx mines: on retry, prepareKbfV2 sees the row already on-chain (`items` is empty),
  // yet submitV2 still reconciles the failed ledger entry against the mined ModelAudited event.
  const retry = mockV2Suite({
    epoch: 7n,
    modelEvents: [{
      epoch: 7n,
      modelHash: entry.modelHash,
      auditor: fixture.auditor.address,
      evidenceHash: entry.evidenceHash,
      evidenceUri: '',
      resultCount: 1,
      blockNumber: 42,
      transactionHash: lateTxHash,
      logIndex: 0,
    }],
  })
  ;(retry.suite.kbf as unknown as { reportOf: () => Promise<number> }).reportOf = async () => VERIFIER_VERDICT.SAME
  const recovered = await submitFixture(fixture, retry.suite, { runId: 'run-1' })
  assert.equal(retry.calls.length, 0, 'no duplicate transaction is broadcast')
  assert.equal(recovered.tally?.recovered, 1)
  assert.equal(recovered.tally?.failed, 0)
  const repaired = JSON.parse(await readFile(ledgerPath, 'utf8')) as ModelAuditLedgerV1
  assert.equal(repaired.models['model-a']?.status, 'submitted')
  assert.equal(repaired.models['model-a']?.transactionHash, lateTxHash)
  assert.equal(repaired.models['model-a']?.blockNumber, 42)
  assert.equal(repaired.models['model-a']?.error, null)
})

test('a submit tells the health snapshot what it sent, what is left and why', async (t) => {
  const fixture = await prepareFixtureRun(t, '7')
  const submit = async (suite: VerificationV2Suite, overrides: Partial<SubmitV2Input> = {}) => {
    const report: SubmitReport = { errors: [] }
    await submitFixture(fixture, suite, { health: { report }, ...overrides })
    assert.equal(report.epoch?.epoch, '7')
    assert.ok(report.runsReadAt)
    return report
  }
  const pending = await submit(mockV2Suite({ epoch: 7n, pendingNonce: 6, latestNonce: 5 }).suite)
  assert.deepEqual([pending.pendingTxCount, pending.errors, pending.idle, pending.unsubmittedModels], [1, [], undefined, ['model-a']])
  const unread = await submit(mockV2Suite({ epoch: 7n, nonceError: new Error('rpc down') }).suite)
  assert.deepEqual([unread.errors.map(({ error }) => isRpcError(error)), unread.idle], [[true], undefined])
  const refused = await submit(mockV2Suite({ epoch: 7n, kbfSubmit: async () => { throw new Error('insufficient funds for gas') } }).suite)
  assert.deepEqual([refused.errors.map(({ stage, model }) => [stage, model]), refused.sent, refused.unsubmittedModels], [[['transaction', 'model-a']], false, ['model-a']])

  const held = await submit(mockV2Suite({ epoch: 7n }).suite, { channel: channelWith(true, ['model-a']) })
  assert.deepEqual([held.idle, held.epochOnChain, held.unsubmittedModels], [true, false, ['model-a']], 'shared with the other auditors is not submitted')
  const { suite, calls } = mockV2Suite({ epoch: 7n })
  const sent = await submit(suite)
  assert.deepEqual([calls.length, sent.sent, sent.idle, sent.errors, sent.unsubmittedModels], [1, true, false, [], []])
  assert.equal(sent.confirmation?.endsAt, null)

  const own = kbfEvent(fixture.auditor.address, { transactionHash: '0x' + '11'.repeat(32) })
  const again = await submit(mockV2Suite({ epoch: 7n, serviceEvents: () => [own] }).suite)
  assert.deepEqual([again.idle, again.epochOnChain, again.unsubmittedModels], [true, true, []])

  const over = await submit(mockV2Suite({ epoch: 7n, epochNow: (() => { let reads = 0; return () => (reads++ === 0 ? 7n : 8n) })(), canAct: true }).suite)
  assert.deepEqual([over.errors.map(({ stage, model }) => [stage, model]), over.idle], [[['other', 'model-a']], undefined])
})

test('an exchange tells the health snapshot which models wait and at which stage it failed', async (t) => {
  const fixture = await prepareFixtureRun(t, '7', { models: ['model-a', 'model-b'], verdicts: { 'model-a': 'DIFF' } })
  const { suite } = mockV2Suite({ epoch: 7n })
  Object.assign(suite.kbf, { signingDomain: async () => ({ name: 'AntseedVerification', version: '1', chainId: 8453n, verifyingContract: suite.addresses.kbfAuditsV2 }) })
  const { window } = await longEpoch(fixture.evidenceDir)
  Object.assign(suite.registry, { epochStartTime: async (epoch: bigint) => BigInt(epoch === 7n ? window.startedAt : window.endsAt) })
  const hold = async (target: ExchangeContext['target'], working: string[] = []) => {
    const view = channelWith(true)
    const report: SubmitReport = { errors: [], exchange: { workingModels: new Set() } }
    const unsubmitted: string[][] = []
    const { own } = view
    await kbfExchange.hold({
      config: fixture.config, suite, signer: fixture.auditor, auditor: fixture.auditor.address, window, now: async () => window.startedAt + 7_200,
      dataDir: join(fixture.evidenceDir, '..'), evidenceDir: fixture.evidenceDir, banksDir: fixture.banksDir, target, testTiming: null,
      health: { report }, own, ownDirectory: join(fixture.evidenceDir, '..', 'own'), save: async () => {}, view: async () => view, share: async () => {},
      unshared: [], billingWithDiff: [], unsubmitted, workingModels: async () => new Set(working),
    }).catch((error: unknown) => report.errors.push(...stageErrorsOf(error)))
    return { report, unsubmitted, held: own.audits.map(({ model }) => model) }
  }
  const failed = await hold({ kind: 'local-test', directory: join(fixture.evidenceDir, 'runs', 'run-1.json') })
  assert.deepEqual([failed.held, failed.report.errors.map(({ stage, model }) => [stage, model])], [[], [['publish', 'model-a']]])
  assert.deepEqual(failed.unsubmitted.map((models) => [...models].sort()), [['model-a', 'model-b']])
  const working = await hold(null, ['model-b'])
  assert.deepEqual([working.unsubmitted, [...working.report.exchange!.workingModels]], [[['model-a']], ['model-b']])
  const shared = await hold({ kind: 'local-test', directory: join(fixture.evidenceDir, '..', 'published') })
  assert.deepEqual([shared.held, shared.report.errors, shared.unsubmitted, shared.report.epoch?.epoch], [['model-a'], [], [['model-b']], '7'])
  assert.equal(shared.report.confirmation?.endsAt, null)
})
