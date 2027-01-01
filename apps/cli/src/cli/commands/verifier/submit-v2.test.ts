import assert from 'node:assert/strict'
import { access, copyFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { Wallet, getAddress } from 'ethers'
import {
  ReceiptWaitTimeoutError, VERIFIER_VERDICT, modelHash, serviceHash,
  type KbfV2ServiceStatus, type ModelAuditSubmission, type ModelAuditedEvent, type ServiceAuditedEvent, type VerificationV2Suite,
} from '@antseed/node/payments'
import { writeVerifierRunManifest, type VerifierRunManifestV1 } from '../../../verifier/audit-artifacts.js'
import { FIXTURE_CONFIG, freshReferenceFixture, peerIdOf, referenceFixture, writeSignedAuditRun, type FixtureAudit } from '../../../verifier/model-audit-fixtures.test-support.js'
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
import { isRpcError, type SubmitReport } from '../../../verifier/health.js'
import { stageErrorsOf, type ExchangeContext } from './exchange-context.js'
import { kbfExchange } from './exchange-kbf.js'
import { decisionsAfterGuards, heldModels, submitV2, v2SubmissionSource, withLedgerKey, type SubmitV2Input } from './submit-v2.js'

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

function mockV2Suite(input: {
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
  const sellerOwner = getAddress('0x' + '9'.repeat(40))
  const suite = {
    addresses: { kbfAuditsV2: getAddress('0x' + '0a'.repeat(20)) },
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
      canActAt: async () => input.canAct ?? true,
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
      queryServiceAudits: async () => input.serviceEvents?.() ?? [],
      queryModelAudits: async () => input.modelEvents ?? [],
      simulateSubmit: async () => {},
      errorName: () => null,
      submitModelAudits: async (_signer: unknown, audits: readonly ModelAuditSubmission[]) => {
        calls.push(...audits)
        return input.kbfSubmit ? input.kbfSubmit() : { hash: '0x' + '11'.repeat(32), blockNumber: 20, logs: [] }
      },
    },
  } as unknown as VerificationV2Suite
  return { suite, calls }
}

/** One run of `epoch` that audited `models`, each on one seller whose questions gave `verdict` (`verdicts` for one model). */
async function prepareFixtureRun(t: test.TestContext, epoch: string, options: { runId?: string; verdict?: 'SAME' | 'DIFF'; verdicts?: Record<string, 'SAME' | 'DIFF'>; models?: string[] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'antseed-submit-v2-exec-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const evidenceDir = join(root, 'evidence')
  const banksDir = join(root, 'banks')
  const auditor = new Wallet(Wallet.createRandom().privateKey)
  const seller = new Wallet(Wallet.createRandom().privateKey)
  await writeSignedAuditRun({
    evidenceDir, banksDir, runId: options.runId ?? 'run-1', epoch, auditor,
    audits: (options.models ?? ['model-a']).map((model): FixtureAudit => ({
      agentId: '1', seller, model, service: model, verdict: options.verdicts?.[model] ?? options.verdict ?? 'SAME', reference: referenceFixture(model, 20),
    })),
  })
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
  const expected = ['model-a: 1 result(s), 1 SAME: 1=1/0', 'model-b: 1 result(s), 1 DIFF: 1=2/1']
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
  usable, progress: new Map(), workedOn: new Set(), announcedTurns: [],
  reports: { now: 0, audits: [], answers: [], turns: [], sharedAt: sharedAt === null ? {} : Object.fromEntries(heldModels.map((model) => [model, sharedAt])), lastPostAt: new Map() },
  own: {
    version: 1, auditor: OTHER_AUDITOR, epoch: 7, startedAt: 0, confirming: [], answers: [], unfetched: {},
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
    const { own } = view
    await kbfExchange.hold({
      config: fixture.config, suite, signer: fixture.auditor, auditor: fixture.auditor.address, window, now: async () => window.startedAt + 7_200,
      dataDir: join(fixture.evidenceDir, '..'), evidenceDir: fixture.evidenceDir, banksDir: fixture.banksDir, target, testTiming: null,
      health: { report }, own, ownDirectory: join(fixture.evidenceDir, '..', 'own'), save: async () => {}, view: async () => view, share: async () => {},
      unshared: [], workingModels: async () => new Set(working),
    }).catch((error: unknown) => report.errors.push(...stageErrorsOf(error)))
    return { report, held: own.audits.map(({ model }) => model) }
  }
  const failed = await hold({ kind: 'local-test', directory: join(fixture.evidenceDir, 'runs', 'run-1.json') })
  assert.deepEqual([failed.held, failed.report.errors.map(({ stage, model }) => [stage, model])], [[], [['publish', 'model-a']]])
  assert.deepEqual([...failed.report.unsubmittedModels!].sort(), ['model-a', 'model-b'])
  const working = await hold(null, ['model-b'])
  assert.deepEqual([working.report.unsubmittedModels, [...working.report.exchange!.workingModels]], [['model-a'], ['model-b']])
  const shared = await hold({ kind: 'local-test', directory: join(fixture.evidenceDir, '..', 'published') })
  assert.deepEqual([shared.held, shared.report.errors, shared.report.unsubmittedModels, shared.report.epoch?.epoch], [['model-a'], [], ['model-b'], '7'])
  assert.equal(shared.report.confirmation?.endsAt, null)
})
