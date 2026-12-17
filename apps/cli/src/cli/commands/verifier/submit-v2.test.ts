import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Wallet, getAddress } from 'ethers'
import {
  BILLING_CHECK, BILLING_VERDICT, KBF_V2_VERDICT, ReceiptWaitTimeoutError, billingFlag, getServiceMetadataId, modelHash, serviceHash,
  type BillingCheckConfig, type KbfV2ServiceAuditedEvent, type KbfV2ServiceStatus, type ServiceBillingAuditedEvent, type V2ModelAuditedEvent, type VerificationV2Suite,
} from '@antseed/node/payments'
import { writeVerifierRunManifest, type VerifierRunManifestV1 } from '../../../verifier/audit-artifacts.js'
import { FIXTURE_CONFIG, peerIdOf, referenceFixture, signedBilling, writeSignedAuditRun, type FixtureAudit } from '../../../verifier/model-audit-fixtures.test-support.js'
import type { AntseedConfig } from '../../../config/types.js'
import { auditedModels } from '../../../verifier/audited-models.js'
import { closeFinishedAuditWindows, openAuditWindow } from '../../../verifier/audit-window.js'
import { loadEpochState } from '../../../verifier/epoch-plan.js'
import { epochOverviewPath } from '../../../verifier/epoch-overview.js'
import { dryRunPreparedPath, recordSubmitOutcome, unsentEpochRuns } from '../../../verifier/epoch-submission-record.js'
import { capturedOffersPath } from '../../../verifier/methods/excessive-price/excessive-price.js'
import { settledVolumeCachePath } from '../../../verifier/methods/excessive-price/judge-epoch.js'
import { signedOfferFixture } from '../../../verifier/methods/excessive-price/signed-offer.test-support.js'
import { readModelAuditEvidence, type ModelAuditLedgerV1, type PreparedRowDecisionV1 } from '../../../verifier/model-audit.js'
import { requireCryptoConfig } from '../../payment-utils.js'
import { decisionsAfterGuards, submitV2, v2SubmissionSources, type SubmitV2Input } from './submit-v2.js'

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

const DEFAULT_CHECKS: BillingCheckConfig[] = [
  { enabled: true, penaltyBps: 1_000 },
  { enabled: true, penaltyBps: 5_000 },
  { enabled: true, penaltyBps: 5_000 },
  { enabled: true, penaltyBps: 0 },
  { enabled: true, penaltyBps: 5_000 },
  { enabled: true, penaltyBps: 5_000 },
]

function mockV2Suite(input: {
  epoch: bigint
  pendingNonce?: number
  latestNonce?: number
  nonceError?: Error
  kbfSubmit?: () => Promise<{ hash: string; blockNumber: number; logs: [] }>
  billingSubmit?: () => Promise<{ hash: string; blockNumber: number; logs: [] }>
  previousWindowOpen?: boolean
  /** The chain moving on while a submit runs; default the epoch it started in. */
  epochNow?: () => bigint
  windowOpen?: (epoch: bigint) => boolean
  onNonceRead?: () => void
  billingServiceEvents?: ServiceBillingAuditedEvent[]
  billingModelEvents?: V2ModelAuditedEvent[]
  sellerOwner?: string
  roster?: string[]
  /** Read on every call, so a test can change the chain between the preparation and a send. */
  kbfServiceEvents?: () => KbfV2ServiceAuditedEvent[]
  kbfModelEvents?: V2ModelAuditedEvent[]
  kbfStatus?: () => Partial<KbfV2ServiceStatus>
  kbfRound?: () => bigint
}) {
  const kbfCalls: unknown[] = []
  const billingCalls: unknown[] = []
  const billingModelQueries: Array<{ modelHash?: string; auditor?: string; epoch?: bigint }> = []
  const sellerOwner = input.sellerOwner ?? getAddress('0x' + '9'.repeat(40))
  const suite = {
    addresses: {
      kbfAuditsV2: getAddress('0x' + '0a'.repeat(20)),
      billingAudits: getAddress('0x' + '0b'.repeat(20)),
    },
    provider: {
      getNetwork: async () => ({ chainId: 8453n }),
      getBlock: async () => ({ timestamp: Math.floor(Date.parse('2026-10-07T02:00:00.000Z') / 1_000) }),
      getTransactionCount: async (_addr: string, tag: string) => {
        if (input.nonceError) throw input.nonceError
        input.onNonceRead?.()
        return tag === 'pending' ? (input.pendingNonce ?? 5) : (input.latestNonce ?? 5)
      },
    },
    assertWiring: async () => {},
    agentOwner: async () => sellerOwner,
    agentOwners: async (ids: readonly bigint[]) => ids.map(() => sellerOwner),
    registry: {
      currentEpoch: async () => input.epochNow?.() ?? input.epoch,
      epochStartTime: async (e: bigint) => BigInt(Math.floor(Date.parse('2026-10-07T00:00:00.000Z') / 1_000)) + (e - input.epoch) * 86_400n,
      isAuditWindowOpen: async (e: bigint) => input.windowOpen?.(e) ?? (e === input.epoch || (input.previousWindowOpen === true && e === input.epoch - 1n)),
    },
    boundaries: {
      firstBlockAtOrAfter: async () => 10n,
    },
    auditorRegistry: {
      canActAt: async () => true,
      payoutOfAt: async (addr: string) => addr,
      rosterAt: async () => input.roster ?? [],
    },
    kbf: {
      deploymentBlock: 1,
      enabledChecks: async () => 0b11,
      reportRound: async () => input.kbfRound?.() ?? 0n,
      requiredReports: async () => 2,
      serviceStatus: async () => ({
        modelHash: '0x' + '00'.repeat(32), verdict: KBF_V2_VERDICT.NONE, epoch: 0n, validUntilEpoch: 0n, updatedAt: 0n, diffChecks: 0, ...input.kbfStatus?.(),
      }),
      reportKey: async () => '0x' + '00'.repeat(32),
      reportOf: async () => KBF_V2_VERDICT.NONE,
      reportChecksOf: async () => 0,
      queryServiceAudits: async () => input.kbfServiceEvents?.() ?? [],
      queryModelAudits: async () => input.kbfModelEvents ?? [],
      simulateSubmit: async () => {},
      errorName: () => null,
      submitModelAudit: async (_signer: unknown, payload: unknown) => {
        kbfCalls.push(payload)
        return input.kbfSubmit ? input.kbfSubmit() : { hash: '0x' + '11'.repeat(32), blockNumber: 20, logs: [] }
      },
    },
    billing: {
      deploymentBlock: 1,
      observeChecks: async () => billingFlag(BILLING_CHECK.CLAIM_OVERCHARGE),
      checkConfigs: async () => DEFAULT_CHECKS,
      liveBillingVerdict: async () => BILLING_VERDICT.NONE,
      reportRoundAt: async () => 0n,
      requiredFaultReports: async () => 2,
      serviceStatus: async () => ({
        modelHash: '0x' + '00'.repeat(32), verdict: BILLING_VERDICT.NONE, penaltyBps: 0, faultFlags: 0, observedFlags: 0, epoch: 0n, validUntilEpoch: 0n, updatedAt: 0n,
      }),
      reportKey: async () => '0x' + '00'.repeat(32),
      reportOf: async () => ({ verdict: BILLING_VERDICT.NONE, faultFlags: 0 }),
      queryServiceBillingAudits: async () => input.billingServiceEvents ?? [],
      queryBillingModelAudits: async (filter: { modelHash?: string; auditor?: string; epoch?: bigint } = {}) => {
        billingModelQueries.push(filter)
        const all = input.billingModelEvents ?? []
        return filter.epoch !== undefined ? all.filter((e) => e.epoch === filter.epoch) : all
      },
      simulateSubmit: async () => {},
      errorName: () => null,
      submitBillingAudit: async (_signer: unknown, payload: unknown) => {
        billingCalls.push(payload)
        return input.billingSubmit ? input.billingSubmit() : { hash: '0x' + '22'.repeat(32), blockNumber: 21, logs: [] }
      },
    },
  } as unknown as VerificationV2Suite
  return { suite, kbfCalls, billingCalls, billingModelQueries }
}

async function prepareFixtureRun(t: test.TestContext, epoch: string, options: { runId?: string; tokenizerMismatch?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'antseed-submit-v2-exec-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const evidenceDir = join(root, 'evidence')
  const banksDir = join(root, 'banks')
  const auditor = new Wallet(Wallet.createRandom().privateKey)
  const seller = new Wallet(Wallet.createRandom().privateKey)
  const audit: FixtureAudit = {
    agentId: '1', seller, model: 'model-a', service: 'model-a',
    verdict: options.tokenizerMismatch ? 'DIFF' : 'SAME',
    ...(options.tokenizerMismatch ? { tokenizerMismatch: true } : {}),
    reference: referenceFixture('model-a', 20),
  }
  const billing = options.tokenizerMismatch
    ? undefined
    : await signedBilling({ audit, behaviour: { protocols: ['openai-chat-completions'], cache: 'exact' } })
  await writeSignedAuditRun({
    evidenceDir, banksDir, runId: options.runId ?? 'run-1', epoch, auditor,
    audits: [{ ...audit, ...(billing ? { billing } : {}) }],
  })
  const config = { verifier: FIXTURE_CONFIG } as unknown as AntseedConfig
  return { evidenceDir, banksDir, auditor, seller, config }
}

test('submit --run-id on V2 reads that run alone, never the other runs of the epoch or the last one', async (t) => {
  const evidenceDir = await mkdtemp(join(tmpdir(), 'antseed-submit-v2-'))
  t.after(() => rm(evidenceDir, { recursive: true, force: true }))
  for (const entry of [
    manifest('run-a', '7'), manifest('run-bb', '7'), manifest('run-ccc', '6'), manifest('run-old', '3'),
    manifest('run-live', '7', { state: 'running' }), manifest('run-day', '7', { epochSource: 'utc-day' }),
  ]) await writeVerifierRunManifest(evidenceDir, entry)
  const sources = (runId: string | undefined, previousWindowOpen: boolean) => v2SubmissionSources({
    evidenceDir, epoch: 7n, previousWindowOpen, testTiming: null, ...(runId ? { runId } : {}),
  })

  // Without --run-id the current epoch's completed runs merge, and the last epoch's while its billing window is open.
  const all = await sources(undefined, true)
  // The last epoch's go first: their window is the one about to close.
  assert.deepEqual(all.map((source) => [source.epoch, source.kbf]), [[6n, false], [7n, true]])
  assert.ok(all[1]!.runIds.includes('run-a') && all[1]!.runIds.includes('run-bb'))

  // With --run-id, that run only: KBF and billing for a current run, billing only for the last epoch's in its window.
  const one = await sources('run-a', true)
  assert.equal(one.length, 1)
  assert.deepEqual([one[0]!.epoch, one[0]!.kbf, one[0]!.runIds, one[0]!.manifest.runId], [7n, true, ['run-a'], 'run-a'])
  const previous = await sources('run-ccc', true)
  assert.deepEqual(previous.map((source) => [source.epoch, source.kbf, source.runIds]), [[6n, false, ['run-ccc']]])

  // A run that is missing, of another epoch, of the last epoch once its window closed, unfinished or off the on-chain
  // clock is an error: nothing else is picked instead.
  await assert.rejects(sources('run-missing', true), /verifier run manifest not found/)
  await assert.rejects(sources('run-old', true), /run run-old belongs to epoch 3; the current on-chain epoch is 7/)
  await assert.rejects(sources('run-ccc', false), /run run-ccc belongs to epoch 6/)
  await assert.rejects(sources('run-live', true), /has not completed yet/)
  await assert.rejects(sources('run-day', true), /utc-day epoch fallback/)
})

test('a run that waited less than the rules is refused off a local fork, also once the config no longer says so', async (t) => {
  const evidenceDir = await mkdtemp(join(tmpdir(), 'antseed-submit-v2-timing-'))
  t.after(() => rm(evidenceDir, { recursive: true, force: true }))
  await writeVerifierRunManifest(evidenceDir, manifest('run-fast', '7', { testTiming: { sellerRetrySpacingSeconds: 1 } }))
  const { suite, kbfCalls, billingCalls } = mockV2Suite({ epoch: 7n })
  const submit = (rpcUrl: string, runId?: string) => submitV2({
    config: { verifier: FIXTURE_CONFIG, payments: { crypto: { chainId: 'base-mainnet' } } } as unknown as AntseedConfig,
    suite, evidenceDir, banksDir: join(evidenceDir, 'banks'), address: getAddress('0x' + '1'.repeat(40)), signer: null,
    testTiming: null, target: null, dryRun: true, rpcUrl, ...(runId ? { runId } : {}),
  })
  for (const runId of ['run-fast', undefined]) {
    await assert.rejects(submit('https://rpc.example.com', runId), /waited less than the audit rules .*not rpc\.example\.com/)
  }
  await submit('http://127.0.0.1:8545', 'run-fast')
  assert.deepEqual([kbfCalls, billingCalls], [[], []])
})

test('submitV2 skips all V2 sends when the signer has a pending transaction or its pending nonce is unreadable', async (t) => {
  const { evidenceDir, banksDir, auditor, config } = await prepareFixtureRun(t, '7')
  // 1. pending nonce ahead of latest nonce: neither KBF nor billing may send.
  const pendingMock = mockV2Suite({ epoch: 7n, pendingNonce: 6, latestNonce: 5 })
  const pendingOutcome = await submitV2({
    config, suite: pendingMock.suite, evidenceDir, banksDir,
    address: auditor.address, signer: auditor, testTiming: null, target: null, dryRun: false, pendingTxSettleMs: 0,
  })
  assert.equal(pendingMock.kbfCalls.length, 0, 'KBF V2 must not send while a transaction is pending')
  assert.equal(pendingMock.billingCalls.length, 0, 'billing must not send while a transaction is pending')
  assert.ok(pendingOutcome.kbf && pendingOutcome.kbf.deferred > 0 && pendingOutcome.kbf.failed > 0 && pendingOutcome.kbf.submitted === 0)

  // 2. Unreadable pending nonce fails closed too (also with `confirm` enabled, deferring both KBF and billing).
  const unreadableMock = mockV2Suite({ epoch: 7n, nonceError: new Error('rpc down') })
  const unreadableOutcome = await submitV2({
    config, suite: unreadableMock.suite, evidenceDir, banksDir,
    address: auditor.address, signer: auditor, testTiming: null, target: null, dryRun: false, pendingTxSettleMs: 0,
    confirm: async () => {},
  })
  assert.equal(unreadableMock.kbfCalls.length, 0)
  assert.equal(unreadableMock.billingCalls.length, 0)
  assert.ok(unreadableOutcome.kbf && unreadableOutcome.kbf.deferred > 0 && unreadableOutcome.kbf.failed > 0)
  assert.ok(unreadableOutcome.billing.length === 1 && unreadableOutcome.billing[0]!.deferred > 0 && unreadableOutcome.billing[0]!.failed > 0)

  // 3. Control: once pending === latest, both KBF and billing send.
  const clearMock = mockV2Suite({ epoch: 7n, pendingNonce: 5, latestNonce: 5 })
  const clearOutcome = await submitV2({
    config, suite: clearMock.suite, evidenceDir, banksDir,
    address: auditor.address, signer: auditor, testTiming: null, target: null, dryRun: false, pendingTxSettleMs: 0,
  })
  assert.equal(clearMock.kbfCalls.length, 1)
  assert.equal(clearMock.billingCalls.length, 1)
  assert.equal(clearOutcome.kbf?.submitted, 1)
  assert.equal(clearOutcome.billing[0]?.submitted, 1)
})

test('submitV2 stops billing sends whenever an earlier KBF V2 send leaves an unmined transaction', async (t) => {
  const { evidenceDir, banksDir, auditor, config } = await prepareFixtureRun(t, '7')
  const timeout = new ReceiptWaitTimeoutError(['0x' + 'aa'.repeat(32)], 60_000)

  // Mode without `confirm`: KBF times out unmined -> billing is skipped completely.
  const directMock = mockV2Suite({ epoch: 7n, kbfSubmit: async () => { throw timeout } })
  const direct = await submitV2({
    config, suite: directMock.suite, evidenceDir, banksDir,
    address: auditor.address, signer: auditor, testTiming: null, target: null, dryRun: false, pendingTxSettleMs: 0,
  })
  assert.equal(directMock.kbfCalls.length, 1)
  assert.equal(directMock.billingCalls.length, 0, 'billing must not broadcast after an unmined KBF tx')
  assert.equal(direct.kbf?.notMined, 1)
  assert.equal(direct.kbf?.failed, 1)

  // Mode with `confirm`: both KBF and billing are queued, then KBF times out unmined -> billing is deferred without sending.
  const confirmMock = mockV2Suite({ epoch: 7n, kbfSubmit: async () => { throw timeout } })
  const confirmed = await submitV2({
    config, suite: confirmMock.suite, evidenceDir, banksDir,
    address: auditor.address, signer: auditor, testTiming: null, target: null, dryRun: false, pendingTxSettleMs: 0,
    confirm: async () => {},
  })
  assert.equal(confirmMock.kbfCalls.length, 1)
  assert.equal(confirmMock.billingCalls.length, 0, 'billing must be deferred after an unmined KBF tx in confirm mode too')
  assert.equal(confirmed.kbf?.notMined, 1)
  assert.equal(confirmed.billing.length, 1)
  assert.equal(confirmed.billing[0]!.deferred, 1)
  assert.equal(confirmed.billing[0]!.submitted, 0)

  // Also when grace-epoch billing, which goes first, times out unmined: nothing of the current epoch is sent, and it is
  // recorded as unsent.
  const graceFixture = await twoEpochFixture(t)
  const billingTimeoutMock = mockV2Suite({
    epoch: 7n, previousWindowOpen: true, billingSubmit: async () => { throw timeout },
  })
  const billingTimeoutOutcome = await submitFixture(graceFixture, billingTimeoutMock.suite)
  assert.equal(billingTimeoutMock.billingCalls.length, 1)
  assert.equal((billingTimeoutMock.billingCalls[0] as { auditedEpoch: bigint }).auditedEpoch, 6n)
  assert.equal(billingTimeoutMock.kbfCalls.length, 0, 'current-epoch KBF must not broadcast after grace-epoch billing timed out')
  assert.equal(billingTimeoutOutcome.billing.length, 1)
  assert.equal(billingTimeoutOutcome.billing[0]!.notMined, 1)
  assert.deepEqual((await unsentEpochRuns(graceFixture.evidenceDir, '7'))?.outstanding?.items, ['KBF V2 and billing: not sent after an unmined transaction'])
})

/** One audited seller in epoch 7 and one in epoch 6, whose billing grace window may still be open. */
async function twoEpochFixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'antseed-submit-v2-grace-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const evidenceDir = join(root, 'evidence')
  const banksDir = join(root, 'banks')
  const [auditor, seller] = Array.from({ length: 2 }, () => new Wallet(Wallet.createRandom().privateKey)) as [Wallet, Wallet]
  for (const epoch of ['7', '6']) {
    const audit: FixtureAudit = { agentId: '1', seller, model: 'model-a', service: 'model-a', verdict: 'SAME', reference: referenceFixture('model-a', 20) }
    const billing = await signedBilling({ audit, behaviour: { protocols: ['openai-chat-completions'], cache: 'exact' } })
    await writeSignedAuditRun({ evidenceDir, banksDir, runId: `run-${epoch}`, epoch, auditor, audits: [{ ...audit, billing }] })
  }
  return { evidenceDir, banksDir, auditor, seller, config: { verifier: FIXTURE_CONFIG } as unknown as AntseedConfig }
}

test('the last epoch\'s billing goes out before anything of the current epoch, whose sends can outlast its grace window', async (t) => {
  const fixture = await twoEpochFixture(t)
  const order: string[] = []
  let graceOpen = true
  const mock = mockV2Suite({
    epoch: 7n, windowOpen: (epoch) => epoch === 7n || (graceOpen && epoch === 6n),
    // The current epoch's first transaction takes until after the grace window closed.
    kbfSubmit: async () => { order.push('kbf 7'); graceOpen = false; return { hash: '0x' + '11'.repeat(32), blockNumber: 20, logs: [] } },
    billingSubmit: async () => {
      order.push(`billing ${(mock.billingCalls.at(-1) as { auditedEpoch: bigint }).auditedEpoch}`)
      return { hash: '0x' + '22'.repeat(32), blockNumber: 21, logs: [] }
    },
  })
  const outcome = await submitFixture(fixture, mock.suite)
  assert.deepEqual(order, ['billing 6', 'kbf 7', 'billing 7'])
  assert.deepEqual([outcome.kbf?.submitted, outcome.billing.map((tally) => tally.submitted)], [1, [1, 1]])
})

test('submitV2 scopes billing event replay to the audited epoch so grace epoch E never contaminates epoch E+1', async (t) => {
  // Prepare a run in epoch 7 whose seller 1 has a tokenizer mismatch (billing FAULT, bit 5) and no other auditor in epoch 7.
  // Another auditor submitted an unreadable billing FAULT on seller 1 in grace epoch 6 (same block, same round 0!):
  // if epoch 6 leaked into epoch 7's billing same-check, seller 1's epoch-7 billing FAULT would be held/dropped!
  const { evidenceDir, banksDir, auditor, config } = await prepareFixtureRun(t, '7', { runId: 'run-e7', tokenizerMismatch: true })
  const OTHER = getAddress('0x' + '6'.repeat(40))
  const TX_GRACE = '0x' + 'de'.repeat(32)
  const mock = mockV2Suite({
    epoch: 7n,
    billingServiceEvents: [{
      agentId: 1n, serviceHash: serviceHash('model-a'), auditor: OTHER, modelHash: modelHash('model-a'),
      verdict: BILLING_VERDICT.FAULT, faultFlags: billingFlag(BILLING_CHECK.TOKENIZER),
      round: 0n, reports: 1, required: 2, blockNumber: 15, logIndex: 1, transactionHash: TX_GRACE,
    }],
    billingModelEvents: [{
      modelHash: modelHash('model-a'), auditor: OTHER, epoch: 6n,
      evidenceHash: '0x' + 'ee'.repeat(32), evidenceUri: 'ipfs://bafyunreachable',
      resultCount: 1, blockNumber: 15, logIndex: 2, transactionHash: TX_GRACE,
    }],
  })
  const dryOutcome = await submitV2({
    config, suite: mock.suite, evidenceDir, banksDir,
    address: auditor.address, signer: auditor, testTiming: null, target: null, dryRun: true,
  })
  assert.deepEqual(dryOutcome.dropped, [], 'grace-epoch 6 billing FAULT must not contaminate epoch 7 billing submission')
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
function kbfEvent(auditor: string, overrides: Partial<KbfV2ServiceAuditedEvent> = {}): KbfV2ServiceAuditedEvent {
  return {
    agentId: 1n, serviceHash: serviceHash('model-a'), auditor, modelHash: modelHash('model-a'), verdict: KBF_V2_VERDICT.SAME, checks: 0, round: 0n,
    reports: 1, required: 1, blockNumber: 15, logIndex: 1, transactionHash: '0x' + 'a1'.repeat(32), ...overrides,
  }
}

test('once the chain is in the next epoch KBF V2 publishes nothing, and billing still goes out in its own window', async (t) => {
  const fixture = await prepareFixtureRun(t, '7')
  const directory = join(fixture.evidenceDir, '..', 'published')
  let now = 7n
  // The epoch moves right before the first send: after the preparation, before anything is public.
  const mock = mockV2Suite({ epoch: 7n, epochNow: () => now, onNonceRead: () => { now = 8n }, windowOpen: (epoch) => epoch === 7n || epoch === 8n })
  const outcome = await submitFixture(fixture, mock.suite, { target: { kind: 'local-test', directory } })
  assert.equal(mock.kbfCalls.length, 0)
  assert.equal(outcome.kbf?.failed, 1)
  assert.match(outcome.kbf!.unsent[0]!, /the chain is in epoch 8 now, so nothing of model-a from epoch 7 is published/)
  assert.equal(mock.billingCalls.length, 1, 'the failed publication is not reused: billing publishes the evidence itself')
  assert.match((mock.billingCalls[0] as { evidenceUri: string }).evidenceUri, /^ipfs:\/\//)
})

test('an unreadable epoch right before the upload publishes nothing', async (t) => {
  const fixture = await prepareFixtureRun(t, '7')
  const directory = join(fixture.evidenceDir, '..', 'published')
  let sending = false
  const down = () => { if (sending) throw new Error('rpc down') }
  const mock = mockV2Suite({
    epoch: 7n, epochNow: () => { down(); return 7n }, windowOpen: (epoch) => { down(); return epoch === 7n }, onNonceRead: () => { sending = true },
  })
  const outcome = await submitFixture(fixture, mock.suite, { target: { kind: 'local-test', directory }, confirm: async () => {} })
  assert.match(outcome.kbf!.unsent[0]!, /could not read the epoch on the chain right before the upload \(rpc down\)/)
  assert.match(outcome.billing[0]!.unsent[0]!, /could not read the epoch on the chain/)
  assert.deepEqual([mock.kbfCalls, mock.billingCalls], [[], []])
  assert.deepEqual(await readdir(directory).catch(() => []), [])
})

test('a publication KBF V2 made is not reused by billing once the billing window closed', async (t) => {
  const fixture = await prepareFixtureRun(t, '7')
  const directory = join(fixture.evidenceDir, '..', 'published')
  const run = async (closes: boolean) => {
    let open = true
    const mock = mockV2Suite({
      epoch: 7n, windowOpen: (epoch) => open && epoch === 7n,
      kbfSubmit: async () => { open = !closes; return { hash: '0x' + '11'.repeat(32), blockNumber: 20, logs: [] } },
    })
    // Both are prepared before the first send, as with the confirmation prompt.
    return { mock, outcome: await submitFixture(fixture, mock.suite, { target: { kind: 'local-test', directory }, confirm: async () => {} }) }
  }
  const open = await run(false)
  const uri = (call: unknown) => (call as { evidenceUri: string }).evidenceUri
  assert.equal(uri(open.mock.billingCalls[0]), uri(open.mock.kbfCalls[0]), 'one upload for both')

  const again = await prepareFixtureRun(t, '7')
  Object.assign(fixture, again)
  const closed = await run(true)
  assert.equal(closed.mock.kbfCalls.length, 1)
  assert.equal(closed.mock.billingCalls.length, 0)
  assert.match(closed.outcome.billing[0]!.unsent[0]!, /the billing audit window of epoch 7 is closed, so nothing of model-a from epoch 7 is published/)
})

/** A built-in audited model: only their waiting reports have a confirmer. */
const WAITING_MODEL = Object.keys(auditedModels()).sort()[0]!

/** An epoch whose only result waits beside a confirmation of seller 2 that has started and is to be audited again. */
async function waitingConfirmationFixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'antseed-submit-v2-hold-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const evidenceDir = join(root, 'evidence')
  const banksDir = join(root, 'banks')
  const [auditor, seller, confirmed] = Array.from({ length: 3 }, () => new Wallet(Wallet.createRandom().privateKey)) as [Wallet, Wallet, Wallet]
  const audit: FixtureAudit = { agentId: '1', seller, model: WAITING_MODEL, service: WAITING_MODEL, verdict: 'SAME', reference: referenceFixture(WAITING_MODEL, 20) }
  const billing = await signedBilling({ audit, behaviour: { protocols: ['openai-chat-completions'], cache: 'exact' } })
  await openAuditWindow({ evidenceDir, epoch: '7', model: WAITING_MODEL, runId: 'run-1', sellers: [peerIdOf(seller)], now: () => Date.parse('2026-10-07T00:01:00.000Z') })
  await writeSignedAuditRun({
    evidenceDir, banksDir, runId: 'run-1', epoch: '7', auditor, audits: [{ ...audit, billing }],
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

test('a model is held in both contracts while a confirmation of it, still this auditor\'s turn, waits to be audited again', async (t) => {
  const fixture = await waitingConfirmationFixture(t)
  const waiting = { agentId: 2n, modelHash: modelHash(WAITING_MODEL), serviceHash: serviceHash(WAITING_MODEL), verdict: KBF_V2_VERDICT.DIFF, checks: 1, required: 2 }
  const roster = [OTHER_AUDITOR, fixture.auditor.address]
  // The other auditor's DIFF on seller 2 waits in KBF V2, and this auditor confirms it.
  const held = mockV2Suite({ epoch: 7n, roster, kbfServiceEvents: () => [kbfEvent(OTHER_AUDITOR, waiting)] })
  const { value, lines } = await captured(() => submitFixture(fixture, held.suite))
  assert.deepEqual([held.kbfCalls, held.billingCalls], [[], []])
  assert.equal(value.kbf, null)
  assert.ok(lines.some((line) => /confirmation\(s\) of this model wait to be audited again/.test(line)))
  const unsent = await unsentEpochRuns(fixture.evidenceDir, '7')
  assert.ok(unsent?.outstanding?.items.some((item) => /1: held for the model's confirmations/.test(item)))

  // Unreadable turns hold it too.
  const unreadable = mockV2Suite({ epoch: 7n, roster, kbfServiceEvents: () => { throw new Error('rpc down') } })
  const failed = await captured(() => submitFixture(fixture, unreadable.suite).catch((error: Error) => error.message))
  assert.ok(failed.lines.some((line) => /every confirmation waiting to be audited again holds its model this time/.test(line)))
  assert.deepEqual([unreadable.kbfCalls, unreadable.billingCalls], [[], []])

  // Settled, or never this auditor's: nothing waits any more, so the model goes out.
  const settled = mockV2Suite({ epoch: 7n, roster, kbfServiceEvents: () => [kbfEvent(OTHER_AUDITOR, waiting)], kbfRound: () => 1n })
  await submitFixture(fixture, settled.suite)
  assert.deepEqual([settled.kbfCalls.length, settled.billingCalls.length], [1, 1])
})

test('an audit reported this epoch is not sent again, and goes out on the same evidence once a revocation dropped it', async (t) => {
  const fixture = await prepareFixtureRun(t, '7')
  const first = mockV2Suite({ epoch: 7n })
  await submitFixture(fixture, first.suite)
  const evidenceHash = (first.kbfCalls[0] as { evidenceHash: string }).evidenceHash
  const own = kbfEvent(fixture.auditor.address, { transactionHash: '0x' + '11'.repeat(32) })
  const chain = {
    kbfServiceEvents: () => [own],
    kbfModelEvents: [{
      modelHash: modelHash('model-a'), auditor: fixture.auditor.address, epoch: 7n, evidenceHash, evidenceUri: '', resultCount: 1,
      blockNumber: 15, logIndex: 2, transactionHash: own.transactionHash,
    }],
  }
  const again = mockV2Suite({ epoch: 7n, ...chain })
  const left = await submitFixture(fixture, again.suite)
  assert.equal(again.kbfCalls.length, 0)
  assert.deepEqual(left.dropped.filter((row) => row.audit === 'kbf').map((row) => row.code), ['already-on-chain'])
  // The round moved and nothing was recorded since: the report no longer counts.
  const revoked = mockV2Suite({ epoch: 7n, ...chain, kbfRound: () => 1n })
  const resent = await submitFixture(fixture, revoked.suite)
  assert.equal(revoked.kbfCalls.length, 1)
  assert.deepEqual([resent.kbf?.submitted, resent.kbf?.recovered], [1, 0])
})

test('a report another auditor makes after the preparation stops the send', async (t) => {
  const fixture = await prepareFixtureRun(t, '7')
  let sending = false
  const mock = mockV2Suite({ epoch: 7n, onNonceRead: () => { sending = true }, kbfServiceEvents: () => (sending ? [kbfEvent(OTHER_AUDITOR)] : []) })
  const outcome = await submitFixture(fixture, mock.suite)
  assert.equal(mock.kbfCalls.length, 0)
  assert.equal(outcome.kbf?.held, 1)
  assert.match(outcome.kbf!.unsent[0]!, /already judged this epoch/)
  assert.equal(mock.billingCalls.length, 1, 'billing has its own reports')
})

test('a submit records what it left unsent, then covers its runs, and writes the epoch overview', async (t) => {
  const fixture = await prepareFixtureRun(t, '7')
  const pending = mockV2Suite({ epoch: 7n, pendingNonce: 6, latestNonce: 5 })
  await submitFixture(fixture, pending.suite, { confirm: async () => {} })
  const left = await unsentEpochRuns(fixture.evidenceDir, '7')
  assert.deepEqual(left?.runIds, ['run-1'])
  assert.deepEqual(left?.outstanding?.items, [
    'KBF V2: model-a: not sent while earlier transaction(s) are pending', 'billing: model-a: not sent while earlier transaction(s) are pending',
  ])
  await submitFixture(fixture, mockV2Suite({ epoch: 7n }).suite)
  assert.equal(await unsentEpochRuns(fixture.evidenceDir, '7'), null, 'everything was sent')
  assert.match(await readFile(epochOverviewPath(fixture.evidenceDir, '7'), 'utf8'), /model-a/)
})

test('the first submit of an epoch says once what the last one left, and that its billing can still go out', async (t) => {
  const fixture = await prepareFixtureRun(t, '6')
  await recordSubmitOutcome(fixture.evidenceDir, '6', ['run-1'], ['KBF V2: model-a: failed (rpc down)'])
  const submit = () => captured(() => submitFixture(fixture, mockV2Suite({ epoch: 7n, previousWindowOpen: true }).suite))
  const warned = (lines: string[]) => lines.filter((line) => /Epoch 6 ended with results that may never have reached the chain/.test(line))
  const first = warned((await submit()).lines)
  assert.equal(first.length, 1)
  assert.match(first[0]!, /KBF V2: model-a: failed \(rpc down\).*billing audit window is still open/)
  assert.deepEqual(warned((await submit()).lines), [])
  const idle = await captured(() => submitFixture(fixture, mockV2Suite({ epoch: 9n }).suite))
  assert.ok(idle.lines.some((line) => /Nothing to submit: no verifier run completed this epoch yet/.test(line)))
})

test('a dry run leaves what both contracts decided, and no submission record', async (t) => {
  const fixture = await prepareFixtureRun(t, '7')
  const read = async () => JSON.parse(await readFile(dryRunPreparedPath(fixture.evidenceDir, '7'), 'utf8')) as { state: string; runIds: string[]; rows: PreparedRowDecisionV1[] }
  await submitFixture(fixture, mockV2Suite({ epoch: 7n }).suite, { dryRun: true })
  const sent = await read()
  assert.deepEqual([sent.state, sent.runIds, sent.rows.map((row) => row.decision)], ['complete', ['run-1'], ['send']])
  assert.equal((await unsentEpochRuns(fixture.evidenceDir, '7'))?.outstanding, null)
  // A dry run that fails half-way never leaves the older file looking current.
  await assert.rejects(submitFixture(fixture, mockV2Suite({ epoch: 7n, kbfServiceEvents: () => { throw new Error('rpc down') } }).suite, { dryRun: true }), /rpc down/)
  assert.equal((await read()).state, 'incomplete')
})

test('a dry run\'s row is sent when either contract takes it, else it has the reason closest to a send', () => {
  const row = (agentId: string, decision: PreparedRowDecisionV1['decision'] = 'send'): PreparedRowDecisionV1 => ({
    model: 'model-a', peerId: '', agentId, service: 'model-a', serviceHash: serviceHash('model-a'), auditId: null, reportKey: null, evidenceHash: null,
    verdict: 'SAME', decision, reasonCode: decision === 'send' ? null : 'failed',
  })
  const drop = (agentId: bigint, code: string, held = false) => ({ agentId, serviceHash: serviceHash('model-a'), reason: code, code, ...(held ? { held: true as const } : {}) })
  const result = decisionsAfterGuards([row('1'), row('2'), row('3'), row('4', 'excluded')], [
    { model: 'model-a', sent: [], dropped: [drop(1n, 'third-opinion'), drop(2n, 'third-opinion'), drop(3n, 'already-on-chain')], none: null },
    { model: 'model-a', sent: [{ agentId: 1n, serviceHash: serviceHash('model-a') }], dropped: [drop(2n, 'confirmation-hold', true), drop(3n, 'already-on-chain')], none: null },
  ])
  assert.deepEqual(result.decisions.map((entry) => [entry.decision, entry.reasonCode]), [
    ['send', null], ['held', 'confirmation-hold'], ['already-on-chain', 'already-on-chain'], ['excluded', 'failed'],
  ])
  assert.deepEqual(result.alreadyOnChain, [{ model: 'model-a', count: 1 }])
  assert.deepEqual(decisionsAfterGuards([row('1')], [{ model: 'model-a', sent: [], dropped: [], none: 'no-role' }]).decisions[0]!.reasonCode, 'no-role')
})

test('captured offers the excessive-price check cannot use never stop the billing results', async (t) => {
  // An unreadable file, a malformed one, and offers with no chain configured to judge them against.
  for (const write of [
    async (path: string) => { await mkdir(path, { recursive: true }) },
    async (path: string) => { await writeFile(path, JSON.stringify({ kind: 'antseed-verifier-captured-offers', offers: [null] })) },
    async (path: string) => { await writeFile(path, JSON.stringify({ kind: 'antseed-verifier-captured-offers', offers: [{ model: 'model-a' }] })) },
  ]) {
    const fixture = await prepareFixtureRun(t, '7')
    const path = capturedOffersPath(fixture.evidenceDir, 'run-1')
    await mkdir(join(path, '..'), { recursive: true })
    await write(path)
    const mock = mockV2Suite({ epoch: 7n })
    const { lines } = await captured(() => submitFixture(fixture, mock.suite))
    assert.equal(mock.billingCalls.length, 1)
    assert.ok(lines.some((line) => /captured offers|excessive-price check could not run/.test(line)))
  }
})

test('KBF V2 and billing keep a file each when billing adds price records, and each ledger names evidence that is there', async (t) => {
  const fixture = await prepareFixtureRun(t, '7')
  const config = { ...fixture.config, payments: { crypto: { chainId: 'base-mainnet' } } } as unknown as AntseedConfig
  const sellerOwner = getAddress('0x' + '9'.repeat(40))
  // The run captured the seller's signed offer, above the reference, and the model is all the seller sold last epoch.
  const write = async (path: string, value: unknown) => { await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, JSON.stringify(value)) }
  await write(capturedOffersPath(fixture.evidenceDir, 'run-1'), {
    version: 1, kind: 'antseed-verifier-captured-offers', runId: 'run-1', epoch: '7',
    offers: [{
      model: 'model-a', agentId: '1',
      offer: signedOfferFixture({ privateKeyHex: fixture.seller.privateKey.slice(2), service: 'model-a', pricing: { inputUsdPerMillion: 9, outputUsdPerMillion: 9 } }),
      cap: { model: 'model-a', reference: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, source: 'configured' },
    }],
  })
  const channelsAddress = requireCryptoConfig(config).channelsContractAddress!
  const sold = { byService: { [getServiceMetadataId('model-a')]: '600000000' }, total: '600000000' }
  await write(settledVolumeCachePath(join(fixture.evidenceDir, 'chain-cache'), 8453n, channelsAddress, 6n), {
    version: 3, kind: 'antseed-verifier-settled-volume', chainId: '8453', channelsAddress, epoch: '6', blocks: { fromBlock: 1, toBlock: 2 },
    lookbackFromBlock: 0, ...sold, bySeller: { [sellerOwner]: sold },
  })
  const mock = mockV2Suite({ epoch: 7n, sellerOwner })
  const outcome = await submitFixture({ ...fixture, config }, mock.suite, { target: { kind: 'local-test', directory: join(fixture.evidenceDir, '..', 'published') } })
  assert.equal(outcome.excessivePrice, 1)
  assert.deepEqual([mock.kbfCalls.length, mock.billingCalls.length], [1, 1])

  const ledgers = await Promise.all((await readdir(fixture.evidenceDir, { recursive: true })).filter((name) => /(^|\/)ledger-[^/]*\.json$/.test(name))
    .map(async (name) => JSON.parse(await readFile(join(fixture.evidenceDir, name), 'utf8')) as ModelAuditLedgerV1))
  const entryFor = (call: unknown) => ledgers.flatMap((ledger) => Object.values(ledger.models))
    .find((entry) => entry.evidenceHash === (call as { evidenceHash: string }).evidenceHash)!
  const [kbf, billing] = [entryFor(mock.kbfCalls[0]), entryFor(mock.billingCalls[0])]
  assert.notEqual(kbf.evidenceHash, billing.evidenceHash)
  assert.notEqual(kbf.evidencePath, billing.evidencePath)
  // Each file is there and hashes to what its ledger names (`readModelAuditEvidence` checks it).
  assert.equal((await readModelAuditEvidence(kbf.evidencePath, kbf.evidenceHash)).excessivePrice, undefined)
  assert.deepEqual((await readModelAuditEvidence(billing.evidencePath, billing.evidenceHash)).excessivePrice?.map((record) => record.outcome), ['flag'])
})
