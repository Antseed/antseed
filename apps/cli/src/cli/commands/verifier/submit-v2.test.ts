import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Wallet, getAddress } from 'ethers'
import {
  BILLING_CHECK, BILLING_VERDICT, KBF_V2_VERDICT, ReceiptWaitTimeoutError, billingFlag, modelHash, serviceHash,
  type BillingCheckConfig, type ServiceBillingAuditedEvent, type V2ModelAuditedEvent, type VerificationV2Suite,
} from '@antseed/node/payments'
import { writeVerifierRunManifest, type VerifierRunManifestV1 } from '../../../verifier/audit-artifacts.js'
import { FIXTURE_CONFIG, referenceFixture, signedBilling, writeSignedAuditRun, type FixtureAudit } from '../../../verifier/model-audit-fixtures.test-support.js'
import type { AntseedConfig } from '../../../config/types.js'
import { submitV2, v2SubmissionSources } from './submit-v2.js'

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
  billingServiceEvents?: ServiceBillingAuditedEvent[]
  billingModelEvents?: V2ModelAuditedEvent[]
  sellerOwner?: string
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
        return tag === 'pending' ? (input.pendingNonce ?? 5) : (input.latestNonce ?? 5)
      },
    },
    assertWiring: async () => {},
    agentOwner: async () => sellerOwner,
    agentOwners: async (ids: readonly bigint[]) => ids.map(() => sellerOwner),
    registry: {
      currentEpoch: async () => input.epoch,
      epochStartTime: async (e: bigint) => BigInt(Math.floor(Date.parse('2026-10-07T00:00:00.000Z') / 1_000)) + (e - input.epoch) * 86_400n,
      isAuditWindowOpen: async (e: bigint) => e === input.epoch || (input.previousWindowOpen === true && e === input.epoch - 1n),
    },
    boundaries: {
      firstBlockAtOrAfter: async () => 10n,
    },
    auditorRegistry: {
      canActAt: async () => true,
      payoutOfAt: async (addr: string) => addr,
    },
    kbf: {
      deploymentBlock: 1,
      enabledChecks: async () => 0b11,
      reportRound: async () => 0n,
      reportKey: async () => '0x' + '00'.repeat(32),
      reportOf: async () => KBF_V2_VERDICT.NONE,
      reportChecksOf: async () => 0,
      queryServiceAudits: async () => [],
      queryModelAudits: async () => [],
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
  assert.deepEqual(all.map((source) => [source.epoch, source.kbf]), [[7n, true], [6n, false]])
  assert.ok(all[0]!.runIds.includes('run-a') && all[0]!.runIds.includes('run-bb'))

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

  // Also when current-epoch billing times out unmined, grace-epoch billing is skipped too.
  const graceRoot = await mkdtemp(join(tmpdir(), 'antseed-submit-v2-grace-'))
  t.after(() => rm(graceRoot, { recursive: true, force: true }))
  const graceEvidence = join(graceRoot, 'evidence')
  const graceBanks = join(graceRoot, 'banks')
  const graceSeller = new Wallet(Wallet.createRandom().privateKey)
  for (const [ep, runId] of [['7', 'run-7'], ['6', 'run-6']] as const) {
    const auditEntry: FixtureAudit = {
      agentId: '1', seller: graceSeller, model: 'model-a', service: 'model-a', verdict: 'SAME',
      reference: referenceFixture('model-a', 20),
    }
    const bill = await signedBilling({ audit: auditEntry, behaviour: { protocols: ['openai-chat-completions'], cache: 'exact' } })
    await writeSignedAuditRun({ evidenceDir: graceEvidence, banksDir: graceBanks, runId, epoch: ep, auditor, audits: [{ ...auditEntry, billing: bill }] })
  }
  const billingTimeoutMock = mockV2Suite({
    epoch: 7n, previousWindowOpen: true, billingSubmit: async () => { throw timeout },
  })
  const billingTimeoutOutcome = await submitV2({
    config, suite: billingTimeoutMock.suite, evidenceDir: graceEvidence, banksDir: graceBanks,
    address: auditor.address, signer: auditor, testTiming: null, target: null, dryRun: false, pendingTxSettleMs: 0,
  })
  assert.equal(billingTimeoutMock.kbfCalls.length, 1, 'current-epoch KBF sent')
  assert.equal(billingTimeoutMock.billingCalls.length, 1, 'grace-epoch billing must not broadcast after current-epoch billing timed out')
  assert.equal(billingTimeoutOutcome.billing.length, 1)
  assert.equal(billingTimeoutOutcome.billing[0]!.notMined, 1)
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
